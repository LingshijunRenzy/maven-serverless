import type { Context, MiddlewareHandler } from "hono";

import {
  type ApplicationBindings,
  type AuthorizationRequest,
  type AuthorizationService,
  type AuthorizedIdentity,
  type Principal,
  parseAuthorization,
  type RepositoryAccessRecord,
} from "../../application/tokens";

export interface AuthVariables {
  principal: Principal;
  repository: RepositoryAccessRecord;
}

export type AuthorizationTargetResolver = (
  context: Context<{
    Bindings: ApplicationBindings;
    Variables: AuthVariables;
  }>,
) => AuthorizationRequest | Promise<AuthorizationRequest>;

type AuthContext = Context<{
  Bindings: ApplicationBindings;
  Variables: AuthVariables;
}>;

interface ErrorMessage {
  readonly code: string;
  readonly message: string;
}

export function requestId(): string {
  return `req_${crypto.randomUUID()}`;
}

export function apiErrorBody(
  code: string,
  message: string,
  id = requestId(),
): { error: ErrorMessage & { requestId: string } } {
  return { error: { code, message, requestId: id } };
}

function isMavenRequest(context: AuthContext): boolean {
  return context.req.path.startsWith("/maven/");
}

function errorResponse(
  context: AuthContext,
  status: 400 | 401 | 403 | 404 | 500 | 503,
  code: string,
  message: string,
): Response {
  context.header("Cache-Control", "no-store");
  const id = requestId();
  context.header("X-Request-ID", id);
  if (status === 401 && isMavenRequest(context)) {
    context.header("WWW-Authenticate", 'Basic realm="maven-serverless", charset="UTF-8"');
  }
  if (isMavenRequest(context)) {
    return context.text(`${code}: ${message}\n`, status);
  }
  return context.json(apiErrorBody(code, message, id), status);
}

export function createAuthenticateMiddleware(
  service: AuthorizationService,
  resolveTarget: AuthorizationTargetResolver,
): MiddlewareHandler<{
  Bindings: ApplicationBindings;
  Variables: AuthVariables;
}> {
  return async (context, next) => {
    const parsed = parseAuthorization(context.req.header("Authorization") ?? null);
    if (parsed.kind === "invalid") {
      return errorResponse(
        context,
        401,
        "INVALID_AUTHENTICATION",
        "Authorization header is invalid",
      );
    }

    let target: AuthorizationRequest;
    try {
      target = await resolveTarget(context);
    } catch {
      return errorResponse(
        context,
        400,
        "INVALID_REQUEST_TARGET",
        "Authorization target is invalid",
      );
    }

    const decision = await service.authorize(
      parsed.kind === "valid" ? parsed.credential : null,
      target,
    );
    switch (decision.kind) {
      case "authorized":
        context.header("Cache-Control", "no-store");
        context.set("principal", decision.identity.principal);
        context.set("repository", decision.identity.repository);
        await next();
        return;
      case "unauthenticated":
        return errorResponse(
          context,
          401,
          "AUTHENTICATION_REQUIRED",
          "Valid credentials are required",
        );
      case "forbidden":
        return errorResponse(
          context,
          403,
          "FORBIDDEN",
          "The token does not grant the requested operation",
        );
      case "not_found":
        return errorResponse(context, 404, "NOT_FOUND", "Repository is unavailable");
      case "integrity_error":
        return errorResponse(
          context,
          500,
          "AUTHORIZATION_INTEGRITY_ERROR",
          "Authorization configuration is invalid",
        );
      case "unavailable":
        return errorResponse(
          context,
          503,
          "AUTHORIZATION_UNAVAILABLE",
          "Authorization storage is unavailable",
        );
    }
  };
}

export function getAuthenticatedIdentity(context: AuthContext): AuthorizedIdentity {
  return {
    principal: context.get("principal"),
    repository: context.get("repository"),
  };
}
