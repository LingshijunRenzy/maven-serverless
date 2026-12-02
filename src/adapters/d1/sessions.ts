import type {
  NewSession,
  SessionRepository,
  SessionTokenRecord,
  StoredSession,
} from "../../application/session";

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

  async insertSession(session: NewSession): Promise<void> {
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
