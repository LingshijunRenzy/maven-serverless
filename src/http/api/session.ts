import { type Context, Hono } from "hono";
import { z } from "zod";

import { getIsolateAdmission } from "../../application/admission";
import {
  type SessionEnvironment,
  type SessionService,
  serializeSessionCookie,
} from "../../application/session";
import type { ApplicationBindings } from "../../application/tokens";
import {
  type ApiAuthOptions,
  type ApiAuthVariables,
  authenticationFailureResponse,
  createApiAuthMiddleware,
  createSessionRuntime,
  getApiAuthentication,
  type SessionRuntime,
  validateRequestOrigin,
} from "../middleware/api-auth";
import { apiErrorBody, requestId } from "../middleware/authenticate";
import { BoundedBodyError, boundedBodySource, readBoundedBody } from "../bounded-body";
import { emitApiFailureDiagnostic } from "./diagnostics";

const MAX_LOGIN_BODY_BYTES = 2_048;
const loginSchema = z.strictObject({
  tokenId: z.string().min(1).max(128),
  secret: z.string().min(1).max(512),
});
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

type SessionContext = Context<{
  Bindings: ApplicationBindings;
  Variables: ApiAuthVariables;
}>;

function acceptsJson(contentType: string | undefined): boolean {
  if (contentType === undefined) {
    return false;
  }
  const [mediaType, ...parameters] = contentType
    .split(";")
    .map((part) => part.trim().toLowerCase());
  return (
    mediaType === "application/json" &&
    parameters.every((parameter) => parameter === "" || parameter === "charset=utf-8")
  );
}

function fail(
  context: SessionContext,
  status: 400 | 401 | 403 | 408 | 413 | 429 | 500 | 503,
  code: string,
  message: string,
  retryAfterSeconds?: number,
): Response {
  const id = requestId();
  context.header("Cache-Control", "no-store");
  context.header("X-Request-ID", id);
  if (retryAfterSeconds !== undefined) {
    context.header("Retry-After", String(retryAfterSeconds));
  }
  if (status === 500 || status === 503) {
    emitApiFailureDiagnostic(
      status === 500
        ? "http.unknown.failure"
        : code === "CONFIGURATION_UNAVAILABLE"
          ? "http.configuration.failure"
          : "authentication.storage.failure",
      code,
      id,
    );
  }
  if (status === 408 || status === 429) {
    emitApiFailureDiagnostic("resource_budget.rejection", code, id);
  }
  return context.json(apiErrorBody(code, message, id), status);
}

function publicSession(context: SessionContext): Response {
  const authentication = getApiAuthentication(context);
  const id = requestId();
  context.header("Cache-Control", "no-store");
  context.header("X-Request-ID", id);
  return context.json({
    identity: authentication.identity,
    csrfToken: authentication.csrfToken,
    expiresAt: authentication.expiresAt,
  });
}

export function createSessionApiRouter(options: ApiAuthOptions = {}): Hono<{
  Bindings: ApplicationBindings;
  Variables: ApiAuthVariables;
}> {
  const router = new Hono<{
    Bindings: ApplicationBindings;
    Variables: ApiAuthVariables;
  }>();
  const apiAuth = createApiAuthMiddleware(options);

  router.post("/session", async (context) => {
    let runtime: SessionRuntime;
    try {
      runtime = createSessionRuntime(context.env, options);
    } catch {
      return fail(
        context,
        503,
        "CONFIGURATION_UNAVAILABLE",
        "Service configuration is unavailable",
      );
    }

    const originFailure = validateRequestOrigin(
      context.req.method,
      "session",
      context.req.raw.headers,
      runtime.config.appOrigin,
    );
    if (originFailure !== null) {
      return fail(
        context,
        403,
        "FORBIDDEN",
        originFailure === "cross_site"
          ? "Cross-site writes are not allowed"
          : "The request Origin is not allowed",
      );
    }
    if (!acceptsJson(context.req.header("Content-Type"))) {
      return fail(context, 400, "INVALID_CONTENT_TYPE", "Content-Type must be application/json");
    }
    const encoding = context.req.header("Content-Encoding");
    if (encoding !== undefined && encoding.toLowerCase() !== "identity") {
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
        maxBytes: MAX_LOGIN_BODY_BYTES,
        deadlineMs: runtime.config.requestBodyReadDeadlineMs,
        admission: getIsolateAdmission(
          "bounded-request-body",
          runtime.config.maxRequestBodiesPerIsolate,
        ),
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
          ? "Login request body is too large"
          : error.code === "BODY_READ_TIMEOUT"
            ? "Login request body read deadline exceeded"
            : error.code === "BODY_ADMISSION_EXCEEDED"
              ? "Too many request bodies are being read"
              : "Login request body is invalid",
        status === 429 ? 1 : undefined,
      );
    }
    let input: unknown;
    try {
      input = JSON.parse(textDecoder.decode(body));
    } catch {
      return fail(context, 400, "INVALID_JSON", "Login request body must be valid JSON");
    }
    const parsed = loginSchema.safeParse(input);
    if (!parsed.success) {
      return fail(
        context,
        400,
        "INVALID_BODY",
        "Login request body must contain only tokenId and secret",
      );
    }

    let result: Awaited<ReturnType<SessionService["login"]>>;
    try {
      result = await runtime.service.login(parsed.data.tokenId, parsed.data.secret);
    } catch {
      return fail(context, 500, "INTERNAL_ERROR", "Internal server error");
    }
    if (result.kind === "invalid") {
      return authenticationFailureResponse(context, runtime);
    }
    if (result.kind === "active_limit") {
      return fail(
        context,
        429,
        "ACTIVE_SESSION_LIMIT",
        "The token has reached its active session limit",
      );
    }
    if (result.kind === "rate_limited") {
      return fail(
        context,
        429,
        "SESSION_CREATE_RATE_LIMITED",
        "Too many sessions were created for this token",
        result.retryAfterSeconds,
      );
    }
    if (result.kind !== "authenticated") {
      return fail(
        context,
        result.kind === "integrity_error" ? 500 : 503,
        result.kind === "integrity_error"
          ? "SESSION_INTEGRITY_ERROR"
          : "AUTHENTICATION_UNAVAILABLE",
        "Session authentication is unavailable",
      );
    }

    const maxAgeSeconds = Math.max(1, Math.floor((result.expiresAt - result.createdAt) / 1_000));
    context.header(
      "Set-Cookie",
      serializeSessionCookie({
        environment: runtime.config.environment as SessionEnvironment,
        value: result.sessionValue,
        maxAgeSeconds,
      }),
    );
    context.header("Cache-Control", "no-store");
    context.header("X-Request-ID", requestId());
    return context.json({
      identity: result.identity,
      csrfToken: result.csrfToken,
      expiresAt: result.expiresAt,
    });
  });

  router.get("/session", apiAuth, publicSession);

  router.delete("/session", apiAuth, async (context) => {
    let runtime: SessionRuntime;
    try {
      runtime = createSessionRuntime(context.env, options);
    } catch {
      return fail(
        context,
        503,
        "CONFIGURATION_UNAVAILABLE",
        "Service configuration is unavailable",
      );
    }
    const authentication = getApiAuthentication(context);
    if (authentication.mechanism !== "session") {
      return fail(
        context,
        403,
        "SESSION_REQUIRED",
        "Logout requires an authenticated browser session",
      );
    }
    let logout: Awaited<ReturnType<SessionService["logout"]>>;
    try {
      logout = await runtime.service.logout(authentication.sessionHash);
    } catch {
      return fail(context, 500, "INTERNAL_ERROR", "Internal server error");
    }
    if (logout === "unavailable") {
      return fail(context, 503, "AUTHENTICATION_UNAVAILABLE", "Session storage is unavailable");
    }

    context.header(
      "Set-Cookie",
      serializeSessionCookie({
        environment: runtime.config.environment as SessionEnvironment,
        value: "",
        maxAgeSeconds: 0,
      }),
    );
    context.header("Cache-Control", "no-store");
    context.header("X-Request-ID", requestId());
    return context.body(null, 204);
  });

  return router;
}
