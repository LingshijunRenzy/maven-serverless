import { type Context, Hono } from "hono";
import { z } from "zod";

import { type SessionEnvironment, serializeSessionCookie } from "../../application/session";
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

type BoundedBody =
  | { readonly kind: "ok"; readonly bytes: Uint8Array }
  | { readonly kind: "too_large" }
  | { readonly kind: "invalid" };

async function readBoundedBody(request: Request, maximum: number): Promise<BoundedBody> {
  const declaration = request.headers.get("Content-Length");
  if (declaration !== null) {
    if (!/^(0|[1-9][0-9]*)$/u.test(declaration) || !Number.isSafeInteger(Number(declaration))) {
      return { kind: "invalid" };
    }
    if (Number(declaration) > maximum) {
      return { kind: "too_large" };
    }
  }
  if (request.body === null) {
    return { kind: "invalid" };
  }

  const chunks: Uint8Array[] = [];
  const reader = request.body.getReader();
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > maximum) {
        await reader.cancel();
        return { kind: "too_large" };
      }
      chunks.push(value);
    }
  } catch {
    return { kind: "invalid" };
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { kind: "ok", bytes };
}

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
  status: 400 | 401 | 403 | 413 | 429 | 500 | 503,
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

    const bounded = await readBoundedBody(context.req.raw, MAX_LOGIN_BODY_BYTES);
    if (bounded.kind === "too_large") {
      return fail(context, 413, "BODY_TOO_LARGE", "Login request body is too large");
    }
    if (bounded.kind === "invalid") {
      return fail(context, 400, "INVALID_BODY", "Login request body is invalid");
    }
    let input: unknown;
    try {
      input = JSON.parse(textDecoder.decode(bounded.bytes));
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

    const result = await runtime.service.login(parsed.data.tokenId, parsed.data.secret);
    if (result.kind === "invalid") {
      return authenticationFailureResponse(context, runtime);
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
    if ((await runtime.service.logout(authentication.sessionHash)) === "unavailable") {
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
