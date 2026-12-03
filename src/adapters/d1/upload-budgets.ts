import {
  type UploadBudgetClaim,
  type UploadBudgetClaimInput,
  type UploadBudgetPort,
  UploadBudgetRejectedError,
} from "../../application/upload-budget";
import { TransactionGuardBatch } from "./guards";

export interface D1UploadBudgetOptions {
  readonly windowSeconds: number;
  readonly repositoryByteLimit: number;
  readonly tokenByteLimit: number;
  readonly repositoryWriteLimit: number;
  readonly tokenWriteLimit: number;
  readonly reservationTtlMs?: number;
  readonly now?: () => number;
}

interface BudgetRow {
  readonly bytes_used: number;
  readonly bytes_reserved: number;
  readonly writes_used: number;
}

interface ClaimRow {
  readonly window_end: number;
  readonly settled_at: number | null;
  readonly cleanup_claim_id: string | null;
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer`);
  }
  return value;
}

function nonNegativeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  return value;
}

export class D1UploadBudget implements UploadBudgetPort {
  readonly #db: D1Database;
  readonly #windowMs: number;
  readonly #repositoryByteLimit: number;
  readonly #tokenByteLimit: number;
  readonly #repositoryWriteLimit: number;
  readonly #tokenWriteLimit: number;
  readonly #reservationTtlMs: number;
  readonly #now: () => number;

  constructor(db: D1Database, options: D1UploadBudgetOptions) {
    this.#db = db;
    this.#windowMs = positiveInteger(options.windowSeconds, "Upload budget window") * 1_000;
    this.#repositoryByteLimit = positiveInteger(
      options.repositoryByteLimit,
      "Repository upload byte limit",
    );
    this.#tokenByteLimit = positiveInteger(options.tokenByteLimit, "Token upload byte limit");
    this.#repositoryWriteLimit = positiveInteger(
      options.repositoryWriteLimit,
      "Repository upload write limit",
    );
    this.#tokenWriteLimit = positiveInteger(options.tokenWriteLimit, "Token upload write limit");
    this.#reservationTtlMs = positiveInteger(
      options.reservationTtlMs ?? 60 * 60_000,
      "Upload budget reservation TTL",
    );
    this.#now = options.now ?? Date.now;
  }

  async claim(input: UploadBudgetClaimInput): Promise<UploadBudgetClaim> {
    const now = input.now ?? this.#now();
    nonNegativeInteger(input.reservedBytes, "Reserved upload bytes");
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new Error("Upload budget timestamp is invalid");
    }
    const windowStart = Math.floor(now / this.#windowMs) * this.#windowMs;
    const windowEnd = windowStart + this.#windowMs;
    const expiresAt = now + this.#reservationTtlMs;
    if (!Number.isSafeInteger(windowEnd) || !Number.isSafeInteger(expiresAt)) {
      throw new Error("Upload budget window is invalid");
    }
    const claimId = `ubc_${crypto.randomUUID()}`;
    const guard = new TransactionGuardBatch(this.#db)
      .addGuard(
        "repository-upload-bytes",
        `COALESCE((
          SELECT bytes_used + bytes_reserved + ?
          FROM upload_budget_buckets
          WHERE scope_type = 'repository' AND scope_id = ? AND window_start = ?
        ), ?) <= ?`,
        [
          input.reservedBytes,
          input.repositoryId,
          windowStart,
          input.reservedBytes,
          this.#repositoryByteLimit,
        ],
      )
      .addGuard(
        "token-upload-bytes",
        `COALESCE((
          SELECT bytes_used + bytes_reserved + ?
          FROM upload_budget_buckets
          WHERE scope_type = 'token' AND scope_id = ? AND window_start = ?
        ), ?) <= ?`,
        [
          input.reservedBytes,
          input.tokenId,
          windowStart,
          input.reservedBytes,
          this.#tokenByteLimit,
        ],
      )
      .addGuard(
        "repository-upload-writes",
        `COALESCE((
          SELECT writes_used + 1
          FROM upload_budget_buckets
          WHERE scope_type = 'repository' AND scope_id = ? AND window_start = ?
        ), 1) <= ?`,
        [input.repositoryId, windowStart, this.#repositoryWriteLimit],
      )
      .addGuard(
        "token-upload-writes",
        `COALESCE((
          SELECT writes_used + 1
          FROM upload_budget_buckets
          WHERE scope_type = 'token' AND scope_id = ? AND window_start = ?
        ), 1) <= ?`,
        [input.tokenId, windowStart, this.#tokenWriteLimit],
      );

    guard
      .add(
        this.#db
          .prepare(`
            INSERT INTO upload_budget_buckets (
              scope_type, scope_id, window_start, window_end,
              bytes_used, bytes_reserved, writes_used
            ) VALUES ('repository', ?, ?, ?, 0, ?, 1)
            ON CONFLICT(scope_type, scope_id, window_start) DO UPDATE SET
              bytes_reserved = bytes_reserved + excluded.bytes_reserved,
              writes_used = writes_used + 1
          `)
          .bind(input.repositoryId, windowStart, windowEnd, input.reservedBytes),
      )
      .add(
        this.#db
          .prepare(`
            INSERT INTO upload_budget_buckets (
              scope_type, scope_id, window_start, window_end,
              bytes_used, bytes_reserved, writes_used
            ) VALUES ('token', ?, ?, ?, 0, ?, 1)
            ON CONFLICT(scope_type, scope_id, window_start) DO UPDATE SET
              bytes_reserved = bytes_reserved + excluded.bytes_reserved,
              writes_used = writes_used + 1
          `)
          .bind(input.tokenId, windowStart, windowEnd, input.reservedBytes),
      )
      .add(
        this.#db
          .prepare(`
            INSERT INTO upload_budget_claims (
              claim_id, operation_id, repository_id, token_id,
              window_start, window_end, reserved_bytes, created_at, expires_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `)
          .bind(
            claimId,
            input.operationId,
            input.repositoryId,
            input.tokenId,
            windowStart,
            windowEnd,
            input.reservedBytes,
            now,
            expiresAt,
          ),
      );

    try {
      await this.#db.batch([...guard.finish()]);
      return { claimId, windowEnd };
    } catch (error) {
      const committed = await this.#claim(claimId);
      if (committed !== null && committed.settled_at === null) {
        return { claimId, windowEnd: committed.window_end };
      }
      const rejection = await this.#diagnose(
        input.repositoryId,
        input.tokenId,
        windowStart,
        windowEnd,
        input.reservedBytes,
        now,
      );
      if (rejection !== null) {
        throw rejection;
      }
      throw error;
    }
  }

  async settle(claim: UploadBudgetClaim, actualBytes: number): Promise<void> {
    nonNegativeInteger(actualBytes, "Settled upload bytes");
    const row = await this.#claim(claim.claimId);
    if (row === null) {
      throw new Error("Upload budget claim is missing");
    }
    if (row.settled_at !== null) {
      return;
    }
    if (row.cleanup_claim_id !== null) {
      throw new Error("Upload budget claim is fenced for cleanup");
    }
    const claimDetails = await this.#db
      .prepare(`
        SELECT repository_id, token_id, window_start, reserved_bytes
        FROM upload_budget_claims
        WHERE claim_id = ?
      `)
      .bind(claim.claimId)
      .first<{
        repository_id: string;
        token_id: string;
        window_start: number;
        reserved_bytes: number;
      }>();
    if (claimDetails === null || actualBytes > claimDetails.reserved_bytes) {
      throw new Error("Upload budget claim settlement is invalid");
    }
    const now = this.#now();
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new Error("Upload budget settlement timestamp is invalid");
    }
    const guard = new TransactionGuardBatch(this.#db).addGuard(
      "upload-budget-claim-current",
      `EXISTS (
        SELECT 1
        FROM upload_budget_claims
        WHERE claim_id = ?
          AND settled_at IS NULL
          AND cleanup_claim_id IS NULL
          AND reserved_bytes = ?
          AND EXISTS (
            SELECT 1 FROM upload_budget_buckets
            WHERE scope_type = 'repository'
              AND scope_id = ?
              AND window_start = ?
              AND bytes_reserved >= ?
          )
          AND EXISTS (
            SELECT 1 FROM upload_budget_buckets
            WHERE scope_type = 'token'
              AND scope_id = ?
              AND window_start = ?
              AND bytes_reserved >= ?
          )
      )`,
      [
        claim.claimId,
        claimDetails.reserved_bytes,
        claimDetails.repository_id,
        claimDetails.window_start,
        claimDetails.reserved_bytes,
        claimDetails.token_id,
        claimDetails.window_start,
        claimDetails.reserved_bytes,
      ],
    );
    guard
      .add(
        this.#db
          .prepare(`
            UPDATE upload_budget_buckets
            SET bytes_reserved = bytes_reserved - ?,
                bytes_used = bytes_used + ?
            WHERE scope_type = 'repository'
              AND scope_id = ?
              AND window_start = ?
          `)
          .bind(
            claimDetails.reserved_bytes,
            actualBytes,
            claimDetails.repository_id,
            claimDetails.window_start,
          ),
      )
      .add(
        this.#db
          .prepare(`
            UPDATE upload_budget_buckets
            SET bytes_reserved = bytes_reserved - ?,
                bytes_used = bytes_used + ?
            WHERE scope_type = 'token'
              AND scope_id = ?
              AND window_start = ?
          `)
          .bind(
            claimDetails.reserved_bytes,
            actualBytes,
            claimDetails.token_id,
            claimDetails.window_start,
          ),
      )
      .add(
        this.#db
          .prepare(`
            UPDATE upload_budget_claims
            SET settled_at = ?
            WHERE claim_id = ?
              AND settled_at IS NULL
              AND cleanup_claim_id IS NULL
          `)
          .bind(now, claim.claimId),
      );
    try {
      await this.#db.batch([...guard.finish()]);
    } catch (error) {
      const current = await this.#claim(claim.claimId);
      if (current?.settled_at !== null && current?.settled_at !== undefined) {
        return;
      }
      throw error;
    }
  }

  async #claim(claimId: string): Promise<ClaimRow | null> {
    return this.#db
      .prepare(`
        SELECT window_end, settled_at, cleanup_claim_id
        FROM upload_budget_claims
        WHERE claim_id = ?
      `)
      .bind(claimId)
      .first<ClaimRow>();
  }

  async #diagnose(
    repositoryId: string,
    tokenId: string,
    windowStart: number,
    windowEnd: number,
    reservedBytes: number,
    now: number,
  ): Promise<UploadBudgetRejectedError | null> {
    const repository = await this.#budgetRow("repository", repositoryId, windowStart);
    const token = await this.#budgetRow("token", tokenId, windowStart);
    const retryAfterSeconds = Math.max(1, Math.ceil((windowEnd - now) / 1_000));
    if (
      (repository?.bytes_used ?? 0) + (repository?.bytes_reserved ?? 0) + reservedBytes >
      this.#repositoryByteLimit
    ) {
      return new UploadBudgetRejectedError("UPLOAD_REPOSITORY_BYTES_EXCEEDED", retryAfterSeconds);
    }
    if (
      (token?.bytes_used ?? 0) + (token?.bytes_reserved ?? 0) + reservedBytes >
      this.#tokenByteLimit
    ) {
      return new UploadBudgetRejectedError("UPLOAD_TOKEN_BYTES_EXCEEDED", retryAfterSeconds);
    }
    if ((repository?.writes_used ?? 0) + 1 > this.#repositoryWriteLimit) {
      return new UploadBudgetRejectedError("UPLOAD_REPOSITORY_WRITES_EXCEEDED", retryAfterSeconds);
    }
    if ((token?.writes_used ?? 0) + 1 > this.#tokenWriteLimit) {
      return new UploadBudgetRejectedError("UPLOAD_TOKEN_WRITES_EXCEEDED", retryAfterSeconds);
    }
    return null;
  }

  async #budgetRow(
    scopeType: "repository" | "token",
    scopeId: string,
    windowStart: number,
  ): Promise<BudgetRow | null> {
    return this.#db
      .prepare(`
        SELECT bytes_used, bytes_reserved, writes_used
        FROM upload_budget_buckets
        WHERE scope_type = ? AND scope_id = ? AND window_start = ?
      `)
      .bind(scopeType, scopeId, windowStart)
      .first<BudgetRow>();
  }
}
