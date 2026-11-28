/**
 * APNs device info — sign a caller-supplied activation-info, then poll the result.
 *
 * The workflow runs on a macOS GitHub runner (a Supabase Edge Function cannot
 * drive Apple's signer), so the two calls are deliberate:
 *
 *   POST /functions/v1/apns-device           → 202 { id, status, run_url }
 *   GET  /functions/v1/apns-device/<run_id>  → 202 while running, 200 with
 *                                              { signature, certificate_chain }
 *
 * The POST body is `{ "activation_info": "<base64 plist>" }`; the workflow only
 * signs it. Both calls need `Authorization: Bearer <APNS_DEVICE_TOKEN>`. The
 * GitHub credential is `GITHUB_TOKEN`; it never reaches a response.
 *
 * Workflow: .github/workflows/apns-device.yml
 */

import {
  authorized,
  createApnsDeviceHandlers,
  createGitHubWorkflowClient,
  parseApnsDeviceConfig,
  unauthorizedResponse,
  validateActivationInfo,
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

/** Reads `{ "activation_info": "<base64>" }` — the plist the workflow signs. */
async function activationInfoFrom(request: Request): Promise<string> {
  const raw = await request.text();
  if (raw.trim() === "") throw new BarkError("request body is required", 400);

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BarkError("malformed json", 400);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new BarkError("malformed json", 400);
  }
  return validateActivationInfo((parsed as Record<string, unknown>)["activation_info"]);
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
      return await handlers.start(await activationInfoFrom(request));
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
