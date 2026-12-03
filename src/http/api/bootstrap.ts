import type { Handler } from "hono";
import { z } from "zod";
import { D1TokenRepository } from "../../adapters/d1/tokens";
import { getIsolateAdmission } from "../../application/admission";
import {
  BootstrapAlreadyInitializedError,
  BootstrapAuthenticationError,
  BootstrapConfigurationError,
  BootstrapService,
  BootstrapStorageError,
} from "../../application/bootstrap";
import type { AuthFailureDecision } from "../../application/session";
import type { ApplicationBindings } from "../../application/tokens";
import { parseRuntimeConfig } from "../../env";
import { BoundedBodyError, boundedBodySource, readBoundedBody } from "../bounded-body";
import { type AuthFailureGuard, createAuthFailureGuard } from "../middleware/api-auth";
import { apiErrorBody, requestId } from "../middleware/authenticate";
import { emitApiFailureDiagnostic, type ApiFailureDiagnosticEvent } from "./diagnostics";

const MAX_BOOTSTRAP_BODY_BYTES = 2_048;
const bootstrapBodySchema = z.strictObject({
  secret: z.string().min(1).max(512),
});
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

function acceptsJson(contentType: string | undefined): boolean {
  if (contentType === undefined) {
    return false;
  }
  const [mediaType, ...parameters] = contentType
    .split(";")
    .map((part) => part.trim().toLowerCase());
  if (mediaType !== "application/json") {
    return false;
  }
  return parameters.every((parameter) => parameter === "" || parameter === "charset=utf-8");
}

function fail(
  context: Parameters<
    Handler<{
      Bindings: ApplicationBindings;
    }>
  >[0],
  status: 400 | 401 | 409 | 408 | 413 | 429 | 503,
  code: string,
  message: string,
  retryAfterSeconds?: number,
  diagnosticEvent?: ApiFailureDiagnosticEvent,
): Response {
  const id = requestId();
  context.header("Cache-Control", "no-store");
  context.header("X-Request-ID", id);
  if (retryAfterSeconds !== undefined) {
    context.header("Retry-After", String(retryAfterSeconds));
  }
  if (status === 503) {
    emitApiFailureDiagnostic(
      diagnosticEvent ??
        (code === "AUTHENTICATION_UNAVAILABLE"
          ? "authentication.storage.failure"
          : "http.unknown.failure"),
      code,
      id,
    );
  }
  if (status === 408 || status === 429) {
    emitApiFailureDiagnostic("resource_budget.rejection", code, id);
  }
  return context.json(apiErrorBody(code, message, id), status);
}

type BootstrapContext = Parameters<
  Handler<{
    Bindings: ApplicationBindings;
  }>
>[0];

export interface BootstrapHandlerOptions {
  readonly authFailure?: (env: ApplicationBindings) => AuthFailureGuard;
}

async function recordBootstrapAuthenticationFailure(
  context: BootstrapContext,
  options: BootstrapHandlerOptions,
): Promise<Response> {
  let failureGuard: AuthFailureGuard;
  try {
    failureGuard = options.authFailure?.(context.env) ?? createAuthFailureGuard(context.env);
  } catch {
    return fail(
      context,
      503,
      "BOOTSTRAP_UNAVAILABLE",
      "Authentication rate limiting is unavailable",
      undefined,
      "authentication.storage.failure",
    );
  }
  let decision: AuthFailureDecision;
  try {
    decision = await failureGuard.record(context.req.raw);
  } catch {
    return fail(
      context,
      503,
      "BOOTSTRAP_UNAVAILABLE",
      "Authentication rate limiting is unavailable",
      undefined,
      "authentication.storage.failure",
    );
  }
  if (decision.kind === "limited") {
    return fail(
      context,
      429,
      "AUTHENTICATION_RATE_LIMITED",
      "Too many authentication failures",
      decision.retryAfterSeconds,
    );
  }
  if (decision.kind === "unavailable") {
    return fail(
      context,
      503,
      "BOOTSTRAP_UNAVAILABLE",
      "Authentication rate limiting is unavailable",
      undefined,
      "authentication.storage.failure",
    );
  }
  return fail(context, 401, "INVALID_BOOTSTRAP_SECRET", "Bootstrap secret is invalid");
}

export function createBootstrapHandler(options: BootstrapHandlerOptions = {}): Handler<{
  Bindings: ApplicationBindings;
}> {
  return async (context) => {
    const store = new D1TokenRepository(context.env.DB);
    const service = new BootstrapService(store, context.env.BOOTSTRAP_SECRET);
    const config = parseRuntimeConfig(context.env);

    try {
      if (await service.isInitialized()) {
        return fail(context, 409, "ALREADY_INITIALIZED", "Installation is already initialized");
      }
    } catch {
      return fail(
        context,
        503,
        "BOOTSTRAP_UNAVAILABLE",
        "Bootstrap storage is unavailable",
        undefined,
        "http.unknown.failure",
      );
    }

    if (!acceptsJson(context.req.header("Content-Type"))) {
      return fail(context, 400, "INVALID_CONTENT_TYPE", "Content-Type must be application/json");
    }
    const contentEncoding = context.req.header("Content-Encoding");
    if (contentEncoding !== undefined && contentEncoding.toLowerCase() !== "identity") {
      return fail(
        context,
        400,
        "INVALID_CONTENT_ENCODING",
        "Encoded request bodies are not accepted",
      );
    }

    let body: Uint8Array;
    try {
      body = await readBoundedBody(boundedBodySource(context.req.raw), {
        maxBytes: MAX_BOOTSTRAP_BODY_BYTES,
        deadlineMs: config.requestBodyReadDeadlineMs,
        admission: getIsolateAdmission("bounded-request-body", config.maxRequestBodiesPerIsolate),
      });
    } catch (error) {
      if (!(error instanceof BoundedBodyError)) {
        throw error;
      }
      const status =
        error.code === "BODY_TOO_LARGE"
          ? 413
          : error.code === "BODY_READ_TIMEOUT"
            ? 408
            : error.code === "BODY_ADMISSION_EXCEEDED"
              ? 429
              : 400;
      const code =
        error.code === "BODY_INVALID" || error.code === "BODY_ABORTED"
          ? "INVALID_BODY"
          : error.code;
      return fail(
        context,
        status,
        code,
        error.code === "BODY_TOO_LARGE"
          ? "Bootstrap request body is too large"
          : error.code === "BODY_READ_TIMEOUT"
            ? "Bootstrap request body read deadline exceeded"
            : error.code === "BODY_ADMISSION_EXCEEDED"
              ? "Too many request bodies are being read"
              : "Bootstrap request body is invalid",
        status === 429 ? 1 : undefined,
      );
    }

    let input: unknown;
    try {
      input = JSON.parse(textDecoder.decode(body));
    } catch {
      return fail(context, 400, "INVALID_JSON", "Bootstrap request body must be valid JSON");
    }
    const parsed = bootstrapBodySchema.safeParse(input);
    if (!parsed.success) {
      return fail(
        context,
        400,
        "INVALID_BODY",
        "Bootstrap request body must contain only the secret field",
      );
    }

    try {
      const result = await service.initialize(parsed.data.secret, requestId());
      context.header("Cache-Control", "no-store");
      return context.json(
        {
          installed: true,
          installation: { initializedAt: result.initializedAt },
          token: {
            tokenId: result.token.tokenId,
            secret: result.token.secret,
            role: result.token.role,
            expiresAt: result.token.expiresAt,
          },
        },
        201,
      );
    } catch (error) {
      if (error instanceof BootstrapAlreadyInitializedError) {
        return fail(context, 409, "ALREADY_INITIALIZED", "Installation is already initialized");
      }
      if (error instanceof BootstrapAuthenticationError) {
        return recordBootstrapAuthenticationFailure(context, options);
      }
      if (error instanceof BootstrapConfigurationError) {
        return fail(
          context,
          503,
          "BOOTSTRAP_UNAVAILABLE",
          "Bootstrap is unavailable",
          undefined,
          "http.configuration.failure",
        );
      }
      if (error instanceof BootstrapStorageError) {
        return fail(
          context,
          503,
          "BOOTSTRAP_UNAVAILABLE",
          "Bootstrap is unavailable",
          undefined,
          "http.unknown.failure",
        );
      }
      return fail(
        context,
        503,
        "BOOTSTRAP_UNAVAILABLE",
        "Bootstrap storage is unavailable",
        undefined,
        "http.unknown.failure",
      );
    }
  };
}

export const bootstrapHandler = createBootstrapHandler();
