export const CATALOG_ERROR_CODES = [
  "INVALID_ARGUMENT",
  "INVALID_CURSOR",
  "INVALID_STATE",
  "OPERATION_NOT_FOUND",
  "OPERATION_EXPIRED",
  "OBJECT_KEY_MISMATCH",
  "TOKEN_INVALID",
  "GRANT_MISSING",
  "REPOSITORY_UNAVAILABLE",
  "REPOSITORY_REVISION_MISMATCH",
  "PRECONDITION_FAILED",
  "WRITE_CONFLICT",
  "PATH_KIND_CONFLICT",
  "VERSION_POLICY_VIOLATION",
  "CHECKSUM_IS_VIRTUAL",
  "GC_BACKLOG_LIMIT_EXCEEDED",
  "DATABASE_ERROR",
] as const;

export type CatalogErrorCode = (typeof CATALOG_ERROR_CODES)[number];

const SAFE_MESSAGES = {
  INVALID_ARGUMENT: "Invalid catalog input",
  INVALID_CURSOR: "Invalid directory cursor",
  INVALID_STATE: "Upload operation is not in the required state",
  OPERATION_NOT_FOUND: "Upload operation was not found",
  OPERATION_EXPIRED: "Upload operation expired",
  OBJECT_KEY_MISMATCH: "Stored object does not match the upload reservation",
  TOKEN_INVALID: "Actor token is invalid or expired",
  GRANT_MISSING: "Actor token does not grant the requested operation",
  REPOSITORY_UNAVAILABLE: "Repository is unavailable",
  REPOSITORY_REVISION_MISMATCH: "Repository revision changed",
  PRECONDITION_FAILED: "Write precondition failed",
  WRITE_CONFLICT: "The current file policy rejects this publication",
  PATH_KIND_CONFLICT: "A file or directory already occupies the requested path",
  VERSION_POLICY_VIOLATION: "Maven version policy rejects this path",
  CHECKSUM_IS_VIRTUAL: "Checksums are virtual resources and cannot be published",
  GC_BACKLOG_LIMIT_EXCEEDED: "Upload admission is temporarily closed by the GC backlog limit",
  DATABASE_ERROR: "Catalog database operation failed",
} as const satisfies Record<CatalogErrorCode, string>;

export class CatalogError extends Error {
  readonly code: CatalogErrorCode;

  constructor(code: CatalogErrorCode) {
    super(SAFE_MESSAGES[code]);
    this.name = "CatalogError";
    this.code = code;
  }
}

export function isCatalogError(value: unknown): value is CatalogError {
  return value instanceof CatalogError;
}

export function invalidArgument(): never {
  throw new CatalogError("INVALID_ARGUMENT");
}
