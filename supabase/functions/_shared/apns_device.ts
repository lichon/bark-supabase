/**
 * apsd-signed APNs device info from a GitHub Actions macOS runner.
 *
 * The caller supplies the activation-info plist; the workflow only signs it. The
 * two calls are deliberate: the runner needs minutes, far more than an Edge
 * Function request should block. The dispatch carries a correlation id that the
 * workflow echoes into its run name, so the start call returns the exact run
 * even when dispatches overlap. The result is the JSON file inside the run's
 * `apns-device-info` artifact.
 *
 * Workflow: .github/workflows/apns-device.yml
 */

import { ConfigError, type EnvMap } from "./config.ts";
import { BarkError, type Envelope, failed, jsonResponse, nowSeconds, success } from "./response.ts";
import { readZipEntry } from "./zip.ts";

export const DEFAULT_API_URL = "https://api.github.com";
export const DEFAULT_WORKFLOW = "apns-device.yml";
export const DEFAULT_REF = "main";
export const DEFAULT_ARTIFACT = "apns-device-info";
export const RESULT_FILE = "device-info.json";
export const DEFAULT_POLL_ATTEMPTS = 10;
export const DEFAULT_POLL_MS = 1_000;
export const MAX_ACTIVATION_INFO_BYTES = 32_768;

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export interface ApnsDeviceConfig {
  token: string;
  repository: string;
  workflow: string;
  ref: string;
  artifact: string;
  /** GitHub API root; `GITHUB_API_URL` also covers GitHub Enterprise. */
  apiUrl: string;
  /** Bearer credential the function itself requires. */
  accessToken: string;
}

function requireEnv(env: EnvMap, name: string): string {
  const value = env[name];
  if (value === undefined || value.trim() === "") {
    throw new ConfigError(name, "is required but was not provided");
  }
  return value.trim();
}

export function parseApnsDeviceConfig(env: EnvMap): ApnsDeviceConfig {
  const repository = requireEnv(env, "GITHUB_REPOSITORY");
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new ConfigError("GITHUB_REPOSITORY", "must be owner/repo");
  }
  return {
    token: requireEnv(env, "GITHUB_TOKEN"),
    repository,
    workflow: (env["GITHUB_WORKFLOW"] ?? "").trim() || DEFAULT_WORKFLOW,
    ref: (env["GITHUB_REF"] ?? "").trim() || DEFAULT_REF,
    artifact: (env["APNS_DEVICE_ARTIFACT"] ?? "").trim() || DEFAULT_ARTIFACT,
    apiUrl: (env["GITHUB_API_URL"] ?? "").trim().replace(/\/+$/, "") || DEFAULT_API_URL,
    accessToken: requireEnv(env, "APNS_DEVICE_TOKEN"),
  };
}

export interface RunSummary {
  id: number;
  status: string;
  conclusion: string | null;
  run_url: string;
}

/** What apsd returns for the supplied activation-info. */
export interface SignedInfo {
  signature: string;
  certificate_chain: string;
}

/** The activation-info arrives already built; the workflow only signs it. */
export function validateActivationInfo(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new BarkError("activation_info is required", 400);
  }
  const compact = value.trim();
  if (!BASE64.test(compact)) {
    throw new BarkError("activation_info must be standard base64", 400);
  }
  const padding = compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0;
  const bytes = (compact.length / 4) * 3 - padding;
  if (bytes === 0) throw new BarkError("activation_info is empty", 400);
  if (bytes > MAX_ACTIVATION_INFO_BYTES) {
    throw new BarkError(
      `activation_info exceeds ${MAX_ACTIVATION_INFO_BYTES} bytes`,
      413,
    );
  }
  return compact;
}

interface GitHubRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  html_url: string;
}

interface GitHubArtifact {
  name: string;
  expired: boolean;
  archive_download_url: string;
}

export interface WorkflowClient {
  /** Dispatches the workflow for `activationInfo` and resolves the run it created. */
  start(activationInfo: string): Promise<RunSummary>;
  getRun(runId: number): Promise<RunSummary>;
  /** The artifact's JSON payload, or `null` while the artifact is not present. */
  getResult(runId: number): Promise<SignedInfo | null>;
}

export interface GitHubClientOptions {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  pollAttempts?: number;
  pollMs?: number;
}

function mapRun(run: GitHubRun): RunSummary {
  return {
    id: run.id,
    status: run.status,
    conclusion: run.conclusion,
    run_url: run.html_url,
  };
}

/** GitHub's own error message, never the request or its credential. */
function githubMessage(body: string): string {
  try {
    const parsed = JSON.parse(body) as { message?: unknown };
    if (typeof parsed.message === "string" && parsed.message !== "") return parsed.message;
  } catch {
    // not JSON
  }
  return body.trim().slice(0, 200) || "no detail";
}

export function createGitHubWorkflowClient(
  config: ApnsDeviceConfig,
  options: GitHubClientOptions = {},
): WorkflowClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ??
    ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const pollAttempts = options.pollAttempts ?? DEFAULT_POLL_ATTEMPTS;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const repository = `/repos/${config.repository}`;
  const workflow = `${repository}/actions/workflows/${encodeURIComponent(config.workflow)}`;
  const headers: Record<string, string> = {
    authorization: `Bearer ${config.token}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "bark-supabase-apns-device",
  };

  async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await fetchImpl(`${config.apiUrl}${path}`, {
      ...init,
      headers: { ...headers, ...(init.headers as Record<string, string> | undefined) },
    });
    if (!response.ok) {
      throw new BarkError(
        `github api ${response.status}: ${githubMessage(await response.text())}`,
        response.status === 404 ? 404 : 502,
      );
    }
    if (response.status === 204) return undefined as T;
    return await response.json() as T;
  }

  return {
    async start(activationInfo: string): Promise<RunSummary> {
      const correlationId = crypto.randomUUID();
      await request(`${workflow}/dispatches`, {
        method: "POST",
        body: JSON.stringify({
          ref: config.ref,
          inputs: { activation_info: activationInfo, correlation_id: correlationId },
        }),
      });

      const runName = `APNs device info ${correlationId}`;
      for (let attempt = 0; attempt < pollAttempts; attempt++) {
        const { workflow_runs } = await request<{ workflow_runs: GitHubRun[] }>(
          `${workflow}/runs?event=workflow_dispatch&sort=created&direction=desc&per_page=20`,
        );
        const run = workflow_runs.find((candidate) => candidate.name === runName);
        if (run !== undefined) return mapRun(run);
        await sleep(pollMs);
      }
      throw new BarkError("workflow dispatched but its run did not appear", 504);
    },

    async getRun(runId: number): Promise<RunSummary> {
      return mapRun(await request<GitHubRun>(`${repository}/actions/runs/${runId}`));
    },

    async getResult(runId: number): Promise<SignedInfo | null> {
      const { artifacts } = await request<{ artifacts: GitHubArtifact[] }>(
        `${repository}/actions/runs/${runId}/artifacts?per_page=100`,
      );
      const artifact = artifacts.find((candidate) => candidate.name === config.artifact);
      if (artifact === undefined) return null;
      if (artifact.expired) throw new BarkError("workflow artifact has expired", 410);

      const response = await fetchImpl(artifact.archive_download_url, { headers });
      if (!response.ok) {
        throw new BarkError(`github artifact download failed: ${response.status}`, 502);
      }
      const entry = await readZipEntry(new Uint8Array(await response.arrayBuffer()), RESULT_FILE)
        .catch((error: unknown) => {
          const detail = error instanceof Error ? error.message : String(error);
          throw new BarkError(`workflow artifact is not a readable zip: ${detail}`, 502);
        });
      if (entry === null) {
        throw new BarkError(`workflow artifact has no ${RESULT_FILE}`, 502);
      }
      try {
        return signedInfo(JSON.parse(new TextDecoder().decode(entry)));
      } catch (error) {
        if (error instanceof BarkError) throw error;
        throw new BarkError(`workflow artifact ${RESULT_FILE} is not JSON`, 502);
      }
    },
  };
}

export interface ApnsDeviceHandlers {
  start(activationInfo: string): Promise<Response>;
  fetch(runId: number): Promise<Response>;
}

function signedInfo(payload: unknown): SignedInfo {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new BarkError(`workflow artifact ${RESULT_FILE} is not an object`, 502);
  }
  const { signature, certificate_chain } = payload as Record<string, unknown>;
  if (typeof signature !== "string" || typeof certificate_chain !== "string") {
    throw new BarkError(
      `workflow artifact ${RESULT_FILE} is missing signature or certificate_chain`,
      502,
    );
  }
  return { signature, certificate_chain };
}

function accepted<T>(payload: T, message: string): Envelope<T> {
  return { code: 202, message, data: payload, timestamp: nowSeconds() };
}

export function createApnsDeviceHandlers(client: WorkflowClient): ApnsDeviceHandlers {
  return {
    async start(activationInfo: string): Promise<Response> {
      const run = await client.start(activationInfo);
      return jsonResponse(accepted(run, "workflow dispatched"), { status: 202 });
    },

    async fetch(runId: number): Promise<Response> {
      const run = await client.getRun(runId);
      if (run.status !== "completed") {
        return jsonResponse(accepted(run, "workflow running"), { status: 202 });
      }
      if (run.conclusion !== "success") {
        return jsonResponse(success(
          { ...run, signature: null, certificate_chain: null },
          `workflow ${run.conclusion}`,
        ));
      }
      const signed = await client.getResult(runId);
      if (signed === null) {
        return jsonResponse(accepted(run, "workflow artifact pending"), { status: 202 });
      }
      return jsonResponse(success({ ...run, ...signed }));
    },
  };
}

function sameSecret(supplied: string, expected: string): boolean {
  const encoder = new TextEncoder();
  const left = encoder.encode(supplied);
  const right = encoder.encode(expected);
  let difference = left.length ^ right.length;
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return difference === 0;
}

export function authorized(request: Request, token: string): boolean {
  const header = request.headers.get("authorization") ?? "";
  if (!header.toLowerCase().startsWith("bearer ")) return false;
  return sameSecret(header.slice(7).trim(), token);
}

export function unauthorizedResponse(): Response {
  return jsonResponse(failed(401, "unauthorized"), {
    status: 401,
    headers: { "www-authenticate": 'Bearer realm="apns-device"' },
  });
}
