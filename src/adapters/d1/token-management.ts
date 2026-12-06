import {
  type ManagedTokenGrant,
  type StoredManagedToken,
  TokenManagementError,
  type TokenManagementStore,
  type TokenRevokeInput,
  type TokenWriteInput,
  PERMANENT_TOKEN_EXPIRY,
} from "../../application/token-management";
import type { TokenRole } from "../../application/tokens";
import { parseDecodedLogicalPath, rootCanonicalPath } from "../../domain/path";
import type { CanonicalPath, Capability } from "../../domain/types";
import { TransactionGuardBatch } from "./guards";

interface TokenRow {
  readonly token_id: string;
  readonly tag: string;
  readonly role: string;
  readonly expires_at: number;
  readonly revoked_at: number | null;
  readonly created_at: number;
}

interface GrantRow {
  readonly token_id: string;
  readonly repository_id: string;
  readonly prefix: string;
  readonly capability: string;
}

interface ExistsRow {
  readonly present: number;
}

interface CountRow {
  readonly count: number;
}

function isTokenRole(value: string): value is TokenRole {
  return value === "admin" || value === "service";
}

function isCapability(value: string): value is Capability {
  return value === "read" || value === "deploy" || value === "delete";
}

function storageUnavailable(): never {
  throw new TokenManagementError("STORAGE_UNAVAILABLE");
}

function canonicalGrantPrefix(value: string): CanonicalPath {
  try {
    return value === "" ? rootCanonicalPath() : parseDecodedLogicalPath(value);
  } catch {
    return storageUnavailable();
  }
}

function cloneGrant(grant: ManagedTokenGrant): ManagedTokenGrant {
  return {
    repositoryId: grant.repositoryId,
    prefix: grant.prefix,
    capability: grant.capability,
  };
}

export class D1TokenManagementStore implements TokenManagementStore {
  readonly #db: D1Database;

  constructor(db: D1Database) {
    this.#db = db;
  }

  async listTokens(): Promise<readonly StoredManagedToken[]> {
    try {
      const [tokenRows, grantRows] = await Promise.all([
        this.#db
          .prepare(`
            SELECT
              id AS token_id,
              label AS tag,
              role,
              expires_at,
              revoked_at,
              created_at
            FROM tokens
            ORDER BY created_at DESC, id COLLATE BINARY ASC
          `)
          .all<TokenRow>(),
        this.#db
          .prepare(`
            SELECT token_id, repository_id, prefix, capability
            FROM grants
            ORDER BY
              token_id COLLATE BINARY ASC,
              repository_id COLLATE BINARY ASC,
              prefix COLLATE BINARY ASC,
              capability COLLATE BINARY ASC
          `)
          .all<GrantRow>(),
      ]);

      const grantsByToken = new Map<string, ManagedTokenGrant[]>();
      for (const row of grantRows.results) {
        if (!isCapability(row.capability)) {
          storageUnavailable();
        }
        const grants = grantsByToken.get(row.token_id) ?? [];
        grants.push({
          repositoryId: row.repository_id,
          prefix: canonicalGrantPrefix(row.prefix),
          capability: row.capability,
        });
        grantsByToken.set(row.token_id, grants);
      }

      return tokenRows.results.map((row) => {
        if (!isTokenRole(row.role)) {
          storageUnavailable();
        }
        return {
          tokenId: row.token_id,
          tag: row.tag,
          role: row.role,
          expiresAt: row.expires_at === PERMANENT_TOKEN_EXPIRY ? null : row.expires_at,
          revokedAt: row.revoked_at,
          createdAt: row.created_at,
          grants: (grantsByToken.get(row.token_id) ?? []).map(cloneGrant),
        };
      });
    } catch (error) {
      if (error instanceof TokenManagementError) {
        throw error;
      }
      throw new TokenManagementError("STORAGE_UNAVAILABLE");
    }
  }

  async createToken(input: TokenWriteInput): Promise<void> {
    const repositoryIds = Array.from(new Set(input.grants.map((grant) => grant.repositoryId)));
    const guards = new TransactionGuardBatch(this.#db).addGuard(
      "token-actor-active-admin",
      `EXISTS (
        SELECT 1 FROM tokens
        WHERE id = ?
          AND role = 'admin'
          AND revoked_at IS NULL
          AND expires_at > ?
      )`,
      [input.actorTokenId, input.createdAt],
    );

    if (repositoryIds.length > 0) {
      const placeholders = repositoryIds.map(() => "?").join(", ");
      guards.addGuard(
        "token-grant-repositories-exist",
        `(SELECT COUNT(*) FROM repositories WHERE id IN (${placeholders})) = ?`,
        [...repositoryIds, repositoryIds.length],
      );
    }

    guards
      .add(
        this.#db
          .prepare(`
            INSERT INTO tokens (
              id, label, secret_hash, role, expires_at, revoked_at, created_at
            ) VALUES (?, ?, ?, ?, ?, NULL, ?)
          `)
          .bind(
            input.tokenId,
            input.tag,
            input.secretHash,
            input.role,
            input.expiresAt ?? PERMANENT_TOKEN_EXPIRY,
            input.createdAt,
          ),
      )
      .add(
        this.#db
          .prepare(`
            INSERT INTO audit_events (
              actor_id, repository_id, path, action, outcome, request_id, created_at
            ) VALUES (?, NULL, NULL, 'token.issue', 'created', ?, ?)
          `)
          .bind(input.actorTokenId, input.requestId, input.createdAt),
      );

    for (const grant of input.grants) {
      guards.add(
        this.#db
          .prepare(`
            INSERT INTO grants (
              token_id, repository_id, prefix, capability, created_at
            ) VALUES (?, ?, ?, ?, ?)
          `)
          .bind(input.tokenId, grant.repositoryId, grant.prefix, grant.capability, input.createdAt),
      );
    }

    try {
      await this.#db.batch([...guards.finish()]);
    } catch {
      throw await this.#diagnoseIssueFailure(input, repositoryIds);
    }
  }

  async revokeToken(input: TokenRevokeInput): Promise<void> {
    const guards = new TransactionGuardBatch(this.#db)
      .addGuard(
        "token-revoke-actor-active-admin",
        `EXISTS (
          SELECT 1 FROM tokens
          WHERE id = ?
            AND role = 'admin'
            AND revoked_at IS NULL
            AND expires_at > ?
        )`,
        [input.actorTokenId, input.revokedAt],
      )
      .addGuard("token-revoke-target-exists", "EXISTS (SELECT 1 FROM tokens WHERE id = ?)", [
        input.tokenId,
      ])
      .addGuard(
        "token-revoke-not-last-admin",
        `NOT EXISTS (
          SELECT 1 FROM tokens
          WHERE id = ?
            AND role = 'admin'
            AND revoked_at IS NULL
            AND expires_at > ?
        )
        OR EXISTS (
          SELECT 1 FROM tokens
          WHERE id <> ?
            AND role = 'admin'
            AND revoked_at IS NULL
            AND expires_at > ?
        )`,
        [input.tokenId, input.revokedAt, input.tokenId, input.revokedAt],
      )
      .add(
        this.#db
          .prepare(`
            INSERT INTO audit_events (
              actor_id, repository_id, path, action, outcome, request_id, created_at
            )
            SELECT ?, NULL, NULL, 'token.revoke', 'revoked', ?, ?
            FROM tokens
            WHERE id = ? AND revoked_at IS NULL
          `)
          .bind(input.actorTokenId, input.requestId, input.revokedAt, input.tokenId),
      )
      .add(
        this.#db
          .prepare(`
            UPDATE tokens
            SET revoked_at = COALESCE(revoked_at, ?)
            WHERE id = ?
          `)
          .bind(input.revokedAt, input.tokenId),
      )
      .add(this.#db.prepare("DELETE FROM sessions WHERE token_id = ?").bind(input.tokenId));

    try {
      await this.#db.batch([...guards.finish()]);
    } catch {
      throw await this.#diagnoseRevokeFailure(input);
    }
  }

  async #diagnoseIssueFailure(
    input: TokenWriteInput,
    repositoryIds: readonly string[],
  ): Promise<TokenManagementError> {
    try {
      const actor = await this.#db
        .prepare(`
          SELECT 1 AS present
          FROM tokens
          WHERE id = ?
            AND role = 'admin'
            AND revoked_at IS NULL
            AND expires_at > ?
        `)
        .bind(input.actorTokenId, input.createdAt)
        .first<ExistsRow>();
      if (actor === null) {
        return new TokenManagementError("ACTOR_NOT_AUTHORIZED");
      }

      const existing = await this.#db
        .prepare("SELECT 1 AS present FROM tokens WHERE id = ?")
        .bind(input.tokenId)
        .first<ExistsRow>();
      if (existing !== null) {
        return new TokenManagementError("TOKEN_ID_TAKEN");
      }

      if (repositoryIds.length > 0) {
        const placeholders = repositoryIds.map(() => "?").join(", ");
        const repositories = await this.#db
          .prepare(`
            SELECT COUNT(*) AS count
            FROM repositories
            WHERE id IN (${placeholders})
          `)
          .bind(...repositoryIds)
          .first<CountRow>();
        if (repositories?.count !== repositoryIds.length) {
          return new TokenManagementError("INVALID_GRANT_REPOSITORY");
        }
      }
    } catch {
      return new TokenManagementError("STORAGE_UNAVAILABLE");
    }
    return new TokenManagementError("STORAGE_UNAVAILABLE");
  }

  async #diagnoseRevokeFailure(input: TokenRevokeInput): Promise<TokenManagementError> {
    try {
      const actor = await this.#db
        .prepare(`
          SELECT 1 AS present
          FROM tokens
          WHERE id = ?
            AND role = 'admin'
            AND revoked_at IS NULL
            AND expires_at > ?
        `)
        .bind(input.actorTokenId, input.revokedAt)
        .first<ExistsRow>();
      if (actor === null) {
        return new TokenManagementError("ACTOR_NOT_AUTHORIZED");
      }

      const target = await this.#db
        .prepare("SELECT 1 AS present FROM tokens WHERE id = ?")
        .bind(input.tokenId)
        .first<ExistsRow>();
      if (target === null) {
        return new TokenManagementError("TOKEN_NOT_FOUND");
      }

      const targetAdmin = await this.#db
        .prepare(`
          SELECT 1 AS present
          FROM tokens
          WHERE id = ?
            AND role = 'admin'
            AND revoked_at IS NULL
            AND expires_at > ?
        `)
        .bind(input.tokenId, input.revokedAt)
        .first<ExistsRow>();
      if (targetAdmin !== null) {
        const otherAdmin = await this.#db
          .prepare(`
            SELECT 1 AS present
            FROM tokens
            WHERE id <> ?
              AND role = 'admin'
              AND revoked_at IS NULL
              AND expires_at > ?
            LIMIT 1
          `)
          .bind(input.tokenId, input.revokedAt)
          .first<ExistsRow>();
        if (otherAdmin === null) {
          return new TokenManagementError("LAST_ADMIN");
        }
      }
    } catch {
      return new TokenManagementError("STORAGE_UNAVAILABLE");
    }
    return new TokenManagementError("STORAGE_UNAVAILABLE");
  }
}
