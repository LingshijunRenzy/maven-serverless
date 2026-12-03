import type {
  AuthFailureDecision,
  AuthFailureRecordInput,
  AuthFailureStore,
} from "../../application/session";

interface BucketRow {
  readonly count: number;
  readonly expires_at: number;
}

interface CountRow {
  readonly count: number;
}

function isSafeCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

export class D1AuthFailureStore implements AuthFailureStore {
  readonly #db: D1Database;

  constructor(db: D1Database) {
    this.#db = db;
  }

  async recordFailure(input: AuthFailureRecordInput): Promise<AuthFailureDecision> {
    if (
      !Number.isSafeInteger(input.now) ||
      input.now < 0 ||
      !Number.isSafeInteger(input.windowMs) ||
      input.windowMs < 1 ||
      !Number.isSafeInteger(input.limit) ||
      input.limit < 1 ||
      !Number.isSafeInteger(input.maxBuckets) ||
      input.maxBuckets < 1
    ) {
      return { kind: "unavailable" };
    }

    const expiresAt = input.now + input.windowMs;
    if (!Number.isSafeInteger(expiresAt)) {
      return { kind: "unavailable" };
    }
    const transactionId = `auth_rate_${crypto.randomUUID()}`;
    const statements = [
      this.#db
        .prepare(`
          DELETE FROM auth_failure_buckets
          WHERE scope = ? AND bucket = ? AND expires_at <= ?
        `)
        .bind(input.scope, input.bucket, input.now),
      this.#db
        .prepare(`
          INSERT INTO transaction_guards (transaction_id, name, ok)
          VALUES (?, 'rate-capacity', CASE WHEN
            EXISTS (
              SELECT 1
              FROM auth_failure_buckets
              WHERE scope = ? AND bucket = ?
            )
            OR (
              SELECT COUNT(*)
              FROM auth_failure_buckets
            ) < ?
          THEN 1 ELSE 0 END)
        `)
        .bind(transactionId, input.scope, input.bucket, input.maxBuckets),
      this.#db
        .prepare(`
          INSERT INTO transaction_guards (transaction_id, name, ok)
          VALUES (?, 'rate-window', CASE WHEN NOT EXISTS (
            SELECT 1
            FROM auth_failure_buckets
            WHERE scope = ?
              AND bucket = ?
              AND expires_at > ?
              AND count >= ?
          ) THEN 1 ELSE 0 END)
        `)
        .bind(transactionId, input.scope, input.bucket, input.now, input.limit),
      this.#db
        .prepare(`
          INSERT INTO auth_failure_buckets (scope, bucket, count, expires_at)
          VALUES (?, ?, 1, ?)
          ON CONFLICT(scope, bucket) DO UPDATE SET
            count = CASE
              WHEN auth_failure_buckets.expires_at <= ? THEN 1
              ELSE auth_failure_buckets.count + 1
            END,
            expires_at = CASE
              WHEN auth_failure_buckets.expires_at <= ? THEN ?
              ELSE auth_failure_buckets.expires_at
            END
        `)
        .bind(input.scope, input.bucket, expiresAt, input.now, input.now, expiresAt),
      this.#db
        .prepare("DELETE FROM transaction_guards WHERE transaction_id = ?")
        .bind(transactionId),
    ];

    try {
      await this.#db.batch(statements);
      return this.#inspect(input);
    } catch {
      return this.#diagnoseFailure(input);
    }
  }

  async #inspect(input: AuthFailureRecordInput): Promise<AuthFailureDecision> {
    try {
      const row = await this.#db
        .prepare(`
          SELECT count, expires_at
          FROM auth_failure_buckets
          WHERE scope = ? AND bucket = ?
        `)
        .bind(input.scope, input.bucket)
        .first<BucketRow>();
      if (row === null || !isSafeCount(row.count) || !Number.isSafeInteger(row.expires_at)) {
        return { kind: "unavailable" };
      }
      if (row.expires_at <= input.now) {
        return { kind: "allowed" };
      }
      if (row.count > input.limit) {
        return {
          kind: "limited",
          retryAfterSeconds: Math.max(1, Math.ceil((row.expires_at - input.now) / 1_000)),
        };
      }
      return { kind: "allowed" };
    } catch {
      return { kind: "unavailable" };
    }
  }

  async #diagnoseFailure(input: AuthFailureRecordInput): Promise<AuthFailureDecision> {
    try {
      const row = await this.#db
        .prepare(`
          SELECT count, expires_at
          FROM auth_failure_buckets
          WHERE scope = ? AND bucket = ?
        `)
        .bind(input.scope, input.bucket)
        .first<BucketRow>();
      if (
        row !== null &&
        row.expires_at > input.now &&
        isSafeCount(row.count) &&
        row.count >= input.limit
      ) {
        return {
          kind: "limited",
          retryAfterSeconds: Math.max(1, Math.ceil((row.expires_at - input.now) / 1_000)),
        };
      }
      if (row === null) {
        const count = await this.#db
          .prepare("SELECT COUNT(*) AS count FROM auth_failure_buckets")
          .first<CountRow>();
        if (count === null || !isSafeCount(count.count) || count.count >= input.maxBuckets) {
          return { kind: "unavailable" };
        }
      }
      return { kind: "unavailable" };
    } catch {
      return { kind: "unavailable" };
    }
  }
}
