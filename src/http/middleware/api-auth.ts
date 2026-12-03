import type { Context, MiddlewareHandler } from "hono";
import { D1AuthFailureStore } from "../../adapters/d1/auth-rate-limits";
import { D1SessionRepository } from "../../adapters/d1/sessions";
import { emitApplicationDiagnostic } from "../../application/diagnostics";
import {
  type AuthFailureDecision,
  AuthFailureLimiter,
  type AuthFailureStore,
  constantTimeStringEqual,
  readSessionCookie,
  SESSION_MAX_TTL_SECONDS,
  type SessionEnvironment,
  SessionService,
  serializeSessionCookie,
} from "../../application/session";
import type { ApplicationBindings, Principal, RandomBytes } from "../../application/tokens";
import { parseAuthorization } from "../../application/tokens";
import { parseRuntimeConfig, type RuntimeConfig } from "../../env";
import { apiErrorBody, requestId } from "./authenticate";

export interface ApiAuthOptions {
  readonly now?: () => number;
  readonly randomBytes?: RandomBytes;
  readonly rateStore?: (db: D1Database) => AuthFailureStore;
  readonly allowAnonymous?: boolean;
}

export interface SessionRuntime {
  readonly config: RuntimeConfig;
  readonly service: SessionService;
  readonly limiter: AuthFailureLimiter;
}

export interface AuthFailureGuard {
  readonly config: RuntimeConfig;
  readonly limiter: AuthFailureLimiter;
  record(request: Request): Promise<AuthFailureDecision>;
}

export type ApiAuthentication =
  | {
      readonly mechanism: "anonymous";
      readonly identity: null;
      readonly csrfToken: null;
      readonly sessionHash: null;
      readonly expiresAt: null;
    }
  | {
      readonly mechanism: "authorization";
      readonly identity: { readonly tokenId: string; readonly role: "admin" | "service" };
      readonly csrfToken: null;
      readonly sessionHash: null;
      readonly expiresAt: null;
    }
  | {
      readonly mechanism: "session";
      readonly identity: { readonly tokenId: string; readonly role: "admin" | "service" };
      readonly csrfToken: string;
      readonly sessionHash: string;
      readonly expiresAt: number;
    };

export interface ApiAuthVariables {
  apiPrincipal: Principal;
  apiAuthentication: ApiAuthentication;
}

export type RequestOriginError = "origin_required" | "origin_mismatch" | "cross_site";

type ApiContext = Context<{
  Bindings: ApplicationBindings;
  Variables: ApiAuthVariables;
}>;

export function createSessionRuntime(
  bindings: ApplicationBindings,
  options: ApiAuthOptions = {},
): SessionRuntime {
  const failureGuard = createAuthFailureGuard(bindings, options);
  const now = options.now ?? Date.now;
  const repository = new D1SessionRepository(bindings.DB);
  const service = new SessionService(repository, {
    sessionTtlSeconds: Math.min(failureGuard.config.sessionTtlSeconds, SESSION_MAX_TTL_SECONDS),
    maxActiveSessionsPerToken: failureGuard.config.maxActiveSessionsPerToken,
    maxNewSessionsPerTokenWindow: failureGuard.config.maxNewSessionsPerTokenWindow,
    sessionCreateWindowSeconds: failureGuard.config.sessionCreateWindowSeconds,
    now,
    ...(options.randomBytes === undefined ? {} : { randomBytes: options.randomBytes }),
  });
  return {
    config: failureGuard.config,
    service,
    limiter: failureGuard.limiter,
  };
}

export function authFailureSource(
  request: Request,
  config: Pick<RuntimeConfig, "environment">,
): string | null {
  return (
    trustedClientAddress(request) ?? (config.environment === "local" ? "local-loopback" : null)
  );
}

export function createAuthFailureGuard(
  bindings: ApplicationBindings,
  options: ApiAuthOptions = {},
): AuthFailureGuard {
  const config = parseRuntimeConfig(bindings);
  const now = options.now ?? Date.now;
  const store = options.rateStore?.(bindings.DB) ?? new D1AuthFailureStore(bindings.DB);
  const limiter = new AuthFailureLimiter(store, { now });
  return {
    config,
    limiter,
    record(request: Request): Promise<AuthFailureDecision> {
      const source = authFailureSource(request, config);
      return source === null
        ? Promise.resolve({ kind: "unavailable" })
        : limiter.recordFailure(source);
    },
  };
}

function isUnsafeMethod(method: string): boolean {
  return !new Set(["GET", "HEAD", "OPTIONS"]).has(method.toUpperCase());
}

export function validateRequestOrigin(
  method: string,
  mechanism: "authorization" | "session",
  headers: Headers,
  appOrigin: string,
): RequestOriginError | null {
  if (!isUnsafeMethod(method)) {
    return null;
  }
  if (headers.get("Sec-Fetch-Site")?.toLowerCase() === "cross-site") {
    return "cross_site";
  }

  const requestOrigin = headers.get("Origin");
  if (mechanism === "session") {
    if (requestOrigin === null) {
      return "origin_required";
    }
    return requestOrigin === appOrigin ? null : "origin_mismatch";
  }
  return requestOrigin === null || requestOrigin === appOrigin ? null : "origin_mismatch";
}

function validIpv4(value: string): boolean {
  const parts = value.split(".");
  return (
    parts.length === 4 &&
    parts.every((part) => /^(0|[1-9][0-9]{0,2})$/u.test(part) && Number(part) <= 255)
  );
}

function canonicalIpv6(value: string): string | null {
  if (
    value.length < 3 ||
    value.length > 45 ||
    !value.includes(":") ||
    !/^[0-9A-Fa-f:.]+$/u.test(value)
  ) {
    return null;
  }
  try {
    const hostname = new URL(`http://[${value}]/`).hostname;
    return hostname.startsWith("[") && hostname.endsWith("]")
      ? hostname.slice(1, -1).toLowerCase()
      : null;
  } catch {
    return null;
  }
}

export function trustedClientAddress(request: Request): string | null {
  const value = request.headers.get("CF-Connecting-IP");
  if (value === null || value !== value.trim() || value.length === 0 || value.includes(",")) {
    return null;
  }
  return validIpv4(value) ? value : canonicalIpv6(value);
}

function errorResponse(
  context: ApiContext,
  status: 400 | 401 | 403 | 429 | 500 | 503,
  code: string,
  message: string,
  retryAfterSeconds?: number,
): Response {
  const id = requestId();
  context.header("Cache-Control", "no-store");
  context.header("X-Request-ID", id);
  if (status === 500 || status === 503) {
    emitApplicationDiagnostic({
      event:
        status === 500
          ? "http.unknown.failure"
          : code === "CONFIGURATION_UNAVAILABLE"
            ? "http.configuration.failure"
            : "authentication.storage.failure",
      errorCode: code,
      requestId: id,
      repositoryId: null,
      repositorySlug: null,
      canonicalPath: null,
      operationId: null,
    });
  }
  if (retryAfterSeconds !== undefined) {
    context.header("Retry-After", String(retryAfterSeconds));
  }
  return context.json(apiErrorBody(code, message, id), status);
}

function expireSessionCookie(context: ApiContext, environment: SessionEnvironment): void {
  context.header(
    "Set-Cookie",
    serializeSessionCookie({
      environment,
      value: "",
      maxAgeSeconds: 0,
    }),
  );
}

async function rateLimitFailure(context: ApiContext, runtime: SessionRuntime): Promise<Response> {
  const source = authFailureSource(context.req.raw, runtime.config);
  if (source === null) {
    return errorResponse(
      context,
      503,
      "AUTHENTICATION_UNAVAILABLE",
      "Authentication rate limiting is unavailable",
    );
  }
  let decision: AuthFailureDecision;
  try {
    decision = await runtime.limiter.recordFailure(source);
  } catch {
    return errorResponse(
      context,
      503,
      "AUTHENTICATION_UNAVAILABLE",
      "Authentication rate limiting is unavailable",
    );
  }
  if (decision.kind === "limited") {
    return errorResponse(
      context,
      429,
      "AUTHENTICATION_RATE_LIMITED",
      "Too many authentication failures",
      decision.retryAfterSeconds,
    );
  }
  if (decision.kind === "unavailable") {
    return errorResponse(
      context,
      503,
      "AUTHENTICATION_UNAVAILABLE",
      "Authentication rate limiting is unavailable",
    );
  }
  return errorResponse(
    context,
    401,
    "INVALID_AUTHENTICATION",
    "Authentication credentials are invalid",
  );
}

export async function authenticationFailureResponse(
  context: ApiContext,
  runtime: SessionRuntime,
): Promise<Response> {
  return rateLimitFailure(context, runtime);
}

function originFailure(context: ApiContext, failure: RequestOriginError): Response {
  const message =
    failure === "cross_site"
      ? "Cross-site writes are not allowed"
      : "The request Origin is not allowed";
  return errorResponse(context, 403, "FORBIDDEN", message);
}

export function createApiAuthMiddleware(options: ApiAuthOptions = {}): MiddlewareHandler<{
  Bindings: ApplicationBindings;
  Variables: ApiAuthVariables;
}> {
  return async (context, next) => {
    let runtime: SessionRuntime;
    try {
      runtime = createSessionRuntime(context.env, options);
    } catch {
      return errorResponse(
        context,
        503,
        "CONFIGURATION_UNAVAILABLE",
        "Service configuration is unavailable",
      );
    }

    const parsed = parseAuthorization(context.req.header("Authorization") ?? null);
    if (parsed.kind === "invalid") {
      return authenticationFailureResponse(context, runtime);
    }
    if (parsed.kind === "valid") {
      let authentication: Awaited<ReturnType<SessionService["authenticateToken"]>>;
      try {
        authentication = await runtime.service.authenticateToken(
          parsed.credential.tokenId,
          parsed.credential.secret,
        );
      } catch {
        return errorResponse(
          context,
          503,
          "AUTHENTICATION_UNAVAILABLE",
          "Authentication is unavailable",
        );
      }
      if (authentication.kind === "invalid") {
        return authenticationFailureResponse(context, runtime);
      }
      if (authentication.kind !== "authenticated") {
        return errorResponse(
          context,
          authentication.kind === "integrity_error" ? 500 : 503,
          authentication.kind === "integrity_error"
            ? "AUTHENTICATION_INTEGRITY_ERROR"
            : "AUTHENTICATION_UNAVAILABLE",
          "Authentication is unavailable",
        );
      }

      const originFailureReason = validateRequestOrigin(
        context.req.method,
        "authorization",
        context.req.raw.headers,
        runtime.config.appOrigin,
      );
      if (originFailureReason !== null) {
        return originFailure(context, originFailureReason);
      }

      context.set("apiPrincipal", {
        kind: authentication.identity.role,
        tokenId: authentication.identity.tokenId,
        role: authentication.identity.role,
      });
      context.set("apiAuthentication", {
        mechanism: "authorization",
        identity: authentication.identity,
        csrfToken: null,
        sessionHash: null,
        expiresAt: null,
      });
      context.header("Cache-Control", "no-store");
      await next();
      return;
    }

    const cookie = readSessionCookie(
      context.req.header("Cookie") ?? null,
      runtime.config.environment as SessionEnvironment,
    );
    if (cookie.kind === "invalid") {
      expireSessionCookie(context, runtime.config.environment as SessionEnvironment);
      return authenticationFailureResponse(context, runtime);
    }
    if (cookie.kind === "absent") {
      if (options.allowAnonymous === true && !isUnsafeMethod(context.req.method)) {
        context.set("apiPrincipal", { kind: "anonymous", tokenId: null, role: null });
        context.set("apiAuthentication", {
          mechanism: "anonymous",
          identity: null,
          csrfToken: null,
          sessionHash: null,
          expiresAt: null,
        });
        context.header("Cache-Control", "no-store");
        await next();
        return;
      }
      return errorResponse(
        context,
        401,
        "AUTHENTICATION_REQUIRED",
        "Valid authentication is required",
      );
    }

    const originFailureReason = validateRequestOrigin(
      context.req.method,
      "session",
      context.req.raw.headers,
      runtime.config.appOrigin,
    );
    if (originFailureReason !== null) {
      return originFailure(context, originFailureReason);
    }

    let authentication: Awaited<ReturnType<SessionService["verify"]>>;
    try {
      authentication = await runtime.service.verify(cookie.value);
    } catch {
      return errorResponse(
        context,
        503,
        "AUTHENTICATION_UNAVAILABLE",
        "Session authentication is unavailable",
      );
    }
    if (authentication.kind === "invalid") {
      expireSessionCookie(context, runtime.config.environment as SessionEnvironment);
      return authenticationFailureResponse(context, runtime);
    }
    if (authentication.kind !== "authenticated") {
      return errorResponse(
        context,
        authentication.kind === "integrity_error" ? 500 : 503,
        authentication.kind === "integrity_error"
          ? "SESSION_INTEGRITY_ERROR"
          : "AUTHENTICATION_UNAVAILABLE",
        "Session authentication is unavailable",
      );
    }

    if (isUnsafeMethod(context.req.method)) {
      const suppliedCsrf = context.req.header("X-CSRF-Token") ?? "";
      if (!constantTimeStringEqual(suppliedCsrf, authentication.csrfToken)) {
        return errorResponse(context, 403, "FORBIDDEN", "CSRF validation failed");
      }
    }

    context.set("apiPrincipal", {
      kind: authentication.identity.role,
      tokenId: authentication.identity.tokenId,
      role: authentication.identity.role,
    });
    context.set("apiAuthentication", {
      mechanism: "session",
      identity: authentication.identity,
      csrfToken: authentication.csrfToken,
      sessionHash: authentication.sessionHash,
      expiresAt: authentication.expiresAt,
    });
    context.header("Cache-Control", "no-store");
    await next();
  };
}

export function getApiPrincipal(context: ApiContext): Principal {
  return context.get("apiPrincipal");
}

export function getApiAuthentication(context: ApiContext): ApiAuthentication {
  return context.get("apiAuthentication");
}
