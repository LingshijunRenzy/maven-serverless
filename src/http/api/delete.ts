import { type Context, Hono } from "hono";

import { D1Delete } from "../../adapters/d1/delete";
import { DeleteService, DeleteServiceError, isDeleteServiceError } from "../../application/delete";
import { emitApplicationDiagnostic } from "../../application/diagnostics";
import type { ApplicationBindings, Principal } from "../../application/tokens";
import { DomainError } from "../../domain/errors";
import { parseDecodedLogicalPath } from "../../domain/path";
import type { CanonicalPath } from "../../domain/types";
import type { ApiAuthVariables } from "../middleware/api-auth";
import { apiErrorBody, requestId } from "../middleware/authenticate";

const REPOSITORY_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

type ApiEnv = {
  Bindings: ApplicationBindings;
  Variables: ApiAuthVariables;
};
type ApiContext = Context<ApiEnv>;

export type DeleteApiPrincipalResolver = (context: ApiContext) => Principal | Promise<Principal>;

export interface DeleteApiOptions {
  readonly resolvePrincipal: DeleteApiPrincipalResolver;
  readonly service?: (bindings: ApplicationBindings) => DeleteService;
}

interface DeleteApiDiagnosticContext {
  readonly repositoryId: string | null;
  readonly path: CanonicalPath | null;
}

function emitDeleteApiDiagnostic(
  event: "delete.storage.failure" | "http.unknown.failure",
  errorCode: string,
  id: string,
  diagnosticContext: DeleteApiDiagnosticContext,
): void {
  emitApplicationDiagnostic({
    event,
    errorCode,
    requestId: id,
    repositoryId: diagnosticContext.repositoryId,
    repositorySlug: null,
    canonicalPath: diagnosticContext.path,
    operationId: null,
  });
}

function failure(
  context: ApiContext,
  id: string,
  status: 400 | 401 | 403 | 404 | 409 | 412 | 428 | 500 | 503,
  code: string,
  message: string,
): Response {
  context.header("Cache-Control", "no-store");
  context.header("X-Request-ID", id);
  return context.json(apiErrorBody(code, message, id), status);
}

function parseExactFilePath(url: string): CanonicalPath {
  const parameters = new URL(url).searchParams;
  const seen = new Set<string>();
  for (const key of parameters.keys()) {
    if (key !== "path" || seen.has(key)) {
      throw new DeleteServiceError("INVALID_INPUT");
    }
    seen.add(key);
  }
  const path = parameters.get("path");
  if (path === null || path === "") {
    throw new DeleteServiceError("INVALID_INPUT");
  }
  try {
    return parseDecodedLogicalPath(path);
  } catch {
    throw new DeleteServiceError("INVALID_INPUT");
  }
}

function mapFailure(
  context: ApiContext,
  id: string,
  error: unknown,
  diagnosticContext: DeleteApiDiagnosticContext,
): Response {
  if (!isDeleteServiceError(error)) {
    emitDeleteApiDiagnostic("delete.storage.failure", "DELETE_UNAVAILABLE", id, diagnosticContext);
    return failure(context, id, 503, "DELETE_UNAVAILABLE", "Delete storage is unavailable");
  }
  switch (error.code) {
    case "INVALID_INPUT":
      return failure(context, id, 400, error.code, error.message);
    case "AUTHENTICATION_REQUIRED":
    case "TOKEN_INVALID":
      return failure(context, id, 401, error.code, error.message);
    case "FORBIDDEN":
      return failure(context, id, 403, error.code, error.message);
    case "NOT_FOUND":
      return failure(context, id, 404, error.code, error.message);
    case "PRECONDITION_FAILED":
    case "REPOSITORY_REVISION_MISMATCH":
      return failure(context, id, 412, error.code, error.message);
    case "PRECONDITION_REQUIRED":
      return failure(context, id, 428, error.code, error.message);
    case "DIRECTORY_TOO_LARGE":
      return failure(context, id, 409, error.code, error.message);
    case "DATABASE_ERROR":
      emitDeleteApiDiagnostic("delete.storage.failure", error.code, id, diagnosticContext);
      return failure(context, id, 503, error.code, error.message);
  }
}

function defaultService(bindings: ApplicationBindings): DeleteService {
  return new DeleteService({ catalog: new D1Delete(bindings.DB) });
}

export function createFileDeleteApi(options: DeleteApiOptions): Hono<ApiEnv> {
  const router = new Hono<ApiEnv>();

  router.delete("/repositories/:id/files", async (context) => {
    const id = requestId();
    let repositoryId: string | null = null;
    let path: CanonicalPath | null = null;
    const diagnosticContext = (): DeleteApiDiagnosticContext => ({ repositoryId, path });
    try {
      repositoryId = context.req.param("id");
      if (!REPOSITORY_ID_PATTERN.test(repositoryId)) {
        throw new DeleteServiceError("INVALID_INPUT");
      }
      const principal = await options.resolvePrincipal(context);
      if (principal.kind === "anonymous") {
        throw new DeleteServiceError("AUTHENTICATION_REQUIRED");
      }
      const parsedPath = parseExactFilePath(context.req.url);
      path = parsedPath;
      const result = await (options.service?.(context.env) ?? defaultService(context.env)).delete({
        actorTokenId: principal.tokenId,
        actorRole: principal.role,
        repositoryId,
        path: parsedPath,
        ifMatch: context.req.header("If-Match") ?? null,
        requiredCapabilities: ["read", "delete"],
        requirePrecondition: true,
        requestId: id,
      });
      if (result.kind === "missing") {
        throw new DeleteServiceError("NOT_FOUND");
      }
      return new Response(null, {
        status: 204,
        headers: {
          "Cache-Control": "no-store",
          "X-Request-ID": id,
        },
      });
    } catch (error) {
      if (error instanceof DomainError) {
        return failure(context, id, 400, "INVALID_INPUT", "Delete request is invalid");
      }
      return mapFailure(context, id, error, diagnosticContext());
    }
  });

  router.delete("/repositories/:id/directories", async (context) => {
    const id = requestId();
    let repositoryId: string | null = null;
    let path: CanonicalPath | null = null;
    const diagnosticContext = (): DeleteApiDiagnosticContext => ({ repositoryId, path });
    try {
      repositoryId = context.req.param("id");
      if (!REPOSITORY_ID_PATTERN.test(repositoryId)) {
        throw new DeleteServiceError("INVALID_INPUT");
      }
      const principal = await options.resolvePrincipal(context);
      if (principal.kind === "anonymous") {
        throw new DeleteServiceError("AUTHENTICATION_REQUIRED");
      }
      const parsedPath = parseExactFilePath(context.req.url);
      path = parsedPath;
      const result = await (
        options.service?.(context.env) ?? defaultService(context.env)
      ).deleteDirectory({
        actorTokenId: principal.tokenId,
        actorRole: principal.role,
        repositoryId,
        path: parsedPath,
        ifMatch: context.req.header("If-Match") ?? null,
        requiredCapabilities: ["read", "delete"],
        requirePrecondition: true,
        requestId: id,
      });
      if (result.kind === "missing") {
        throw new DeleteServiceError("NOT_FOUND");
      }
      return new Response(null, {
        status: 204,
        headers: {
          "Cache-Control": "no-store",
          "X-Request-ID": id,
        },
      });
    } catch (error) {
      if (error instanceof DomainError) {
        return failure(context, id, 400, "INVALID_INPUT", "Delete request is invalid");
      }
      return mapFailure(context, id, error, diagnosticContext());
    }
  });

  return router;
}
