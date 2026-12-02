import { type Context, Hono } from "hono";

import { D1Delete } from "../adapters/d1/delete";
import { D1TokenRepository } from "../adapters/d1/tokens";
import { DeleteService, DeleteServiceError, isDeleteServiceError } from "../application/delete";
import type { AuthFailureDecision } from "../application/session";
import {
  type ApplicationBindings,
  AuthorizationService,
  parseAuthorization,
} from "../application/tokens";
import { DomainError } from "../domain/errors";
import { classifyMavenPath, type MavenPathClassification } from "../domain/maven-path";
import { parseEncodedLogicalPath, rootCanonicalPath } from "../domain/path";
import type { CanonicalPath } from "../domain/types";
import {
  type AuthFailureGuard,
  createAuthFailureGuard,
  validateRequestOrigin,
} from "./middleware/api-auth";
import { requestId } from "./middleware/authenticate";

const REPOSITORY_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/u;

type MavenEnv = { Bindings: ApplicationBindings };
type MavenContext = Context<MavenEnv>;
type MavenIdentity = Extract<
  Awaited<ReturnType<AuthorizationService["authorize"]>>,
  { readonly kind: "authorized" }
>["identity"];

interface MavenDeleteTarget {
  readonly repositorySlug: string;
  readonly path: CanonicalPath;
  readonly classification: MavenPathClassification;
  readonly authorizationPath: CanonicalPath;
  readonly directoryRequest: boolean;
}

export interface MavenDeleteRouterOptions {
  readonly authorization?: (bindings: ApplicationBindings) => AuthorizationService;
  readonly authFailure?: (bindings: ApplicationBindings) => AuthFailureGuard;
  readonly service?: (bindings: ApplicationBindings) => DeleteService;
}

function parseTarget(url: string): MavenDeleteTarget {
  const pathname = new URL(url).pathname;
  const prefix = "/maven/";
  if (!pathname.startsWith(prefix)) {
    throw new DomainError("INVALID_PATH");
  }
  const remainder = pathname.slice(prefix.length);
  const separator = remainder.indexOf("/");
  if (remainder === "" || separator === 0) {
    throw new DomainError("INVALID_PATH");
  }
  const repositorySlug = separator < 0 ? remainder : remainder.slice(0, separator);
  if (!REPOSITORY_SLUG_PATTERN.test(repositorySlug)) {
    throw new DomainError("INVALID_PATH");
  }
  const encodedLogicalPath = separator < 0 ? "" : remainder.slice(separator + 1);
  if (encodedLogicalPath === "" || encodedLogicalPath.endsWith("/")) {
    const path =
      encodedLogicalPath === ""
        ? rootCanonicalPath()
        : parseEncodedLogicalPath(encodedLogicalPath.slice(0, -1));
    return {
      repositorySlug,
      path,
      classification: classifyMavenPath(path),
      authorizationPath: path,
      directoryRequest: true,
    };
  }
  const path = parseEncodedLogicalPath(encodedLogicalPath);
  const classification = classifyMavenPath(path);
  return {
    repositorySlug,
    path,
    classification,
    authorizationPath: classification.kind === "checksum" ? classification.parentPath : path,
    directoryRequest: false,
  };
}

function mavenError(
  status: 400 | 401 | 403 | 404 | 405 | 412 | 428 | 429 | 500 | 503,
  code: string,
  message: string,
  id: string,
  allow?: string,
  retryAfterSeconds?: number,
): Response {
  const headers = new Headers({
    "Cache-Control": "no-store",
    "Content-Type": "text/plain; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "X-Request-ID": id,
  });
  if (status === 401) {
    headers.set("WWW-Authenticate", 'Basic realm="maven-serverless", charset="UTF-8"');
  }
  if (allow !== undefined) {
    headers.set("Allow", allow);
  }
  if (status === 429) {
    headers.set("Retry-After", String(retryAfterSeconds ?? 1));
  }
  return new Response(`${code}: ${message} request=${id}\n`, { status, headers });
}

async function recordAuthenticationFailure(
  context: MavenContext,
  failureGuard: AuthFailureGuard,
  id: string,
  code: string,
  message: string,
): Promise<Response> {
  let decision: AuthFailureDecision;
  try {
    decision = await failureGuard.record(context.req.raw);
  } catch {
    return mavenError(
      503,
      "AUTHENTICATION_UNAVAILABLE",
      "Authentication rate limiting is unavailable",
      id,
    );
  }
  switch (decision.kind) {
    case "allowed":
      return mavenError(401, code, message, id);
    case "limited":
      return mavenError(
        429,
        "AUTHENTICATION_RATE_LIMITED",
        "Too many authentication failures",
        id,
        undefined,
        decision.retryAfterSeconds,
      );
    case "unavailable":
      return mavenError(
        503,
        "AUTHENTICATION_UNAVAILABLE",
        "Authentication rate limiting is unavailable",
        id,
      );
  }
}

async function authenticateDelete(
  context: MavenContext,
  service: AuthorizationService,
  failureGuard: AuthFailureGuard,
  target: MavenDeleteTarget,
  id: string,
): Promise<MavenIdentity | Response> {
  const originFailure = validateRequestOrigin(
    context.req.method,
    "authorization",
    context.req.raw.headers,
    failureGuard.config.appOrigin,
  );
  if (originFailure !== null) {
    return mavenError(403, "FORBIDDEN", "The request Origin is not allowed", id);
  }

  const parsed = parseAuthorization(context.req.header("Authorization") ?? null);
  if (parsed.kind === "invalid") {
    return recordAuthenticationFailure(
      context,
      failureGuard,
      id,
      "INVALID_AUTHENTICATION",
      "Invalid Authorization header",
    );
  }
  const decision = await service.authorize(parsed.kind === "valid" ? parsed.credential : null, {
    repositorySlug: target.repositorySlug,
    path: target.authorizationPath,
    capability: "delete",
  });
  switch (decision.kind) {
    case "authorized":
      return decision.identity;
    case "unauthenticated":
      return recordAuthenticationFailure(
        context,
        failureGuard,
        id,
        "AUTHENTICATION_REQUIRED",
        "Valid credentials are required",
      );
    case "forbidden":
      return mavenError(403, "FORBIDDEN", "The token does not grant deletion", id);
    case "not_found":
      return mavenError(404, "NOT_FOUND", "Repository is unavailable", id);
    case "integrity_error":
      return mavenError(500, "AUTHORIZATION_INTEGRITY_ERROR", "Authorization is invalid", id);
    case "unavailable":
      return mavenError(
        503,
        "AUTHORIZATION_UNAVAILABLE",
        "Authorization storage is unavailable",
        id,
      );
  }
}

function mapDeleteError(error: unknown, id: string): Response {
  if (error instanceof DomainError) {
    return mavenError(400, "INVALID_PATH", "Maven path is invalid", id);
  }
  if (!isDeleteServiceError(error)) {
    return mavenError(500, "INTERNAL_ERROR", "Internal server error", id);
  }
  switch (error.code) {
    case "INVALID_INPUT":
      return mavenError(400, error.code, error.message, id);
    case "AUTHENTICATION_REQUIRED":
    case "TOKEN_INVALID":
      return mavenError(401, error.code, error.message, id);
    case "FORBIDDEN":
      return mavenError(403, error.code, error.message, id);
    case "NOT_FOUND":
      return mavenError(404, error.code, error.message, id);
    case "PRECONDITION_FAILED":
    case "REPOSITORY_REVISION_MISMATCH":
      return mavenError(412, error.code, error.message, id);
    case "PRECONDITION_REQUIRED":
      return mavenError(428, error.code, error.message, id);
    case "DATABASE_ERROR":
      return mavenError(503, error.code, error.message, id);
  }
}

function defaultService(
  bindings: ApplicationBindings,
  options: MavenDeleteRouterOptions,
): DeleteService {
  if (options.service !== undefined) {
    return options.service(bindings);
  }
  return new DeleteService({ catalog: new D1Delete(bindings.DB) });
}

export function createMavenDeleteRouter(options: MavenDeleteRouterOptions = {}): Hono<MavenEnv> {
  const router = new Hono<MavenEnv>();

  const handler = async (context: MavenContext): Promise<Response> => {
    const id = requestId();
    let target: MavenDeleteTarget;
    try {
      target = parseTarget(context.req.raw.url);
    } catch (error) {
      return mapDeleteError(error, id);
    }

    let failureGuard: AuthFailureGuard;
    try {
      failureGuard = options.authFailure?.(context.env) ?? createAuthFailureGuard(context.env);
    } catch {
      return mavenError(
        503,
        "CONFIGURATION_UNAVAILABLE",
        "Service configuration is unavailable",
        id,
      );
    }
    const authorization =
      options.authorization?.(context.env) ??
      new AuthorizationService(new D1TokenRepository(context.env.DB));

    try {
      const identity = await authenticateDelete(context, authorization, failureGuard, target, id);
      if (identity instanceof Response) {
        return identity;
      }
      if (target.directoryRequest) {
        return mavenError(404, "NOT_FOUND", "Maven directories use /browse", id);
      }
      if (target.classification.kind === "checksum") {
        return mavenError(
          405,
          "METHOD_NOT_ALLOWED",
          "Virtual checksums cannot be deleted independently",
          id,
          "GET, HEAD, PUT",
        );
      }
      if (target.classification.kind === "invalid") {
        return mavenError(400, "INVALID_PATH", "Maven path is invalid", id);
      }
      if (identity.principal.kind === "anonymous") {
        throw new DeleteServiceError("AUTHENTICATION_REQUIRED");
      }

      const ifMatch = context.req.header("If-Match") ?? null;
      const result = await defaultService(context.env, options).delete({
        actorTokenId: identity.principal.tokenId,
        actorRole: identity.principal.role,
        repositoryId: identity.repository.id,
        path: target.path,
        ifMatch,
        requiredCapabilities: ["delete"],
        requirePrecondition: false,
        requestId: id,
      });
      if (result.kind === "missing") {
        if (ifMatch === null) {
          return new Response(null, {
            status: 204,
            headers: {
              "Cache-Control": "no-store",
              "X-Request-ID": id,
            },
          });
        }
        return mavenError(412, "PRECONDITION_FAILED", "If-Match does not match a current file", id);
      }
      return new Response(null, {
        status: 204,
        headers: {
          "Cache-Control": "no-store",
          "X-Request-ID": id,
        },
      });
    } catch (error) {
      return mapDeleteError(error, id);
    }
  };

  router.delete("/:repository", handler);
  router.delete("/:repository/*", handler);
  return router;
}
