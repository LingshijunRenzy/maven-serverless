import { type Context, Hono } from "hono";

import { D1Audit } from "../../adapters/d1/audit";
import { HmacAuditCursorCodec } from "../../adapters/d1/browse";
import { D1CursorSigningKeyStore } from "../../adapters/d1/directories";
import { isCatalogError } from "../../adapters/d1/errors";
import {
  AUDIT_MAX_PAGE_LIMIT,
  AuditService,
  AuditServiceError,
  InvalidAuditCursorError,
} from "../../application/audit";
import type { ApplicationBindings } from "../../application/tokens";
import { emitApiFailureDiagnostic } from "./diagnostics";
import { apiErrorBody, requestId } from "../middleware/authenticate";

type ApiContext = Context<{ Bindings: ApplicationBindings }>;

export type AuditAdminGuard = (context: ApiContext) => Promise<{ readonly tokenId: string } | null>;

export interface AuditApiOptions {
  readonly adminGuard: AuditAdminGuard;
  readonly service?: (bindings: ApplicationBindings) => AuditService;
}

class InvalidQueryError extends Error {
  constructor() {
    super("Audit query is invalid");
    this.name = "InvalidQueryError";
  }
}

const MAX_CURSOR_LENGTH = 8_192;

function fail(
  context: ApiContext,
  status: 400 | 403 | 503,
  code: string,
  message: string,
): Response {
  const id = requestId();
  context.header("Cache-Control", "no-store");
  context.header("X-Request-ID", id);
  if (status === 503) {
    emitApiFailureDiagnostic(
      code === "AUTHORIZATION_UNAVAILABLE"
        ? "authentication.storage.failure"
        : "http.unknown.failure",
      code,
      id,
    );
  }
  return context.json(apiErrorBody(code, message, id), status);
}

function parseParameters(requestUrl: string): URLSearchParams {
  const parameters = new URL(requestUrl).searchParams;
  const seen = new Set<string>();
  for (const key of parameters.keys()) {
    if ((key !== "cursor" && key !== "limit") || seen.has(key)) {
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
  if (limit < 1 || limit > AUDIT_MAX_PAGE_LIMIT) {
    throw new InvalidQueryError();
  }
  return limit;
}

function parseCursor(parameters: URLSearchParams): string | null {
  const cursor = parameters.get("cursor");
  if (cursor === null) {
    return null;
  }
  if (cursor.length < 1 || cursor.length > MAX_CURSOR_LENGTH) {
    throw new InvalidQueryError();
  }
  return cursor;
}

function defaultService(bindings: ApplicationBindings): AuditService {
  return new AuditService({
    store: new D1Audit(bindings.DB),
    cursorCodec: new HmacAuditCursorCodec(new D1CursorSigningKeyStore(bindings.DB)),
  });
}

function mapAuditFailure(context: ApiContext, error: unknown): Response {
  if (
    error instanceof InvalidQueryError ||
    (error instanceof AuditServiceError && error.code === "INVALID_LIMIT")
  ) {
    return fail(context, 400, "INVALID_REQUEST", "Audit request is invalid");
  }
  if (error instanceof InvalidAuditCursorError) {
    return fail(context, 400, "INVALID_CURSOR", "Audit cursor is invalid");
  }
  if (error instanceof AuditServiceError) {
    return fail(context, 503, "AUDIT_UNAVAILABLE", "Audit storage is unavailable");
  }
  if (isCatalogError(error)) {
    if (error.code === "INVALID_CURSOR" || error.code === "INVALID_ARGUMENT") {
      return fail(context, 400, "INVALID_REQUEST", "Audit request is invalid");
    }
    return fail(context, 503, "AUDIT_UNAVAILABLE", "Audit storage is unavailable");
  }
  return fail(context, 503, "AUDIT_UNAVAILABLE", "Audit storage is unavailable");
}

export function createAuditApi(options: AuditApiOptions): Hono<{ Bindings: ApplicationBindings }> {
  const app = new Hono<{ Bindings: ApplicationBindings }>();
  const serviceFactory = options.service ?? defaultService;

  app.get("/audit", async (context) => {
    let admin: { readonly tokenId: string } | null;
    try {
      admin = await options.adminGuard(context);
    } catch {
      return fail(context, 503, "AUTHORIZATION_UNAVAILABLE", "Authorization is unavailable");
    }
    if (admin === null) {
      return fail(context, 403, "FORBIDDEN", "Administrator access is required");
    }

    try {
      const parameters = parseParameters(context.req.url);
      const limit = parseLimit(parameters);
      const page = await serviceFactory(context.env).listPage({
        cursor: parseCursor(parameters),
        ...(limit === undefined ? {} : { limit }),
      });
      context.header("Cache-Control", "no-store");
      return context.json(page);
    } catch (error) {
      return mapAuditFailure(context, error);
    }
  });

  return app;
}
