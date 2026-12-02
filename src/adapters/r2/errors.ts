export const ARTIFACT_STORE_ERROR_CODES = [
  "INVALID_ARGUMENT",
  "LENGTH_MISMATCH",
  "BODY_TOO_LARGE",
  "READER_ERROR",
  "R2_WRITE_ERROR",
  "R2_SIZE_MISMATCH",
  "R2_READ_ERROR",
  "R2_DELETE_ERROR",
  "DIGEST_ERROR",
  "ABORTED",
  "ADMISSION_EXCEEDED",
  "MULTIPART_CREATE_FAILED",
  "MULTIPART_CALLBACK_FAILED",
  "MULTIPART_PART_FAILED",
  "MULTIPART_COMPLETE_FAILED",
  "MULTIPART_ABORT_FAILED",
] as const;

export type ArtifactStoreErrorCode = (typeof ARTIFACT_STORE_ERROR_CODES)[number];

export class ArtifactStoreError extends Error {
  readonly code: ArtifactStoreErrorCode;
  readonly cleanupFailed: boolean;

  constructor(
    code: ArtifactStoreErrorCode,
    message: string,
    cause?: unknown,
    cleanupFailed = false,
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "ArtifactStoreError";
    this.code = code;
    this.cleanupFailed = cleanupFailed;
  }
}

export function isArtifactStoreError(value: unknown): value is ArtifactStoreError {
  return value instanceof ArtifactStoreError;
}

export function artifactStoreError(
  code: ArtifactStoreErrorCode,
  message: string,
  cause?: unknown,
): ArtifactStoreError {
  return new ArtifactStoreError(code, message, cause);
}
