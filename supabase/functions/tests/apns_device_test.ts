import { assertEquals, assertRejects, assertThrows } from "./asserts.ts";
import {
  ACTIVATION_RESULT,
  DEFLATE_DEVICE_INFO_ZIP,
  SIGN_DEVICE_INFO_ZIP,
  SIGNED_RESULT,
} from "./fixtures.ts";
import {
  type ApnsDeviceConfig,
  authorized,
  createApnsDeviceHandlers,
  createGitHubWorkflowClient,
  MAX_ACTIVATION_INFO_BYTES,
  parseApnsDeviceConfig,
  parseStartInput,
  type RunSummary,
  unauthorizedResponse,
  validateActivationInfo,
  validateUdid,
  type WorkflowClient,
  type WorkflowResult,
} from "../_shared/apns_device.ts";
import { BarkError } from "../_shared/response.ts";

const CONFIG: ApnsDeviceConfig = {
  token: "github-token-value",
  repository: "owner/repo",
  workflow: "apns-device.yml",
  ref: "main",
  artifact: "apns-device-info",
  apiUrl: "https://api.github.com",
  accessToken: "device-token-value",
};

const UDID = "E2E90000-0000-4000-8000-000000000001";
const ACTIVATION_INFO = "YWN0aXZhdGlvbg==";
const ACTIVATE_ARCHIVE = "https://api.github.com/repos/owner/repo/actions/artifacts/9/zip";
const SIGN_ARCHIVE = "https://api.github.com/repos/owner/repo/actions/artifacts/8/zip";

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

function zipResponse(base64: string): Response {
  const zip = fromBase64(base64);
  return new Response(zip.slice().buffer, { status: 200 });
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

Deno.test("validateUdid accepts UDID shapes and trims them", () => {
  assertEquals(validateUdid(UDID), UDID);
  assertEquals(validateUdid(`  ${UDID}\n`), UDID);
  assertEquals(validateUdid("a".repeat(40)), "a".repeat(40));
  assertEquals(validateUdid("ABCDEF12-3456"), "ABCDEF12-3456");
});

Deno.test("validateUdid rejects missing and malformed input", () => {
  assertThrows(() => validateUdid(undefined), /required/);
  assertThrows(() => validateUdid(42), /required/);
  assertThrows(() => validateUdid("short"), /8-64/);
  assertThrows(() => validateUdid("not a udid"), /8-64/);
  assertThrows(() => validateUdid("a".repeat(65)), /8-64/);
});

Deno.test("parseStartInput defaults to sign and selects the matching mode", () => {
  assertEquals(parseStartInput({ activation_info: ACTIVATION_INFO }), {
    mode: "sign",
    activationInfo: ACTIVATION_INFO,
  });
  assertEquals(parseStartInput({ mode: "sign", activation_info: ACTIVATION_INFO }), {
    mode: "sign",
    activationInfo: ACTIVATION_INFO,
  });
  assertEquals(parseStartInput({ mode: "activate", udid: UDID }), {
    mode: "activate",
    udid: UDID,
  });

  assertThrows(() => parseStartInput(null), /malformed/);
  assertThrows(() => parseStartInput([]), /malformed/);
  assertThrows(() => parseStartInput({ mode: "sign" }), /activation_info/);
  assertThrows(() => parseStartInput({ mode: "activate" }), /udid/);
  assertThrows(() => parseStartInput({ mode: "other" }), /mode must be/);
});

Deno.test("sign mode dispatches the activation-info and returns a sign run", async () => {
  let correlationId = "";
  let dispatched = "";
  let dispatchMode = "";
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
          inputs: { mode: string; activation_info: string; correlation_id: string };
        };
        assertEquals(body.ref, "main");
        dispatchMode = body.inputs.mode;
        dispatched = body.inputs.activation_info;
        correlationId = body.inputs.correlation_id;
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(
        json({ workflow_runs: [runJson(`APNs device sign ${correlationId}`)] }),
      );
    },
  });

  const run = await client.start({ mode: "sign", activationInfo: ACTIVATION_INFO });
  assertEquals(dispatchMode, "sign");
  assertEquals(dispatched, ACTIVATION_INFO);
  assertEquals(correlationId.length, 36);
  assertEquals(run, {
    id: 42,
    status: "queued",
    conclusion: null,
    run_url: "https://github.com/owner/repo/actions/runs/42",
    mode: "sign",
  });
});

Deno.test("activate mode dispatches the UDID and returns an activate run", async () => {
  let correlationId = "";
  let dispatched = "";
  let dispatchMode = "";
  const client = createGitHubWorkflowClient(CONFIG, {
    sleep: async () => {},
    pollAttempts: 3,
    fetchImpl: (input, init) => {
      const url = String(input);
      if (url.endsWith("/dispatches")) {
        const body = JSON.parse(String(init?.body)) as {
          inputs: { mode: string; udid: string; correlation_id: string };
        };
        dispatchMode = body.inputs.mode;
        dispatched = body.inputs.udid;
        correlationId = body.inputs.correlation_id;
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(
        json({ workflow_runs: [runJson(`APNs device activate ${correlationId}`)] }),
      );
    },
  });

  const run = await client.start({ mode: "activate", udid: UDID });
  assertEquals(dispatchMode, "activate");
  assertEquals(dispatched, UDID);
  assertEquals(run.mode, "activate");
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
        workflow_runs: listCalls === 1 ? [runJson("APNs device sign manual")] : [
          runJson("APNs device sign manual"),
          runJson(`APNs device sign ${correlationId}`),
        ],
      }));
    },
  });

  const run = await client.start({ mode: "sign", activationInfo: ACTIVATION_INFO });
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
    () => client.start({ mode: "sign", activationInfo: ACTIVATION_INFO }),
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

Deno.test("getRun maps the GitHub fields and the mode", async () => {
  const client = createGitHubWorkflowClient(CONFIG, {
    fetchImpl: () =>
      Promise.resolve(json(runJson("APNs device activate abc", {
        status: "completed",
        conclusion: "success",
      }))),
  });

  assertEquals(await client.getRun(42), {
    id: 42,
    status: "completed",
    conclusion: "success",
    run_url: "https://github.com/owner/repo/actions/runs/42",
    mode: "activate",
  });
});

Deno.test("getResult unzips the activate result", async () => {
  const client = createGitHubWorkflowClient(CONFIG, {
    fetchImpl: (input) => {
      const url = String(input);
      if (url === ACTIVATE_ARCHIVE) return Promise.resolve(zipResponse(DEFLATE_DEVICE_INFO_ZIP));
      return Promise.resolve(json({
        artifacts: [{
          name: "apns-device-info",
          expired: false,
          archive_download_url: ACTIVATE_ARCHIVE,
        }],
      }));
    },
  });

  assertEquals(await client.getResult(42), ACTIVATION_RESULT);
});

Deno.test("getResult unzips the sign result", async () => {
  const client = createGitHubWorkflowClient(CONFIG, {
    fetchImpl: (input) => {
      const url = String(input);
      if (url === SIGN_ARCHIVE) return Promise.resolve(zipResponse(SIGN_DEVICE_INFO_ZIP));
      return Promise.resolve(json({
        artifacts: [{
          name: "apns-device-info",
          expired: false,
          archive_download_url: SIGN_ARCHIVE,
        }],
      }));
    },
  });

  assertEquals(await client.getResult(42), SIGNED_RESULT);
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
          archive_download_url: ACTIVATE_ARCHIVE,
        }],
      })),
  });
  const error = await assertRejects(() => expired.getResult(42), /expired/) as BarkError;
  assertEquals(error.code, 410);
});

function stubClient(run: RunSummary, result: WorkflowResult | null = null): WorkflowClient {
  return {
    start: () => Promise.resolve(run),
    getRun: () => Promise.resolve(run),
    getResult: () => Promise.resolve(result),
  };
}

const COMPLETED: RunSummary = {
  id: 42,
  status: "completed",
  conclusion: "success",
  run_url: "https://github.com/owner/repo/actions/runs/42",
  mode: "sign",
};

Deno.test("start answers 202 with the run to poll", async () => {
  const handlers = createApnsDeviceHandlers(stubClient({ ...COMPLETED, status: "queued" }));
  const response = await handlers.start({ mode: "sign", activationInfo: ACTIVATION_INFO });
  assertEquals(response.status, 202);

  const body = await response.json() as { code: number; data: RunSummary };
  assertEquals(body.code, 202);
  assertEquals(body.data.id, 42);
  assertEquals(body.data.mode, "sign");
});

Deno.test("fetch answers 202 while the run is not finished", async () => {
  const handlers = createApnsDeviceHandlers(stubClient({ ...COMPLETED, status: "in_progress" }));
  const response = await handlers.fetch(42);
  assertEquals(response.status, 202);

  const body = await response.json() as { code: number; data: RunSummary };
  assertEquals(body.code, 202);
  assertEquals(body.data.status, "in_progress");
});

Deno.test("fetch returns the sign result", async () => {
  const handlers = createApnsDeviceHandlers(stubClient(COMPLETED, SIGNED_RESULT));
  const response = await handlers.fetch(42);
  assertEquals(response.status, 200);

  const body = await response.json() as { code: number; data: WorkflowResult };
  assertEquals(body.code, 200);
  assertEquals(body.data.mode, "sign");
  assertEquals(body.data.signature, SIGNED_RESULT.signature);
  assertEquals(body.data.certificate_chain, SIGNED_RESULT.certificate_chain);
  assertEquals(body.data.private_key, null);
  assertEquals(body.data.albert_response, null);
});

Deno.test("fetch returns the activate result", async () => {
  const handlers = createApnsDeviceHandlers(stubClient(
    { ...COMPLETED, mode: "activate" },
    ACTIVATION_RESULT,
  ));
  const response = await handlers.fetch(42);
  assertEquals(response.status, 200);

  const body = await response.json() as { code: number; data: WorkflowResult };
  assertEquals(body.code, 200);
  assertEquals(body.data.mode, "activate");
  assertEquals(body.data.private_key, ACTIVATION_RESULT.private_key);
  assertEquals(body.data.albert_status, 200);
  assertEquals(body.data.albert_response, ACTIVATION_RESULT.albert_response);
});

Deno.test("fetch keeps polling while the artifact is still pending", async () => {
  const handlers = createApnsDeviceHandlers(stubClient(COMPLETED, null));
  const response = await handlers.fetch(42);
  assertEquals(response.status, 202);
});

Deno.test("fetch returns Albert's rejection from a failed run", async () => {
  const rejected: WorkflowResult = {
    ...ACTIVATION_RESULT,
    albert_status: 403,
    albert_response: "<b>rejected</b>",
    error: "albert rejected the activation: rejected",
  };
  const handlers = createApnsDeviceHandlers(stubClient({
    ...COMPLETED,
    mode: "activate",
    conclusion: "failure",
  }, rejected));

  const response = await handlers.fetch(42);
  assertEquals(response.status, 200);

  const body = await response.json() as {
    message: string;
    data: WorkflowResult & { conclusion: string };
  };
  assertEquals(body.message, rejected.error);
  assertEquals(body.data.conclusion, "failure");
  assertEquals(body.data.albert_status, 403);
  assertEquals(body.data.albert_response, "<b>rejected</b>");
});

Deno.test("fetch reports a failed run with no artifact", async () => {
  const handlers = createApnsDeviceHandlers(stubClient({
    ...COMPLETED,
    conclusion: "failure",
  }));
  const response = await handlers.fetch(42);
  assertEquals(response.status, 200);

  const body = await response.json() as { message: string; data: WorkflowResult };
  assertEquals(body.message, "workflow failure");
  assertEquals(body.data.mode, "sign");
  assertEquals(body.data.signature, null);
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
