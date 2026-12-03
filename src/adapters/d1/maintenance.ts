import { CatalogError, isCatalogError } from "./errors";
import { TransactionGuardBatch } from "./guards";

export interface MaintenanceCleanupInput {
  readonly now: number;
  readonly limit: number;
}

export interface MaintenanceCleanupResult {
  readonly sessions: number;
  readonly authFailureBuckets: number;
  readonly rateLimitBuckets: number;
  readonly uploadBudgetClaims: number;
  readonly uploadBudgetBuckets: number;
}

interface SessionRow {
  readonly session_hash: string;
}

interface AuthBucketRow {
  readonly scope: string;
  readonly bucket: string;
}

interface RateBucketRow {
  readonly id: number;
}

interface BudgetClaimRow {
  readonly claim_id: string;
  readonly repository_id: string;
  readonly token_id: string;
  readonly window_start: number;
  readonly reserved_bytes: number;
}

interface BudgetBucketRow {
  readonly scope_type: "repository" | "token";
  readonly scope_id: string;
  readonly window_start: number;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

function validInput(input: MaintenanceCleanupInput): void {
  if (
    !Number.isSafeInteger(input.now) ||
    input.now < 0 ||
    !Number.isSafeInteger(input.limit) ||
    input.limit < 1 ||
    input.limit > 100
  ) {
    throw new Error("Maintenance cleanup input is invalid");
  }
}

export class D1MaintenanceStore {
  readonly #db: D1Database;

  constructor(db: D1Database) {
    this.#db = db;
  }

  async cleanup(input: MaintenanceCleanupInput): Promise<MaintenanceCleanupResult> {
    validInput(input);
    try {
      const sessions = await this.#cleanupSessions(input);
      const authFailureBuckets = await this.#cleanupAuthFailureBuckets(input);
      const rateLimitBuckets = await this.#cleanupRateLimitBuckets(input);
      const uploadBudgetClaims = await this.#cleanupBudgetClaims(input);
      const uploadBudgetBuckets = await this.#cleanupBudgetBuckets(input);
      return {
        sessions,
        authFailureBuckets,
        rateLimitBuckets,
        uploadBudgetClaims,
        uploadBudgetBuckets,
      };
    } catch (error) {
      if (isCatalogError(error)) {
        throw error;
      }
      throw new CatalogError("DATABASE_ERROR");
    }
  }

  async #cleanupSessions(input: MaintenanceCleanupInput): Promise<number> {
    const page = await this.#db
      .prepare(`
        SELECT session_hash
        FROM sessions
        WHERE expires_at <= ?
        ORDER BY expires_at, session_hash
        LIMIT ?
      `)
      .bind(input.now, input.limit)
      .all<SessionRow>();
    const hashes = page.results.map((row) => row.session_hash);
    if (hashes.length === 0) {
      return 0;
    }
    await this.#db
      .prepare(`DELETE FROM sessions WHERE session_hash IN (${placeholders(hashes.length)})`)
      .bind(...hashes)
      .run();
    return hashes.length;
  }

  async #cleanupAuthFailureBuckets(input: MaintenanceCleanupInput): Promise<number> {
    const rowLimit = Math.max(1, Math.floor(input.limit / 2));
    const page = await this.#db
      .prepare(`
        SELECT scope, bucket
        FROM auth_failure_buckets
        WHERE expires_at <= ?
        ORDER BY expires_at, scope, bucket
        LIMIT ?
      `)
      .bind(input.now, rowLimit)
      .all<AuthBucketRow>();
    if (page.results.length === 0) {
      return 0;
    }
    const condition = page.results.map(() => "(scope = ? AND bucket = ?)").join(" OR ");
    const parameters = page.results.flatMap((row) => [row.scope, row.bucket]);
    await this.#db
      .prepare(`DELETE FROM auth_failure_buckets WHERE ${condition}`)
      .bind(...parameters)
      .run();
    return page.results.length;
  }

  async #cleanupRateLimitBuckets(input: MaintenanceCleanupInput): Promise<number> {
    const page = await this.#db
      .prepare(`
        SELECT id
        FROM rate_limit_buckets
        WHERE expires_at <= ?
        ORDER BY expires_at, id
        LIMIT ?
      `)
      .bind(input.now, input.limit)
      .all<RateBucketRow>();
    const ids = page.results.map((row) => row.id);
    if (ids.length === 0) {
      return 0;
    }
    await this.#db
      .prepare(`DELETE FROM rate_limit_buckets WHERE id IN (${placeholders(ids.length)})`)
      .bind(...ids)
      .run();
    return ids.length;
  }

  async #cleanupBudgetClaims(input: MaintenanceCleanupInput): Promise<number> {
    const rowLimit = Math.min(input.limit, 30);
    const settledLimit = Math.max(1, Math.floor(rowLimit / 2));
    const settledPage = await this.#db
      .prepare(`
        DELETE FROM upload_budget_claims
        WHERE claim_id IN (
          SELECT claim_id
          FROM upload_budget_claims
          WHERE settled_at IS NOT NULL AND window_end <= ?
          ORDER BY window_end, claim_id
          LIMIT ?
        )
        RETURNING claim_id
      `)
      .bind(input.now, settledLimit)
      .all<{ readonly claim_id: string }>();
    const unsettledLimit = rowLimit - settledPage.results.length;
    if (unsettledLimit === 0) {
      return settledPage.results.length;
    }
    const cleanupClaimId = `ubc_cleanup_${crypto.randomUUID()}`;
    const page = await this.#db
      .prepare(`
        UPDATE upload_budget_claims AS claim
        SET cleanup_claim_id = ?
        WHERE claim.claim_id IN (
          SELECT candidate.claim_id
          FROM upload_budget_claims AS candidate
          WHERE candidate.settled_at IS NULL
            AND candidate.expires_at <= ?
            AND (
              candidate.operation_id IS NULL
              OR NOT EXISTS (
                SELECT 1
                FROM upload_operations AS operation
                WHERE operation.id = candidate.operation_id
                  AND operation.state IN ('reserved', 'uploading', 'object_ready')
                  AND operation.expires_at > ?
              )
            )
          ORDER BY candidate.expires_at, candidate.claim_id
          LIMIT ?
        )
        RETURNING claim_id, repository_id, token_id, window_start, reserved_bytes
      `)
      .bind(cleanupClaimId, input.now, input.now, unsettledLimit)
      .all<BudgetClaimRow>();
    if (page.results.length === 0) {
      return settledPage.results.length;
    }

    const guardParts: string[] = [];
    const guardBindings: unknown[] = [];
    for (const claim of page.results) {
      guardParts.push(`EXISTS (
        SELECT 1
        FROM upload_budget_claims
        WHERE claim_id = ?
          AND settled_at IS NULL
          AND cleanup_claim_id = ?
          AND expires_at <= ?
      )`);
      guardBindings.push(claim.claim_id, cleanupClaimId, input.now);
    }
    const guards = new TransactionGuardBatch(this.#db).addGuard(
      "budget-cleanup-current",
      guardParts.join(" AND "),
      guardBindings,
    );
    for (const claim of page.results) {
      guards.add(
        this.#db
          .prepare(`
            UPDATE upload_budget_buckets
            SET bytes_reserved = bytes_reserved - ?
            WHERE scope_type = 'repository'
              AND scope_id = ?
              AND window_start = ?
          `)
          .bind(claim.reserved_bytes, claim.repository_id, claim.window_start),
      );
      guards.add(
        this.#db
          .prepare(`
            UPDATE upload_budget_buckets
            SET bytes_reserved = bytes_reserved - ?
            WHERE scope_type = 'token'
              AND scope_id = ?
              AND window_start = ?
          `)
          .bind(claim.reserved_bytes, claim.token_id, claim.window_start),
      );
    }
    guards.add(
      this.#db
        .prepare(`
          DELETE FROM upload_budget_claims
          WHERE cleanup_claim_id = ?
        `)
        .bind(cleanupClaimId),
    );
    await this.#db.batch([...guards.finish()]);
    return settledPage.results.length + page.results.length;
  }

  async #cleanupBudgetBuckets(input: MaintenanceCleanupInput): Promise<number> {
    const rowLimit = Math.min(input.limit, 33);
    const page = await this.#db
      .prepare(`
        SELECT scope_type, scope_id, window_start
        FROM upload_budget_buckets AS b
        WHERE window_end <= ?
          AND NOT EXISTS (
            SELECT 1
            FROM upload_budget_claims AS c
            WHERE c.window_start = b.window_start
              AND c.settled_at IS NULL
              AND (
                (b.scope_type = 'repository' AND c.repository_id = b.scope_id)
                OR (b.scope_type = 'token' AND c.token_id = b.scope_id)
              )
          )
        ORDER BY window_end, scope_type, scope_id
        LIMIT ?
      `)
      .bind(input.now, rowLimit)
      .all<BudgetBucketRow>();
    if (page.results.length === 0) {
      return 0;
    }
    const condition = page.results
      .map(() => "(scope_type = ? AND scope_id = ? AND window_start = ?)")
      .join(" OR ");
    const parameters = page.results.flatMap((row) => [
      row.scope_type,
      row.scope_id,
      row.window_start,
    ]);
    await this.#db
      .prepare(`DELETE FROM upload_budget_buckets WHERE ${condition}`)
      .bind(...parameters)
      .run();
    return page.results.length;
  }
}
