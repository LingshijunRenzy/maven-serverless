import type { GarbageCatalogPort, GarbageClaim, GcRetryResult } from "../../application/gc";
import { CatalogError, invalidArgument, isCatalogError } from "./errors";
import { TransactionGuardBatch } from "./guards";

export const DEFAULT_RETIRED_OBJECT_GRACE_MS = 86_400_000;
export const DEFAULT_GC_MAX_ATTEMPTS = 8;
export const DEFAULT_GC_BACKOFF_BASE_MS = 60_000;
export const DEFAULT_GC_BACKOFF_CAP_MS = 3_600_000;
export const DEFAULT_GC_LEASE_MS = 15 * 60_000;
export const DEFAULT_GC_QUARANTINE_MS = 5 * 60_000;
const MAX_GC_BATCH = 49;

export const GC_CLAIM_SQL = `
  UPDATE upload_operations AS o
  SET state = 'gc_claimed',
      gc_claim_id = ?,
      gc_claimed_at = COALESCE(gc_claimed_at, ?),
      gc_lease_until = CASE
        WHEN o.state = 'gc_claimed'
          AND o.gc_lease_until IS NOT NULL
          AND o.gc_lease_until <= ?
          AND o.gc_retry_at IS NULL
          AND o.gc_exhausted_at IS NULL
          AND o.gc_attempts + 1 >= ?
        THEN NULL
        ELSE ?
      END,
      gc_attempts = CASE
        WHEN o.state = 'gc_claimed'
          AND o.gc_lease_until IS NOT NULL
          AND o.gc_lease_until <= ?
          AND o.gc_retry_at IS NULL
          AND o.gc_exhausted_at IS NULL
        THEN o.gc_attempts + 1
        ELSE o.gc_attempts
      END,
      gc_retry_at = NULL,
      gc_last_error = CASE
        WHEN o.state = 'gc_claimed'
          AND o.gc_lease_until IS NOT NULL
          AND o.gc_lease_until <= ?
          AND o.gc_retry_at IS NULL
          AND o.gc_exhausted_at IS NULL
          AND o.gc_attempts + 1 >= ?
        THEN 'LEASE_EXPIRED'
        ELSE NULL
      END,
      gc_exhausted_at = CASE
        WHEN o.state = 'gc_claimed'
          AND o.gc_lease_until IS NOT NULL
          AND o.gc_lease_until <= ?
          AND o.gc_retry_at IS NULL
          AND o.gc_exhausted_at IS NULL
          AND o.gc_attempts + 1 >= ?
        THEN ?
        ELSE NULL
      END
  WHERE o.id IN (
    SELECT c.id
    FROM upload_operations AS c INDEXED BY upload_operations_gc_due_idx
    WHERE c.gc_due_at <= ?
      AND (c.gc_lease_until IS NULL OR c.gc_lease_until <= ?)
      AND (c.gc_retry_at IS NULL OR c.gc_retry_at <= ?)
      AND c.gc_exhausted_at IS NULL
      AND c.source_lease_until <= ?
      AND (
        (c.state IN ('reserved', 'uploading', 'object_ready', 'failed') AND c.gc_attempts < ?)
        OR (c.state = 'retired' AND c.gc_attempts < ? AND c.retired_at <= ?)
        OR (
          c.state = 'gc_claimed'
          AND c.gc_storage_cleaned_at IS NULL
          AND c.gc_attempts < ?
        )
        OR (
          c.state = 'gc_claimed'
          AND c.gc_storage_cleaned_at IS NOT NULL
          AND c.gc_attempts < ?
          AND c.gc_quarantine_until <= ?
        )
      )
      AND NOT EXISTS (
        SELECT 1 FROM files f
        WHERE f.repository_id = c.repository_id
          AND (f.upload_id = c.id OR f.object_key = c.object_key)
      )
    ORDER BY c.gc_due_at, c.id
    LIMIT ?
  )
  RETURNING
    id, object_key, state, multipart_id, stored_size,
    gc_claim_id, gc_attempts, gc_storage_cleaned_at,
    gc_lease_until, gc_quarantine_until, gc_exhausted_at, gc_last_error
`;

export const GC_CLAIM_PARAMETER_COUNT = 22;

export interface D1GcCatalogOptions {
  readonly retiredGraceMs?: number;
  readonly maxAttempts?: number;
  readonly backoffBaseMs?: number;
  readonly backoffCapMs?: number;
  readonly leaseMs?: number;
  readonly quarantineMs?: number;
}

interface ClaimRow {
  readonly id: string;
  readonly object_key: string;
  readonly state: "gc_claimed";
  readonly multipart_id: string | null;
  readonly stored_size: number | null;
  readonly gc_claim_id: string;
  readonly gc_attempts: number;
  readonly gc_storage_cleaned_at: number | null;
  readonly gc_lease_until: number | null;
  readonly gc_quarantine_until: number | null;
  readonly gc_exhausted_at: number | null;
  readonly gc_last_error: string | null;
}

interface GcRow {
  readonly state: string;
  readonly gc_claim_id: string | null;
  readonly gc_attempts: number;
  readonly gc_retry_at: number | null;
  readonly gc_last_error: string | null;
  readonly gc_storage_cleaned_at: number | null;
  readonly gc_collected_at: number | null;
  readonly gc_lease_until: number | null;
  readonly gc_quarantine_until: number | null;
  readonly gc_exhausted_at: number | null;
}

function validNonNegativeInteger(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    invalidArgument();
  }
  return value;
}

function validPositiveInteger(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    invalidArgument();
  }
  return value;
}

function safeTimestampAdd(now: number, durationMs: number): number {
  if (!Number.isSafeInteger(now + durationMs)) {
    invalidArgument();
  }
  return now + durationMs;
}

function databaseError(): CatalogError {
  return new CatalogError("DATABASE_ERROR");
}

function cleanupMode(row: Pick<ClaimRow, "stored_size" | "multipart_id">) {
  return row.stored_size === null && row.multipart_id !== null
    ? ("abort-multipart" as const)
    : ("delete-object" as const);
}

function toClaim(row: ClaimRow): GarbageClaim {
  return {
    operationId: row.id,
    objectKey: row.object_key,
    claimId: row.gc_claim_id,
    cleanupMode: cleanupMode(row),
    multipartId: row.multipart_id,
    attempts: row.gc_attempts,
    storageCleaned: row.gc_storage_cleaned_at !== null,
    leaseUntil: row.gc_lease_until,
    quarantineUntil: row.gc_quarantine_until,
  };
}

export class D1GcCatalog implements GarbageCatalogPort {
  readonly #db: D1Database;
  readonly #retiredGraceMs: number;
  readonly #maxAttempts: number;
  readonly #backoffBaseMs: number;
  readonly #backoffCapMs: number;
  readonly #leaseMs: number;
  readonly #quarantineMs: number;

  constructor(db: D1Database, options: D1GcCatalogOptions = {}) {
    const maxAttempts = options.maxAttempts ?? DEFAULT_GC_MAX_ATTEMPTS;
    const backoffBaseMs = options.backoffBaseMs ?? DEFAULT_GC_BACKOFF_BASE_MS;
    const backoffCapMs = options.backoffCapMs ?? DEFAULT_GC_BACKOFF_CAP_MS;
    this.#db = db;
    this.#retiredGraceMs = validNonNegativeInteger(
      options.retiredGraceMs ?? DEFAULT_RETIRED_OBJECT_GRACE_MS,
    );
    this.#maxAttempts = validPositiveInteger(maxAttempts);
    this.#backoffBaseMs = validPositiveInteger(backoffBaseMs);
    this.#backoffCapMs = validPositiveInteger(backoffCapMs);
    this.#leaseMs = validPositiveInteger(options.leaseMs ?? DEFAULT_GC_LEASE_MS);
    this.#quarantineMs = validPositiveInteger(options.quarantineMs ?? DEFAULT_GC_QUARANTINE_MS);
    if (this.#backoffCapMs < this.#backoffBaseMs) {
      invalidArgument();
    }
  }

  async countGarbageBacklog(input: {
    readonly now: number;
    readonly maximum: number;
  }): Promise<number> {
    validNonNegativeInteger(input.now);
    if (!Number.isSafeInteger(input.maximum) || input.maximum < 1 || input.maximum > 50_000) {
      invalidArgument();
    }
    const retiredCutoff = input.now - this.#retiredGraceMs;
    try {
      const row = await this.#db
        .prepare(`
          SELECT COUNT(*) AS count
          FROM (
            SELECT 1
            FROM upload_operations AS c
            WHERE c.gc_due_at <= ?
              AND (c.gc_lease_until IS NULL OR c.gc_lease_until <= ?)
              AND (c.gc_retry_at IS NULL OR c.gc_retry_at <= ?)
              AND c.gc_exhausted_at IS NULL
              AND c.source_lease_until <= ?
              AND (
                (
                  c.state IN ('reserved', 'uploading', 'object_ready', 'failed')
                  AND c.gc_attempts < ?
                )
                OR (
                  c.state = 'retired'
                  AND c.gc_attempts < ?
                  AND c.retired_at <= ?
                )
                OR (
                  c.state = 'gc_claimed'
                  AND c.gc_storage_cleaned_at IS NULL
                  AND c.gc_attempts < ?
                )
                OR (
                  c.state = 'gc_claimed'
                  AND c.gc_storage_cleaned_at IS NOT NULL
                  AND c.gc_attempts < ?
                  AND c.gc_quarantine_until <= ?
                )
              )
              AND NOT EXISTS (
                SELECT 1
                FROM files AS f
                WHERE f.repository_id = c.repository_id
                  AND (f.upload_id = c.id OR f.object_key = c.object_key)
              )
            ORDER BY c.gc_due_at, c.id
            LIMIT ?
          )
        `)
        .bind(
          input.now,
          input.now,
          input.now,
          input.now,
          this.#maxAttempts,
          this.#maxAttempts,
          retiredCutoff,
          this.#maxAttempts,
          this.#maxAttempts,
          input.now,
          input.maximum,
        )
        .first<{ count: number }>();
      if (row === null || !Number.isSafeInteger(row.count) || row.count < 0) {
        invalidArgument();
      }
      return row.count;
    } catch (error) {
      if (isCatalogError(error)) {
        throw error;
      }
      throw databaseError();
    }
  }

  async claimGarbage(input: {
    readonly now: number;
    readonly limit: number;
  }): Promise<readonly GarbageClaim[]> {
    validNonNegativeInteger(input.now);
    if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > MAX_GC_BATCH) {
      invalidArgument();
    }
    const claimId = `gcl_${crypto.randomUUID()}`;
    const leaseUntil = safeTimestampAdd(input.now, this.#leaseMs);
    const retiredCutoff = input.now - this.#retiredGraceMs;
    const bindings = [
      claimId,
      input.now,
      input.now,
      this.#maxAttempts,
      leaseUntil,
      input.now,
      input.now,
      this.#maxAttempts,
      input.now,
      this.#maxAttempts,
      input.now,
      input.now,
      input.now,
      input.now,
      input.now,
      this.#maxAttempts,
      this.#maxAttempts,
      retiredCutoff,
      this.#maxAttempts,
      this.#maxAttempts,
      input.now,
      input.limit,
    ] as const;
    try {
      const page = await this.#db
        .prepare(GC_CLAIM_SQL)
        .bind(...bindings)
        .all<ClaimRow>();
      return this.#activeClaims(page.results);
    } catch {
      const committed = await this.#claimsByToken(claimId);
      if (committed.length > 0) {
        return this.#activeClaims(committed);
      }
      throw databaseError();
    }
  }

  async markStorageCleaned(claim: GarbageClaim, now: number): Promise<boolean> {
    validNonNegativeInteger(now);
    const quarantineUntil = safeTimestampAdd(now, this.#quarantineMs);
    const guards = new TransactionGuardBatch(this.#db).addGuard(
      "gc-claim-current",
      `EXISTS (
        SELECT 1 FROM upload_operations
        WHERE id = ?
          AND gc_claim_id = ?
          AND (
            (state = 'gc_claimed' AND gc_storage_cleaned_at IS NULL)
            OR (state IN ('gc_claimed', 'collected') AND gc_storage_cleaned_at IS NOT NULL)
          )
      )`,
      [claim.operationId, claim.claimId],
    );
    guards.add(
      this.#db
        .prepare(`
          UPDATE upload_operations
          SET gc_storage_cleaned_at = ?,
              gc_quarantine_until = ?,
              gc_lease_until = NULL,
              gc_retry_at = NULL
          WHERE id = ?
            AND gc_claim_id = ?
            AND gc_storage_cleaned_at IS NULL
            AND state = 'gc_claimed'
        `)
        .bind(now, quarantineUntil, claim.operationId, claim.claimId),
    );
    try {
      await this.#db.batch([...guards.finish()]);
      return true;
    } catch (error) {
      return this.#idempotentClaimFailure(
        error,
        claim,
        (row) => row.gc_storage_cleaned_at !== null && row.gc_quarantine_until !== null,
      );
    }
  }

  async markCollected(claim: GarbageClaim, now: number): Promise<boolean> {
    validNonNegativeInteger(now);
    const guards = new TransactionGuardBatch(this.#db).addGuard(
      "gc-storage-cleanup-stable",
      `EXISTS (
        SELECT 1 FROM upload_operations
        WHERE id = ?
          AND gc_claim_id = ?
          AND gc_storage_cleaned_at IS NOT NULL
          AND gc_quarantine_until <= ?
          AND state IN ('gc_claimed', 'collected')
          AND (gc_collected_at IS NULL OR state = 'collected')
      )`,
      [claim.operationId, claim.claimId, now],
    );
    guards
      .add(
        this.#db
          .prepare(`
            UPDATE upload_operations
            SET state = 'collected',
                gc_collected_at = COALESCE(gc_collected_at, ?),
                gc_lease_until = NULL,
                gc_retry_at = NULL,
                gc_last_error = NULL,
                gc_exhausted_at = NULL
            WHERE id = ?
              AND gc_claim_id = ?
              AND gc_storage_cleaned_at IS NOT NULL
              AND gc_quarantine_until <= ?
              AND state = 'gc_claimed'
          `)
          .bind(now, claim.operationId, claim.claimId, now),
      )
      .add(
        this.#db
          .prepare(`
            INSERT INTO audit_events (
              actor_id, repository_id, path, action, outcome, request_id, created_at
            )
            SELECT actor_token_id, repository_id, path, 'gc.collect', 'collected', ?, ?
            FROM upload_operations
            WHERE id = ?
              AND gc_claim_id = ?
              AND state = 'collected'
              AND gc_collected_at = ?
              AND NOT EXISTS (
                SELECT 1 FROM audit_events
                WHERE request_id = ?
              )
          `)
          .bind(
            `gc:${claim.claimId}:collected`,
            now,
            claim.operationId,
            claim.claimId,
            now,
            `gc:${claim.claimId}:collected`,
          ),
      );
    try {
      await this.#db.batch([...guards.finish()]);
      return true;
    } catch (error) {
      return this.#idempotentClaimFailure(error, claim, (row) => row.state === "collected");
    }
  }

  async markRetry(
    claim: GarbageClaim,
    now: number,
    errorCode: string,
  ): Promise<GcRetryResult | null> {
    validNonNegativeInteger(now);
    if (!/^[A-Z][A-Z0-9_]{0,63}$/u.test(errorCode)) {
      invalidArgument();
    }
    const attempts = claim.attempts + 1;
    const exhaustedAt = attempts >= this.#maxAttempts ? now : null;
    const retryAt =
      exhaustedAt === null ? safeTimestampAdd(now, this.#backoffDelay(attempts)) : null;
    const requestId = `gc:${claim.claimId}:attempt:${attempts}`;
    const guards = new TransactionGuardBatch(this.#db)
      .addGuard(
        "gc-attempt-current",
        `EXISTS (
          SELECT 1 FROM upload_operations
          WHERE id = ?
            AND gc_claim_id = ?
            AND state = 'gc_claimed'
            AND gc_attempts = ?
            AND gc_exhausted_at IS NULL
        )`,
        [claim.operationId, claim.claimId, claim.attempts],
      )
      .add(
        this.#db
          .prepare(`
            UPDATE upload_operations
            SET gc_attempts = ?,
                gc_retry_at = ?,
                gc_last_error = ?,
                gc_lease_until = NULL,
                gc_exhausted_at = ?
            WHERE id = ?
              AND gc_claim_id = ?
              AND state = 'gc_claimed'
              AND gc_attempts = ?
              AND gc_exhausted_at IS NULL
          `)
          .bind(
            attempts,
            retryAt,
            errorCode,
            exhaustedAt,
            claim.operationId,
            claim.claimId,
            claim.attempts,
          ),
      )
      .add(
        this.#db
          .prepare(`
            INSERT INTO audit_events (
              actor_id, repository_id, path, action, outcome, request_id, created_at
            )
            SELECT actor_token_id, repository_id, path, 'gc.retry', ?, ?, ?
            FROM upload_operations
            WHERE id = ?
              AND gc_claim_id = ?
              AND gc_attempts = ?
              AND gc_last_error = ?
              AND gc_exhausted_at IS ?
              AND ? IS NULL
              AND NOT EXISTS (
                SELECT 1 FROM audit_events
                WHERE request_id = ?
              )
          `)
          .bind(
            errorCode,
            requestId,
            now,
            claim.operationId,
            claim.claimId,
            attempts,
            errorCode,
            exhaustedAt,
            exhaustedAt,
            requestId,
          ),
      );
    try {
      await this.#db.batch([...guards.finish()]);
      return { attempts, retryAt, exhaustedAt };
    } catch (error) {
      if (isCatalogError(error)) {
        throw error;
      }
      const row = await this.#row(claim.operationId);
      if (row === null || row.gc_claim_id !== claim.claimId) {
        return null;
      }
      if (
        row.state === "gc_claimed" &&
        row.gc_attempts === attempts &&
        row.gc_retry_at === retryAt &&
        row.gc_last_error === errorCode &&
        row.gc_exhausted_at === exhaustedAt
      ) {
        return { attempts, retryAt, exhaustedAt };
      }
      if (row.state === "collected") {
        return null;
      }
      throw databaseError();
    }
  }

  #backoffDelay(attempts: number): number {
    const exponent = Math.min(Math.max(0, attempts - 1), 30);
    return Math.min(this.#backoffCapMs, this.#backoffBaseMs * 2 ** exponent);
  }

  #activeClaims(rows: readonly ClaimRow[]): readonly GarbageClaim[] {
    return rows.filter((row) => row.gc_exhausted_at === null).map(toClaim);
  }

  async #claimsByToken(claimId: string): Promise<readonly ClaimRow[]> {
    try {
      const page = await this.#db
        .prepare(`
          SELECT id, object_key, state, multipart_id, stored_size,
            gc_claim_id, gc_attempts, gc_storage_cleaned_at,
            gc_lease_until, gc_quarantine_until, gc_exhausted_at, gc_last_error
          FROM upload_operations
          WHERE gc_claim_id = ?
            AND state = 'gc_claimed'
          ORDER BY gc_due_at, id
        `)
        .bind(claimId)
        .all<ClaimRow>();
      return page.results;
    } catch {
      throw databaseError();
    }
  }

  async #row(id: string): Promise<GcRow | null> {
    try {
      return await this.#db
        .prepare(`
          SELECT state, gc_claim_id, gc_attempts, gc_retry_at, gc_last_error,
            gc_storage_cleaned_at, gc_collected_at, gc_lease_until,
            gc_quarantine_until, gc_exhausted_at
          FROM upload_operations
          WHERE id = ?
        `)
        .bind(id)
        .first<GcRow>();
    } catch {
      throw databaseError();
    }
  }

  async #idempotentClaimFailure(
    error: unknown,
    claim: GarbageClaim,
    expected: (row: GcRow) => boolean,
  ): Promise<boolean> {
    if (isCatalogError(error)) {
      throw error;
    }
    const row = await this.#row(claim.operationId);
    if (row === null || row.gc_claim_id !== claim.claimId) {
      return false;
    }
    if (expected(row)) {
      return true;
    }
    throw databaseError();
  }
}
