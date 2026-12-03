import { type Context, Hono } from "hono";

import { getIsolateAdmission } from "../../application/admission";
import {
  isRepositoryServiceError,
  REPOSITORY_DEFAULT_PAGE_LIMIT,
  REPOSITORY_MAX_PAGE_LIMIT,
  type RepositoryErrorCode,
  type RepositoryManagementService,
  type RepositoryRecord,
  RepositoryServiceError,
  repositoryEtag,
} from "../../application/repositories";
import type { ApplicationBindings, Principal } from "../../application/tokens";
import { parseRuntimeConfig } from "../../env";
import { BoundedBodyError, boundedBodySource, readBoundedBody } from "../bounded-body";
import { emitApiFailureDiagnostic } from "./diagnostics";
import { apiErrorBody, requestId } from "../middleware/authenticate";

const MAX_REPOSITORY_BODY_BYTES = 16_384;
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

type ApplicationEnv = { Bindings: ApplicationBindings };
type RepositoryContext = Context<ApplicationEnv>;

export type RepositoryPrincipalResolver = (
  context: RepositoryContext,
) => Principal | Promise<Principal>;

export interface RepositoryApiOptions {
  readonly service:
    | RepositoryManagementService
    | ((bindings: ApplicationBindings) => RepositoryManagementService);
  readonly resolvePrincipal: RepositoryPrincipalResolver;
}

export function createRepositoryApi(options: RepositoryApiOptions): Hono<ApplicationEnv> {
  const router = new Hono<ApplicationEnv>();

  router.get("/", async (context) => {
    const id = requestId();
    try {
      const query = parseListQuery(context.req.url);
      const principal = await options.resolvePrincipal(context);
      const page = await repositoryService(context.env, options.service).list(principal, query);
      return success(context, id, {
        items: page.items.map(toRepositoryDocument),
        nextCursor: page.nextCursor,
      });
    } catch (error) {
      return failure(context, id, error);
    }
  });

  router.post("/", async (context) => {
    const id = requestId();
    try {
      const principal = await options.resolvePrincipal(context);
      requireAdminBeforeBody(context, principal);
      const input = await readJsonBody(context);
      const repository = await repositoryService(context.env, options.service).create(
        principal,
        input,
        id,
      );
      context.header("Location", `/api/v1/repositories/${repository.id}`);
      return success(context, id, toRepositoryDocument(repository), 201, repository);
    } catch (error) {
      return failure(context, id, error);
    }
  });

  router.get("/:id", async (context) => {
    const id = requestId();
    try {
      const principal = await options.resolvePrincipal(context);
      const repository = await repositoryService(context.env, options.service).get(
        principal,
        context.req.param("id"),
      );
      return success(context, id, toRepositoryDocument(repository), 200, repository);
    } catch (error) {
      return failure(context, id, error, { repositoryId: context.req.param("id") });
    }
  });

  router.patch("/:id", async (context) => {
    const id = requestId();
    try {
      const principal = await options.resolvePrincipal(context);
      requireAdminBeforeBody(context, principal);
      const input = await readJsonBody(context);
      const repository = await repositoryService(context.env, options.service).patch(
        principal,
        context.req.param("id"),
        input,
        context.req.header("If-Match") ?? null,
        id,
      );
      return success(context, id, toRepositoryDocument(repository), 200, repository);
    } catch (error) {
      return failure(context, id, error, { repositoryId: context.req.param("id") });
    }
  });

  return router;
}

function repositoryService(
  bindings: ApplicationBindings,
  configured: RepositoryApiOptions["service"],
): RepositoryManagementService {
  return typeof configured === "function" ? configured(bindings) : configured;
}

function parseListQuery(url: string): {
  readonly includeInactive: boolean;
  readonly cursor: string | null;
  readonly limit: number;
} {
  const parameters = new URL(url).searchParams;
  const seen = new Set<string>();
  for (const key of parameters.keys()) {
    if (!["cursor", "limit", "includeInactive"].includes(key) || seen.has(key)) {
      throw new RepositoryServiceError("INVALID_INPUT");
    }
    seen.add(key);
  }

  const cursor = parameters.get("cursor");
  if (cursor !== null && (cursor.length === 0 || cursor.length > 4_096)) {
    throw new RepositoryServiceError("INVALID_INPUT");
  }
  const limitValue = parameters.get("limit");
  if (limitValue !== null && !/^[1-9][0-9]{0,2}$/u.test(limitValue)) {
    throw new RepositoryServiceError("INVALID_INPUT");
  }
  const limit = limitValue === null ? REPOSITORY_DEFAULT_PAGE_LIMIT : Number(limitValue);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > REPOSITORY_MAX_PAGE_LIMIT) {
    throw new RepositoryServiceError("INVALID_INPUT");
  }

  const includeInactiveValue = parameters.get("includeInactive");
  if (
    includeInactiveValue !== null &&
    includeInactiveValue !== "true" &&
    includeInactiveValue !== "false"
  ) {
    throw new RepositoryServiceError("INVALID_INPUT");
  }
  return {
    cursor,
    limit,
    includeInactive: includeInactiveValue === "true",
  };
}

function requireAdminBeforeBody(context: RepositoryContext, principal: Principal): void {
  if (principal.kind === "admin" && principal.role === "admin") {
    return;
  }
  if (context.req.raw.body !== null) {
    cancelBestEffort(context.req.raw.body);
  }
  throw new RepositoryServiceError("FORBIDDEN");
}

function cancelBestEffort(source: { readonly cancel: () => Promise<void> }): void {
  try {
    void source.cancel().catch(() => undefined);
  } catch {
    // Cancellation is advisory; the caller's stable error response is authoritative.
  }
}

async function readJsonBody(context: RepositoryContext): Promise<unknown> {
  if (!acceptsJson(context.req.header("Content-Type"))) {
    throw new RepositoryServiceError("INVALID_INPUT");
  }
  const contentEncoding = context.req.header("Content-Encoding");
  if (contentEncoding !== undefined && contentEncoding.toLowerCase() !== "identity") {
    throw new RepositoryServiceError("INVALID_INPUT");
  }
  const declaredLength = context.req.header("Content-Length") ?? null;
  if (declaredLength !== null) {
    if (!/^[0-9]+$/u.test(declaredLength)) {
      throw new RepositoryServiceError("INVALID_INPUT");
    }
    if (Number(declaredLength) > MAX_REPOSITORY_BODY_BYTES) {
      throw new BoundedBodyError("BODY_TOO_LARGE", "Repository request body is too large");
    }
  }
  if (context.req.raw.body === null) {
    throw new RepositoryServiceError("INVALID_INPUT");
  }
  const config = parseRuntimeConfig(context.env);
  let bytes: Uint8Array;
  try {
    bytes = await readBoundedBody(boundedBodySource(context.req.raw), {
      maxBytes: MAX_REPOSITORY_BODY_BYTES,
      deadlineMs: config.requestBodyReadDeadlineMs,
      admission: getIsolateAdmission("bounded-request-body", config.maxRequestBodiesPerIsolate),
    });
  } catch (error) {
    if (error instanceof BoundedBodyError) {
      throw error;
    }
    throw new RepositoryServiceError("INVALID_INPUT");
  }
  return JSON.parse(textDecoder.decode(bytes)) as unknown;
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

function toRepositoryDocument(repository: RepositoryRecord): RepositoryRecord & {
  readonly etag: string;
} {
  return {
    ...repository,
    etag: repositoryEtag(repository),
  };
}

function success(
  context: RepositoryContext,
  requestIdValue: string,
  body: unknown,
  status: 200 | 201 = 200,
  repository?: RepositoryRecord,
): Response {
  context.header("Cache-Control", "no-store");
  context.header("X-Request-ID", requestIdValue);
  if (repository !== undefined) {
    context.header("ETag", repositoryEtag(repository));
  }
  return context.json(body, status);
}

function failure(
  context: RepositoryContext,
  requestIdValue: string,
  error: unknown,
  diagnosticContext: { readonly repositoryId?: string | null } = {},
): Response {
  const repositoryError = isRepositoryServiceError(error) ? error : null;
  const status =
    error instanceof BoundedBodyError
      ? error.code === "BODY_TOO_LARGE"
        ? 413
        : error.code === "BODY_READ_TIMEOUT"
          ? 408
          : error.code === "BODY_ADMISSION_EXCEEDED"
            ? 429
            : 400
      : repositoryError === null
        ? 503
        : statusForRepositoryError(repositoryError.code);
  const code =
    error instanceof BoundedBodyError
      ? error.code === "BODY_INVALID"
        ? "INVALID_INPUT"
        : error.code
      : (repositoryError?.code ?? "REPOSITORY_UNAVAILABLE");
  const message =
    error instanceof BoundedBodyError
      ? error.code === "BODY_INVALID"
        ? "Repository request body is invalid"
        : error.message
      : (repositoryError?.message ?? "Repository service is unavailable");

  if (status === 429) {
    context.header("Retry-After", "1");
  }
  if (status === 503) {
    emitApiFailureDiagnostic("http.unknown.failure", code, requestIdValue, diagnosticContext);
  }
  if (status === 408 || status === 429) {
    emitApiFailureDiagnostic("resource_budget.rejection", code, requestIdValue, diagnosticContext);
  }
  context.header("Cache-Control", "no-store");
  context.header("X-Request-ID", requestIdValue);
  return context.json(apiErrorBody(code, message, requestIdValue), status);
}

function statusForRepositoryError(
  code: RepositoryErrorCode,
): 400 | 403 | 404 | 409 | 412 | 428 | 503 {
  switch (code) {
    case "INVALID_INPUT":
    case "INVALID_CURSOR":
      return 400;
    case "FORBIDDEN":
      return 403;
    case "NOT_FOUND":
      return 404;
    case "SLUG_CONFLICT":
      return 409;
    case "PRECONDITION_FAILED":
      return 412;
    case "PRECONDITION_REQUIRED":
      return 428;
    case "DATABASE_ERROR":
      return 503;
  }
}
