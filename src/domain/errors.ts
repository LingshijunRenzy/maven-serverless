export const DOMAIN_ERROR_CODES = [
  "INVALID_PATH",
  "INVALID_METADATA",
  "METADATA_TOO_LARGE",
] as const;

export type DomainErrorCode = (typeof DOMAIN_ERROR_CODES)[number];

const SAFE_MESSAGES = {
  INVALID_PATH: "Invalid logical path",
  INVALID_METADATA: "Invalid Maven metadata",
  METADATA_TOO_LARGE: "Maven metadata exceeds the size limit",
} as const satisfies Record<DomainErrorCode, string>;

export class DomainError extends Error {
  readonly code: DomainErrorCode;

  constructor(code: DomainErrorCode) {
    super(SAFE_MESSAGES[code]);
    this.name = "DomainError";
    this.code = code;
  }
}

export function isDomainError(value: unknown): value is DomainError {
  return value instanceof DomainError;
}
