import type {
  NewSession,
  SessionInsertAdmission,
  SessionRepository,
  SessionTokenRecord,
  StoredSession,
} from "../../application/session";
import { SessionAdmissionRejectedError } from "../../application/session";

interface TokenRow {
  readonly id: string;
  readonly secret_hash: string;
  readonly role: string;
  readonly expires_at: number;
  readonly revoked_at: number | null;
}

interface SessionRow {
  readonly session_hash: string;
  readonly token_id: string;
  readonly csrf_hash: string;
  readonly created_at: number;
  readonly expires_at: number;
  readonly token_role: string;
  readonly token_expires_at: number;
  readonly token_revoked_at: number | null;
}

export class D1SessionRepository implements SessionRepository {
  readonly #db: D1Database;

  constructor(db: D1Database) {
    this.#db = db;
  }

  async findTokenById(id: string): Promise<SessionTokenRecord | null> {
    const row = await this.#db
      .prepare(`
        SELECT id, secret_hash, role, expires_at, revoked_at
        FROM tokens
        WHERE id = ?
      `)
      .bind(id)
      .first<TokenRow>();
    return row === null
      ? null
      : {
          id: row.id,
          secretHash: row.secret_hash,
          role: row.role,
          expiresAt: row.expires_at,
          revokedAt: row.revoked_at,
        };
  }

  async insertSession(session: NewSession, admission?: SessionInsertAdmission): Promise<void> {
    if (admission === undefined) {
      await this.#insertSession(session);
      return;
    }
    if (
      !Number.isSafeInteger(admission.now) ||
      admission.now < 0 ||
      !Number.isSafeInteger(admission.windowMs) ||
      admission.windowMs < 1 ||
      !Number.isSafeInteger(admission.maxActiveSessions) ||
      admission.maxActiveSessions < 1 ||
      !Number.isSafeInteger(admission.maxNewSessions) ||
      admission.maxNewSessions < 1
    ) {
      throw new Error("Session admission input is invalid");
    }

    const windowStart = Math.floor(admission.now / admission.windowMs) * admission.windowMs;
    const windowEnd = windowStart + admission.windowMs;
    if (!Number.isSafeInteger(windowEnd)) {
      throw new Error("Session admission window is invalid");
    }
    const transactionId = `session_${crypto.randomUUID()}`;
    const statements = [
      this.#db
        .prepare(`
          INSERT INTO transaction_guards (transaction_id, name, ok)
          VALUES (?, 'session-active-limit', CASE WHEN (
            SELECT COUNT(*)
            FROM sessions
            WHERE token_id = ? AND expires_at > ?
          ) < ? THEN 1 ELSE 0 END)
        `)
        .bind(transactionId, session.tokenId, admission.now, admission.maxActiveSessions),
      this.#db
        .prepare(`
          INSERT INTO transaction_guards (transaction_id, name, ok)
          VALUES (?, 'session-create-window', CASE WHEN NOT EXISTS (
            SELECT 1
            FROM rate_limit_buckets
            WHERE scope = 'session-create'
              AND scope_id = ?
              AND window_start = ?
              AND expires_at > ?
              AND count >= ?
          ) THEN 1 ELSE 0 END)
        `)
        .bind(transactionId, session.tokenId, windowStart, admission.now, admission.maxNewSessions),
      this.#db
        .prepare(`
          INSERT INTO sessions (
            session_hash, token_id, csrf_hash, created_at, expires_at
          ) VALUES (?, ?, ?, ?, ?)
        `)
        .bind(
          session.sessionHash,
          session.tokenId,
          session.csrfHash,
          session.createdAt,
          session.expiresAt,
        ),
      this.#db
        .prepare(`
          INSERT INTO rate_limit_buckets (
            scope, scope_id, window_start, window_end, count, expires_at
          ) VALUES ('session-create', ?, ?, ?, 1, ?)
          ON CONFLICT(scope, scope_id, window_start) DO UPDATE SET
            count = rate_limit_buckets.count + 1
        `)
        .bind(session.tokenId, windowStart, windowEnd, windowEnd),
      this.#db
        .prepare("DELETE FROM transaction_guards WHERE transaction_id = ?")
        .bind(transactionId),
    ];

    try {
      await this.#db.batch(statements);
    } catch (error) {
      if (await this.#sessionCommitted(session.sessionHash)) {
        return;
      }
      const active = await this.#activeSessionCount(session.tokenId, admission.now);
      if (active >= admission.maxActiveSessions) {
        throw new SessionAdmissionRejectedError("active_limit");
      }
      const bucket = await this.#sessionCreateBucket(session.tokenId, windowStart);
      if (
        bucket !== null &&
        bucket.expires_at > admission.now &&
        bucket.count >= admission.maxNewSessions
      ) {
        throw new SessionAdmissionRejectedError(
          "rate_limited",
          Math.max(1, Math.ceil((bucket.expires_at - admission.now) / 1_000)),
        );
      }
      throw error;
    }
  }

  async #insertSession(session: NewSession): Promise<void> {
    await this.#db
      .prepare(`
        INSERT INTO sessions (
          session_hash, token_id, csrf_hash, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?)
      `)
      .bind(
        session.sessionHash,
        session.tokenId,
        session.csrfHash,
        session.createdAt,
        session.expiresAt,
      )
      .run();
  }

  async #sessionCommitted(sessionHash: string): Promise<boolean> {
    try {
      return (
        (await this.#db
          .prepare("SELECT 1 AS present FROM sessions WHERE session_hash = ?")
          .bind(sessionHash)
          .first<{ present: number }>()) !== null
      );
    } catch {
      return false;
    }
  }

  async #activeSessionCount(tokenId: string, now: number): Promise<number> {
    const row = await this.#db
      .prepare(`
        SELECT COUNT(*) AS count
        FROM sessions
        WHERE token_id = ? AND expires_at > ?
      `)
      .bind(tokenId, now)
      .first<{ count: number }>();
    return row?.count ?? 0;
  }

  async #sessionCreateBucket(
    tokenId: string,
    windowStart: number,
  ): Promise<{ readonly count: number; readonly expires_at: number } | null> {
    return this.#db
      .prepare(`
        SELECT count, expires_at
        FROM rate_limit_buckets
        WHERE scope = 'session-create'
          AND scope_id = ?
          AND window_start = ?
      `)
      .bind(tokenId, windowStart)
      .first<{ count: number; expires_at: number }>();
  }

  async findSessionByHash(sessionHash: string): Promise<StoredSession | null> {
    const row = await this.#db
      .prepare(`
        SELECT
          s.session_hash,
          s.token_id,
          s.csrf_hash,
          s.created_at,
          s.expires_at,
          t.role AS token_role,
          t.expires_at AS token_expires_at,
          t.revoked_at AS token_revoked_at
        FROM sessions s
        JOIN tokens t ON t.id = s.token_id
        WHERE s.session_hash = ?
      `)
      .bind(sessionHash)
      .first<SessionRow>();
    return row === null
      ? null
      : {
          sessionHash: row.session_hash,
          tokenId: row.token_id,
          csrfHash: row.csrf_hash,
          createdAt: row.created_at,
          expiresAt: row.expires_at,
          tokenRole: row.token_role,
          tokenExpiresAt: row.token_expires_at,
          tokenRevokedAt: row.token_revoked_at,
        };
  }

  async deleteSessionByHash(sessionHash: string): Promise<void> {
    await this.#db.prepare("DELETE FROM sessions WHERE session_hash = ?").bind(sessionHash).run();
  }
}
