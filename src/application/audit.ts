import { parseDecodedLogicalPath } from "../domain/path";
import type { CanonicalPath } from "../domain/types";

export const AUDIT_DEFAULT_PAGE_LIMIT = 50;
export const AUDIT_MAX_PAGE_LIMIT = 100;

export const AUDIT_SERVICE_ERROR_CODES = [
  "INVALID_LIMIT",
  "INVALID_CURSOR",
  "STORAGE_INTEGRITY_ERROR",
] as const;
export type AuditServiceErrorCode = (typeof AUDIT_SERVICE_ERROR_CODES)[number];

export class AuditServiceError extends Error {
  readonly code: AuditServiceErrorCode;

  constructor(code: AuditServiceErrorCode, message: string) {
    super(message);
    this.name = "AuditServiceError";
    this.code = code;
  }
}

export class InvalidAuditCursorError extends AuditServiceError {
  constructor() {
    super("INVALID_CURSOR", "Audit cursor is invalid");
  }
}

export interface AuditRecord {
  readonly id: number;
  readonly actorId: string | null;
  readonly repositoryId: string | null;
  readonly path: CanonicalPath | null;
  readonly action: string;
  readonly outcome: string;
  readonly requestId: string;
  readonly createdAt: number;
}

export interface AuditStorePage {
  readonly items: readonly AuditRecord[];
  readonly nextCursor: string | null;
}

export interface AuditStorePort {
  listPage(input: {
    readonly beforeId: number | null;
    readonly limit: number;
  }): Promise<AuditStorePage>;
}

export interface AuditCursorCodec {
  encode(beforeId: number): Promise<string>;
  decode(cursor: string): Promise<number>;
}

export interface AuditServiceDependencies {
  readonly store: AuditStorePort;
  readonly cursorCodec: AuditCursorCodec;
}

export interface ListAuditInput {
  readonly cursor: string | null;
  readonly limit?: number;
}

export interface SanitizedAuditPage {
  readonly items: readonly AuditRecord[];
  readonly nextCursor: string | null;
}

const TOKEN_ID_PATTERN = /^t_[A-Za-z0-9_-]{16}$/u;
const IDENTIFIER_FIELD_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
const OBJECT_KEY_PATTERN = /(?:^|\/)repositories\/[^/\s]+\/objects\/[^/\s]+(?:$|\/)/u;
const OPAQUE_SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const EMBEDDED_CREDENTIAL_PATTERN =
  /(?:t_[A-Za-z0-9_-]{16}[.:][A-Za-z0-9_-]{43}|\b(?:basic|bearer)\b)/iu;
const REDACTED = "redacted";

function checkedLimit(limit: number | undefined): number {
  const resolved = limit ?? AUDIT_DEFAULT_PAGE_LIMIT;
  if (!Number.isSafeInteger(resolved) || resolved < 1 || resolved > AUDIT_MAX_PAGE_LIMIT) {
    throw new AuditServiceError(
      "INVALID_LIMIT",
      `Audit page limit must be between 1 and ${AUDIT_MAX_PAGE_LIMIT}`,
    );
  }
  return resolved;
}

function sanitizedText(value: string): string {
  if (
    !IDENTIFIER_FIELD_PATTERN.test(value) ||
    OBJECT_KEY_PATTERN.test(value) ||
    OPAQUE_SECRET_PATTERN.test(value) ||
    EMBEDDED_CREDENTIAL_PATTERN.test(value)
  ) {
    return REDACTED;
  }
  return value;
}

function sanitizedPath(path: CanonicalPath | null): CanonicalPath | null {
  if (
    path === null ||
    path === "" ||
    OBJECT_KEY_PATTERN.test(path) ||
    EMBEDDED_CREDENTIAL_PATTERN.test(path) ||
    path
      .split("/")
      .some((segment) => TOKEN_ID_PATTERN.test(segment) || OPAQUE_SECRET_PATTERN.test(segment))
  ) {
    return null;
  }
  try {
    return parseDecodedLogicalPath(path);
  } catch {
    return null;
  }
}

export function sanitizeAuditEvent(event: AuditRecord): AuditRecord {
  return {
    id: event.id,
    actorId: event.actorId !== null && TOKEN_ID_PATTERN.test(event.actorId) ? event.actorId : null,
    repositoryId:
      event.repositoryId !== null && /^[A-Za-z0-9-]{16,128}$/u.test(event.repositoryId)
        ? event.repositoryId
        : null,
    path: sanitizedPath(event.path),
    action: sanitizedText(event.action),
    outcome: sanitizedText(event.outcome),
    requestId: sanitizedText(event.requestId),
    createdAt: event.createdAt,
  };
}

function parseNextId(cursor: string | null): number | null {
  if (cursor === null) {
    return null;
  }
  if (!/^[1-9][0-9]*$/u.test(cursor)) {
    throw new AuditServiceError(
      "STORAGE_INTEGRITY_ERROR",
      "Audit storage returned an invalid cursor",
    );
  }
  const id = Number(cursor);
  if (!Number.isSafeInteger(id) || id < 1) {
    throw new AuditServiceError(
      "STORAGE_INTEGRITY_ERROR",
      "Audit storage returned an invalid cursor",
    );
  }
  return id;
}

export class AuditService {
  readonly #store: AuditStorePort;
  readonly #cursorCodec: AuditCursorCodec;

  constructor(dependencies: AuditServiceDependencies) {
    this.#store = dependencies.store;
    this.#cursorCodec = dependencies.cursorCodec;
  }

  async listPage(input: ListAuditInput): Promise<SanitizedAuditPage> {
    const limit = checkedLimit(input.limit);
    const beforeId = input.cursor === null ? null : await this.#cursorCodec.decode(input.cursor);
    if (beforeId !== null && (!Number.isSafeInteger(beforeId) || beforeId < 1)) {
      throw new InvalidAuditCursorError();
    }

    const page = await this.#store.listPage({ beforeId, limit });
    if (page.items.some((event) => !Number.isSafeInteger(event.id) || event.id < 1)) {
      throw new AuditServiceError(
        "STORAGE_INTEGRITY_ERROR",
        "Audit storage returned an invalid event identifier",
      );
    }
    const nextId = parseNextId(page.nextCursor);
    return {
      items: page.items.map(sanitizeAuditEvent),
      nextCursor: nextId === null ? null : await this.#cursorCodec.encode(nextId),
    };
  }
}
