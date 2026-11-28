/**
 * APNs device info — dispatch the apsd workflow, then poll the result.
 *
 * The workflow runs on a fixed macOS GitHub runner (a Supabase Edge Function
 * cannot drive Apple's signer), so the two calls are deliberate:
 *
 *   POST /functions/v1/apns-device           → 202 { id, status, run_url, mode }
 *   GET  /functions/v1/apns-device/<run_id>  → 202 while running, 200 with the
 *                                              workflow's result
 *
 * The POST body selects the mode:
 *
 *   { "activation_info": "<base64 plist>" }            default, sign only
 *   { "mode": "activate", "udid": "<udid>" }           apsd + Albert
 *
 * Both calls need `Authorization: Bearer <APNS_DEVICE_TOKEN>`. The GitHub
 * credential is `GITHUB_TOKEN`; it never reaches a response.
 *
 * Workflow: .github/workflows/apns-device.yml
 */

import {
  authorized,
  createApnsDeviceHandlers,
  createGitHubWorkflowClient,
  parseApnsDeviceConfig,
  parseStartInput,
  type StartInput,
  unauthorizedResponse,
} from "../_shared/apns_device.ts";
import { ConfigError } from "../_shared/config.ts";
import { logEvent } from "../_shared/log.ts";
import {
  BarkError,
  envelopeResponse,
  errorResponse,
  failed,
  optionsResponse,
} from "../_shared/response.ts";
import {
  methodNotAllowedResponse,
  notFoundResponse,
  splitPath,
  stripPrefix,
} from "../_shared/router.ts";

const FUNCTION_SLUG = "apns-device";

/** Reads the mode and its input; an omitted `mode` means sign-only. */
async function startInputFrom(request: Request): Promise<StartInput> {
  const raw = await request.text();
  if (raw.trim() === "") throw new BarkError("request body is required", 400);

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BarkError("malformed json", 400);
  }
  return parseStartInput(parsed);
}

export async function handler(request: Request): Promise<Response> {
  if (request.method.toUpperCase() === "OPTIONS") return optionsResponse();

  let config;
  try {
    config = parseApnsDeviceConfig(Deno.env.toObject());
  } catch (error) {
    if (error instanceof ConfigError) {
      logEvent("config_error", { function: FUNCTION_SLUG, variable: error.variable });
      return envelopeResponse(failed(503, error.message));
    }
    throw error;
  }

  if (!authorized(request, config.accessToken)) return unauthorizedResponse();

  const remainder = stripPrefix(new URL(request.url).pathname, FUNCTION_SLUG);
  if (remainder === null) return notFoundResponse();

  const segments = splitPath(remainder);
  const method = request.method.toUpperCase();
  const handlers = createApnsDeviceHandlers(createGitHubWorkflowClient(config));

  try {
    if (segments.length === 0) {
      if (method !== "POST") return methodNotAllowedResponse(["POST"]);
      return await handlers.start(await startInputFrom(request));
    }
    if (segments.length === 1 && /^\d+$/.test(segments[0])) {
      if (method !== "GET") return methodNotAllowedResponse(["GET"]);
      return await handlers.fetch(Number(segments[0]));
    }
    return notFoundResponse();
  } catch (error) {
    logEvent("apns_device_error", {
      route: segments.length === 0 ? "start" : "fetch",
      error: error instanceof Error ? error.name : typeof error,
      message: error instanceof Error ? error.message : String(error),
    });
    return errorResponse(error);
  }
}

if (import.meta.main) {
  Deno.serve(handler);
}
