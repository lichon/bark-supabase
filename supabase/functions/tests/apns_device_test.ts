import { assertEquals, assertRejects, assertThrows } from "./asserts.ts";
import {
  type ApnsDeviceConfig,
  authorized,
  createApnsDeviceHandlers,
  createGitHubWorkflowClient,
  MAX_ACTIVATION_INFO_BYTES,
  parseApnsDeviceConfig,
  type RunSummary,
  type SignedInfo,
  unauthorizedResponse,
  validateActivationInfo,
  type WorkflowClient,
} from "../_shared/apns_device.ts";
import { BarkError } from "../_shared/response.ts";
import { DEFLATE_DEVICE_INFO_ZIP, SIGNED_INFO_PAYLOAD } from "./fixtures.ts";

const CONFIG: ApnsDeviceConfig = {
  token: "github-token-value",
  repository: "owner/repo",
  workflow: "apns-device.yml",
  ref: "main",
  artifact: "apns-device-info",
  apiUrl: "https://api.github.com",
  accessToken: "device-token-value",
};

const ACTIVATION_INFO = "YWN0aXZhdGlvbg==";
const ARCHIVE_URL = "https://api.github.com/repos/owner/repo/actions/artifacts/9/zip";

function fromBase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (character) => character.charCodeAt(0));
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function runJson(name: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 42,
    name,
    status: "queued",
    conclusion: null,
    html_url: "https://github.com/owner/repo/actions/runs/42",
    ...overrides,
  };
}

function request(token?: string): Request {
  const headers: Record<string, string> = {};
  if (token !== undefined) headers["authorization"] = `Bearer ${token}`;
  return new Request("https://project-ref.supabase.co/functions/v1/apns-device", {
    method: "POST",
    headers,
  });
}

Deno.test("configuration needs the GitHub and access credentials", () => {
  const env = {
    GITHUB_TOKEN: "github-token",
    GITHUB_REPOSITORY: "owner/repo",
    APNS_DEVICE_TOKEN: "access",
  };

  const config = parseApnsDeviceConfig(env);
  assertEquals(config.workflow, "apns-device.yml");
  assertEquals(config.ref, "main");
  assertEquals(config.artifact, "apns-device-info");
  assertEquals(config.apiUrl, "https://api.github.com");

  assertEquals(
    parseApnsDeviceConfig({ ...env, GITHUB_WORKFLOW: "custom.yml", GITHUB_REF: "dev" }).workflow,
    "custom.yml",
  );
  assertEquals(parseApnsDeviceConfig({ ...env, GITHUB_REF: "dev" }).ref, "dev");
  assertEquals(
    parseApnsDeviceConfig({ ...env, GITHUB_API_URL: "http://127.0.0.1:8791/" }).apiUrl,
    "http://127.0.0.1:8791",
  );

  assertThrows(() => parseApnsDeviceConfig({ ...env, GITHUB_TOKEN: "" }), /GITHUB_TOKEN/);
  assertThrows(() => parseApnsDeviceConfig({ ...env, APNS_DEVICE_TOKEN: "" }), /APNS_DEVICE_TOKEN/);
  assertThrows(() => parseApnsDeviceConfig({ ...env, GITHUB_REPOSITORY: "nope" }), /owner\/repo/);
});

Deno.test("validateActivationInfo accepts standard base64 and trims it", () => {
  assertEquals(validateActivationInfo(ACTIVATION_INFO), ACTIVATION_INFO);
  assertEquals(validateActivationInfo(`  ${ACTIVATION_INFO}\n`), ACTIVATION_INFO);
  assertEquals(validateActivationInfo("YWJj"), "YWJj");
});

Deno.test("validateActivationInfo rejects missing, malformed and oversized input", () => {
  assertThrows(() => validateActivationInfo(undefined), /required/);
  assertThrows(() => validateActivationInfo(42), /required/);
  assertThrows(() => validateActivationInfo("   "), /required/);
  assertThrows(() => validateActivationInfo("not base64!"), /standard base64/);
  assertThrows(() => validateActivationInfo("YQ"), /standard base64/);

  const oversized = "A".repeat(Math.ceil((MAX_ACTIVATION_INFO_BYTES + 1) / 3) * 4);
  const error = assertThrows(() => validateActivationInfo(oversized), /exceeds/) as BarkError;
  assertEquals(error.code, 413);
});

Deno.test("start dispatches the custom activation-info with a correlation id", async () => {
  let correlationId = "";
  let dispatched = "";
  let dispatchRef = "";
  const client = createGitHubWorkflowClient(CONFIG, {
    sleep: async () => {},
    pollAttempts: 3,
    fetchImpl: (input, init) => {
      const url = String(input);
      if (url.endsWith("/dispatches")) {
        const headers = init?.headers as Record<string, string>;
        assertEquals(headers["authorization"], "Bearer github-token-value");
        const body = JSON.parse(String(init?.body)) as {
          ref: string;
          inputs: { activation_info: string; correlation_id: string };
        };
        dispatchRef = body.ref;
        dispatched = body.inputs.activation_info;
        correlationId = body.inputs.correlation_id;
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(
        json({ workflow_runs: [runJson(`APNs device info ${correlationId}`)] }),
      );
    },
  });

  const run = await client.start(ACTIVATION_INFO);
  assertEquals(dispatchRef, "main");
  assertEquals(dispatched, ACTIVATION_INFO);
  assertEquals(correlationId.length, 36);
  assertEquals(run.id, 42);
  assertEquals(run.status, "queued");
  assertEquals(run.conclusion, null);
});

Deno.test("start ignores unrelated runs and waits for its own", async () => {
  let correlationId = "";
  let listCalls = 0;
  let sleeps = 0;
  const client = createGitHubWorkflowClient(CONFIG, {
    sleep: () => {
      sleeps++;
      return Promise.resolve();
    },
    pollAttempts: 3,
    fetchImpl: (input, init) => {
      const url = String(input);
      if (url.endsWith("/dispatches")) {
        const body = JSON.parse(String(init?.body)) as { inputs: { correlation_id: string } };
        correlationId = body.inputs.correlation_id;
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      listCalls++;
      return Promise.resolve(json({
        workflow_runs: listCalls === 1
          ? [runJson("APNs device info manual")]
          : [runJson("APNs device info manual"), runJson(`APNs device info ${correlationId}`)],
      }));
    },
  });

  const run = await client.start(ACTIVATION_INFO);
  assertEquals(run.id, 42);
  assertEquals(listCalls, 2);
  assertEquals(sleeps, 1);
});

Deno.test("start rejects when the dispatched run never appears", async () => {
  const client = createGitHubWorkflowClient(CONFIG, {
    sleep: async () => {},
    pollAttempts: 2,
    fetchImpl: (input) => {
      const url = String(input);
      if (url.endsWith("/dispatches")) return Promise.resolve(new Response(null, { status: 204 }));
      return Promise.resolve(json({ workflow_runs: [] }));
    },
  });

  const error = await assertRejects(
    () => client.start(ACTIVATION_INFO),
    /did not appear/,
  ) as BarkError;
  assertEquals(error.code, 504);
});

Deno.test("getRun maps upstream failures without echoing the credential", async () => {
  const notFound = createGitHubWorkflowClient(CONFIG, {
    fetchImpl: () => Promise.resolve(json({ message: "Not Found" }, 404)),
  });
  const missing = await assertRejects(() => notFound.getRun(7), /github api 404/) as BarkError;
  assertEquals(missing.code, 404);

  const denied = createGitHubWorkflowClient({ ...CONFIG, token: "super-secret-token" }, {
    fetchImpl: () => Promise.resolve(json({ message: "Bad credentials" }, 401)),
  });
  const failure = await assertRejects(() => denied.getRun(7), /github api 401/) as BarkError;
  assertEquals(failure.code, 502);
  assertEquals(failure.message.includes("super-secret-token"), false);
});

Deno.test("getRun maps the GitHub fields", async () => {
  const client = createGitHubWorkflowClient(CONFIG, {
    fetchImpl: () =>
      Promise.resolve(json(runJson("run", {
        status: "completed",
        conclusion: "success",
      }))),
  });

  assertEquals(await client.getRun(42), {
    id: 42,
    status: "completed",
    conclusion: "success",
    run_url: "https://github.com/owner/repo/actions/runs/42",
  });
});

Deno.test("getResult unzips the signature artifact", async () => {
  const client = createGitHubWorkflowClient(CONFIG, {
    fetchImpl: (input) => {
      const url = String(input);
      if (url === ARCHIVE_URL) {
        const zip = fromBase64(DEFLATE_DEVICE_INFO_ZIP);
        return Promise.resolve(new Response(zip.slice().buffer, { status: 200 }));
      }
      return Promise.resolve(json({
        artifacts: [{
          name: "apns-device-info",
          expired: false,
          archive_download_url: ARCHIVE_URL,
        }],
      }));
    },
  });

  assertEquals(await client.getResult(42), SIGNED_INFO_PAYLOAD);
});

Deno.test("getResult reports a missing or expired artifact", async () => {
  const missing = createGitHubWorkflowClient(CONFIG, {
    fetchImpl: () => Promise.resolve(json({ artifacts: [] })),
  });
  assertEquals(await missing.getResult(42), null);

  const expired = createGitHubWorkflowClient(CONFIG, {
    fetchImpl: () =>
      Promise.resolve(json({
        artifacts: [{
          name: "apns-device-info",
          expired: true,
          archive_download_url: ARCHIVE_URL,
        }],
      })),
  });
  const error = await assertRejects(() => expired.getResult(42), /expired/) as BarkError;
  assertEquals(error.code, 410);
});

function stubClient(run: RunSummary, result: SignedInfo | null = null): WorkflowClient {
  return {
    start: (activationInfo) => {
      assertEquals(activationInfo, ACTIVATION_INFO);
      return Promise.resolve(run);
    },
    getRun: () => Promise.resolve(run),
    getResult: () => Promise.resolve(result),
  };
}

const COMPLETED: RunSummary = {
  id: 42,
  status: "completed",
  conclusion: "success",
  run_url: "https://github.com/owner/repo/actions/runs/42",
};

Deno.test("start answers 202 with the run to poll", async () => {
  const handlers = createApnsDeviceHandlers(stubClient({ ...COMPLETED, status: "queued" }));
  const response = await handlers.start(ACTIVATION_INFO);
  assertEquals(response.status, 202);

  const body = await response.json() as { code: number; data: RunSummary };
  assertEquals(body.code, 202);
  assertEquals(body.data.id, 42);
  assertEquals(body.data.status, "queued");
});

Deno.test("fetch answers 202 while the run is not finished", async () => {
  const handlers = createApnsDeviceHandlers(stubClient({ ...COMPLETED, status: "in_progress" }));
  const response = await handlers.fetch(42);
  assertEquals(response.status, 202);

  const body = await response.json() as { code: number; data: RunSummary };
  assertEquals(body.code, 202);
  assertEquals(body.data.status, "in_progress");
});

Deno.test("fetch returns the signature and certificate chain", async () => {
  const handlers = createApnsDeviceHandlers(stubClient(COMPLETED, SIGNED_INFO_PAYLOAD));
  const response = await handlers.fetch(42);
  assertEquals(response.status, 200);

  const body = await response.json() as {
    code: number;
    data: { conclusion: string; signature: string; certificate_chain: string };
  };
  assertEquals(body.code, 200);
  assertEquals(body.data.conclusion, "success");
  assertEquals(body.data.signature, SIGNED_INFO_PAYLOAD.signature);
  assertEquals(body.data.certificate_chain, SIGNED_INFO_PAYLOAD.certificate_chain);
});

Deno.test("fetch keeps polling while the artifact is still pending", async () => {
  const handlers = createApnsDeviceHandlers(stubClient(COMPLETED, null));
  const response = await handlers.fetch(42);
  assertEquals(response.status, 202);
});

Deno.test("fetch reports a failed run without a signature", async () => {
  const handlers = createApnsDeviceHandlers(stubClient({
    ...COMPLETED,
    conclusion: "failure",
  }));
  const response = await handlers.fetch(42);
  assertEquals(response.status, 200);

  const body = await response.json() as {
    message: string;
    data: { conclusion: string; signature: unknown; certificate_chain: unknown };
  };
  assertEquals(body.message, "workflow failure");
  assertEquals(body.data.conclusion, "failure");
  assertEquals(body.data.signature, null);
  assertEquals(body.data.certificate_chain, null);
});

Deno.test("authorization accepts only the configured bearer token", () => {
  assertEquals(authorized(request("device-token-value"), "device-token-value"), true);
  assertEquals(authorized(request("wrong"), "device-token-value"), false);
  assertEquals(authorized(request(), "device-token-value"), false);
  assertEquals(
    authorized(
      new Request("https://example.test", { headers: { authorization: "Basic abc" } }),
      "device-token-value",
    ),
    false,
  );

  const response = unauthorizedResponse();
  assertEquals(response.status, 401);
  assertEquals(response.headers.get("www-authenticate"), 'Bearer realm="apns-device"');
});
