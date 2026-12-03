import { type Context, Hono } from "hono";

import { D1Browse } from "../../adapters/d1/browse";
import { isCatalogError } from "../../adapters/d1/errors";
import {
  BROWSE_MAX_PAGE_LIMIT,
  type BrowseRepositoryPort,
  BrowseService,
  BrowseServiceError,
} from "../../application/browse";
import type {
  ApplicationBindings,
  AuthorizationDecision,
  AuthorizedIdentity,
} from "../../application/tokens";
import { DomainError } from "../../domain/errors";
import { parseDecodedLogicalPath, rootCanonicalPath } from "../../domain/path";
import type { CanonicalPath } from "../../domain/types";
import { emitApiFailureDiagnostic } from "./diagnostics";
import { apiErrorBody, requestId } from "../middleware/authenticate";

type ApiContext = Context<{ Bindings: ApplicationBindings }>;

export type BrowseIdentityResolver = (
  context: ApiContext,
  repositoryId: string,
) => Promise<AuthorizationDecision>;

export interface BrowseApiOptions {
  readonly resolveIdentity: BrowseIdentityResolver;
  readonly service?: (bindings: ApplicationBindings) => BrowseService;
}

class InvalidQueryError extends Error {
  constructor() {
    super("Request query is invalid");
    this.name = "InvalidQueryError";
  }
}

const MAX_CURSOR_LENGTH = 8_192;
const REPOSITORY_ID_PATTERN = /^[A-Za-z0-9-]{16,128}$/u;

function fail(
  context: ApiContext,
  status: 400 | 401 | 403 | 404 | 500 | 503,
  code: string,
  message: string,
  diagnosticContext: {
    readonly repositoryId?: string | null;
    readonly canonicalPath?: CanonicalPath | null;
  } = {},
): Response {
  const id = requestId();
  context.header("Cache-Control", "no-store");
  context.header("X-Request-ID", id);
  if (status === 500 || status === 503) {
    emitApiFailureDiagnostic(
      status === 503 && code === "AUTHORIZATION_UNAVAILABLE"
        ? "authentication.storage.failure"
        : "http.unknown.failure",
      code,
      id,
      diagnosticContext,
    );
  }
  return context.json(apiErrorBody(code, message, id), status);
}

function authorizationFailure(
  context: ApiContext,
  decision: Exclude<AuthorizationDecision, { readonly kind: "authorized" }>,
  repositoryId: string,
): Response {
  switch (decision.kind) {
    case "unauthenticated":
      return fail(context, 401, "AUTHENTICATION_REQUIRED", "Valid credentials are required");
    case "forbidden":
      return fail(context, 403, "FORBIDDEN", "The token cannot read this repository");
    case "not_found":
      return fail(context, 404, "NOT_FOUND", "Repository is unavailable");
    case "integrity_error":
      return fail(
        context,
        500,
        "AUTHORIZATION_INTEGRITY_ERROR",
        "Authorization configuration is invalid",
        { repositoryId },
      );
    case "unavailable":
      return fail(context, 503, "AUTHORIZATION_UNAVAILABLE", "Authorization is unavailable", {
        repositoryId,
      });
  }
}

async function resolveAuthorizedIdentity(
  context: ApiContext,
  repositoryId: string,
  resolver: BrowseIdentityResolver,
): Promise<AuthorizedIdentity | Response> {
  let decision: AuthorizationDecision;
  try {
    decision = await resolver(context, repositoryId);
  } catch {
    return fail(context, 503, "AUTHORIZATION_UNAVAILABLE", "Authorization is unavailable", {
      repositoryId,
    });
  }
  if (decision.kind !== "authorized") {
    return authorizationFailure(context, decision, repositoryId);
  }
  if (decision.identity.repository.id !== repositoryId) {
    return fail(
      context,
      500,
      "AUTHORIZATION_INTEGRITY_ERROR",
      "Authorization target does not match the repository",
      { repositoryId },
    );
  }
  if (decision.identity.repository.status !== "active") {
    return fail(context, 404, "NOT_FOUND", "Repository is unavailable");
  }
  return decision.identity;
}

function parseParameters(requestUrl: string, allowed: readonly string[]): URLSearchParams {
  const parameters = new URL(requestUrl).searchParams;
  const allowedNames = new Set(allowed);
  const seen = new Set<string>();
  for (const key of parameters.keys()) {
    if (!allowedNames.has(key) || seen.has(key)) {
      throw new InvalidQueryError();
    }
    seen.add(key);
  }
  return parameters;
}

function parseLimit(parameters: URLSearchParams): number | undefined {
  const value = parameters.get("limit");
  if (value === null) {
    return undefined;
  }
  if (!/^(?:[1-9]|[1-9][0-9]|100)$/u.test(value)) {
    throw new InvalidQueryError();
  }
  const limit = Number(value);
  if (limit < 1 || limit > BROWSE_MAX_PAGE_LIMIT) {
    throw new InvalidQueryError();
  }
  return limit;
}

function parseCursor(parameters: URLSearchParams): string | null {
  const value = parameters.get("cursor");
  if (value === null) {
    return null;
  }
  if (value.length < 1 || value.length > MAX_CURSOR_LENGTH) {
    throw new InvalidQueryError();
  }
  return value;
}

function parsePrefix(parameters: URLSearchParams): CanonicalPath {
  const raw = parameters.get("prefix") ?? "";
  const normalized = raw === "" ? raw : raw.endsWith("/") ? raw.slice(0, -1) : raw;
  try {
    return normalized === ""
      ? rootCanonicalPath()
      : parseDecodedLogicalPath(normalized, { allowRoot: true });
  } catch {
    throw new InvalidQueryError();
  }
}

function parseFilePath(parameters: URLSearchParams): CanonicalPath {
  const raw = parameters.get("path");
  if (raw === null || raw === "") {
    throw new InvalidQueryError();
  }
  try {
    return parseDecodedLogicalPath(raw);
  } catch {
    throw new InvalidQueryError();
  }
}

function mapBrowseFailure(
  context: ApiContext,
  error: unknown,
  diagnosticContext: {
    readonly repositoryId?: string | null;
    readonly canonicalPath?: CanonicalPath | null;
  },
): Response {
  if (error instanceof InvalidQueryError || error instanceof DomainError) {
    return fail(context, 400, "INVALID_REQUEST", "Browse request is invalid");
  }
  if (error instanceof BrowseServiceError) {
    return fail(context, 400, "INVALID_REQUEST", error.message);
  }
  if (isCatalogError(error)) {
    if (error.code === "INVALID_CURSOR") {
      return fail(context, 400, "INVALID_CURSOR", "Browse cursor is invalid");
    }
    if (error.code === "INVALID_ARGUMENT") {
      return fail(context, 400, "INVALID_REQUEST", "Browse request is invalid");
    }
    return fail(
      context,
      503,
      "BROWSE_UNAVAILABLE",
      "Browse storage is unavailable",
      diagnosticContext,
    );
  }
  return fail(
    context,
    503,
    "BROWSE_UNAVAILABLE",
    "Browse storage is unavailable",
    diagnosticContext,
  );
}

function defaultService(bindings: ApplicationBindings): BrowseService {
  const repository: BrowseRepositoryPort = new D1Browse(bindings.DB);
  return new BrowseService({ repository });
}

export function createBrowseApi(
  options: BrowseApiOptions,
): Hono<{ Bindings: ApplicationBindings }> {
  const app = new Hono<{ Bindings: ApplicationBindings }>();
  const serviceFactory = options.service ?? defaultService;

  app.get("/repositories/:id/entries", async (context) => {
    const repositoryId = context.req.param("id");
    if (!REPOSITORY_ID_PATTERN.test(repositoryId)) {
      return fail(context, 400, "INVALID_REQUEST", "Repository identifier is invalid");
    }
    const identity = await resolveAuthorizedIdentity(
      context,
      repositoryId,
      options.resolveIdentity,
    );
    if (identity instanceof Response) {
      return identity;
    }

    try {
      const parameters = parseParameters(context.req.url, ["prefix", "cursor", "limit"]);
      const prefix = parsePrefix(parameters);
      const limit = parseLimit(parameters);
      const principal = identity.principal;
      const page = await serviceFactory(context.env).listEntries({
        actorTokenId: principal.tokenId,
        actorRole: principal.role,
        repositoryId: identity.repository.id,
        prefix,
        cursor: parseCursor(parameters),
        ...(limit === undefined ? {} : { limit }),
      });
      context.header("Cache-Control", "no-store");
      return context.json(page);
    } catch (error) {
      return mapBrowseFailure(context, error, { repositoryId });
    }
  });

  app.get("/repositories/:id/files", async (context) => {
    const repositoryId = context.req.param("id");
    if (!REPOSITORY_ID_PATTERN.test(repositoryId)) {
      return fail(context, 400, "INVALID_REQUEST", "Repository identifier is invalid");
    }
    const identity = await resolveAuthorizedIdentity(
      context,
      repositoryId,
      options.resolveIdentity,
    );
    if (identity instanceof Response) {
      return identity;
    }

    let path: CanonicalPath | null = null;
    try {
      const parameters = parseParameters(context.req.url, ["path"]);
      path = parseFilePath(parameters);
      const principal = identity.principal;
      const file = await serviceFactory(context.env).getFileInfo({
        actorTokenId: principal.tokenId,
        actorRole: principal.role,
        repositoryId: identity.repository.id,
        path,
      });
      if (file === null) {
        return fail(context, 404, "NOT_FOUND", "File is unavailable");
      }
      context.header("Cache-Control", "no-store");
      return context.json(file);
    } catch (error) {
      return mapBrowseFailure(context, error, { repositoryId, canonicalPath: path });
    }
  });

  return app;
}
