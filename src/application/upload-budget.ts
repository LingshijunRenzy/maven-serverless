export const UPLOAD_BUDGET_REJECTION_CODES = [
  "UPLOAD_REPOSITORY_BYTES_EXCEEDED",
  "UPLOAD_TOKEN_BYTES_EXCEEDED",
  "UPLOAD_REPOSITORY_WRITES_EXCEEDED",
  "UPLOAD_TOKEN_WRITES_EXCEEDED",
] as const;

export type UploadBudgetRejectionCode = (typeof UPLOAD_BUDGET_REJECTION_CODES)[number];

export class UploadBudgetRejectedError extends Error {
  readonly code: UploadBudgetRejectionCode;
  readonly retryAfterSeconds: number;

  constructor(code: UploadBudgetRejectionCode, retryAfterSeconds: number) {
    super("Upload resource budget exceeded");
    this.name = "UploadBudgetRejectedError";
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface UploadBudgetClaimInput {
  readonly operationId: string;
  readonly repositoryId: string;
  readonly tokenId: string;
  readonly reservedBytes: number;
  readonly now?: number;
}

export interface UploadBudgetClaim {
  readonly claimId: string;
  readonly windowEnd: number;
}

export interface UploadBudgetPort {
  claim(input: UploadBudgetClaimInput): Promise<UploadBudgetClaim>;
  settle(claim: UploadBudgetClaim, actualBytes: number): Promise<void>;
}
