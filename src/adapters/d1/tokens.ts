import type { BootstrapInstallation, BootstrapStore } from "../../application/bootstrap";
import type {
  AuthorizationRepository,
  RepositoryAccessRecord,
  TokenRecord,
} from "../../application/tokens";
import type { Capability, CanonicalPath } from "../../domain/types";

interface TokenRow {
  readonly id: string;
  readonly label: string;
  readonly secret_hash: string;
  readonly role: string;
  readonly expires_at: number;
  readonly revoked_at: number | null;
}

interface RepositoryRow {
  readonly id: string;
  readonly slug: string;
  readonly visibility: "public" | "private";
  readonly status: "active" | "disabled" | "archived";
  readonly version_policy: "release" | "snapshot" | "mixed";
  readonly allow_redeploy: number;
  readonly revision: number;
}

interface ExistsRow {
  readonly present: number;
}

export class D1TokenRepository implements AuthorizationRepository, BootstrapStore {
  readonly #db: D1Database;

  constructor(db: D1Database) {
    this.#db = db;
  }

  async findTokenById(id: string): Promise<TokenRecord | null> {
    const row = await this.#db
      .prepare(`
        SELECT id, label, secret_hash, role, expires_at, revoked_at
        FROM tokens
        WHERE id = ?
      `)
      .bind(id)
      .first<TokenRow>();
    return row === null
      ? null
      : {
          id: row.id,
          label: row.label,
          secretHash: row.secret_hash,
          role: row.role,
          expiresAt: row.expires_at,
          revokedAt: row.revoked_at,
        };
  }

  async findRepositoryBySlug(slug: string): Promise<RepositoryAccessRecord | null> {
    const row = await this.#db
      .prepare(`
        SELECT id, slug, visibility, status, version_policy, allow_redeploy, revision
        FROM repositories
        WHERE slug = ?
      `)
      .bind(slug)
      .first<RepositoryRow>();
    return row === null
      ? null
      : {
          id: row.id,
          slug: row.slug,
          visibility: row.visibility,
          status: row.status,
          versionPolicy: row.version_policy,
          allowRedeploy: row.allow_redeploy === 1,
          revision: row.revision,
        };
  }

  async hasGrant(
    tokenId: string,
    repositoryId: string,
    path: CanonicalPath,
    capability: Capability,
  ): Promise<boolean> {
    const row = await this.#db
      .prepare(`
        SELECT 1 AS present
        FROM grants
        WHERE token_id = ?
          AND repository_id = ?
          AND capability = ?
          AND (
            prefix = ''
            OR ? = prefix
            OR substr(?, 1, length(prefix) + 1) = prefix || '/'
          )
        LIMIT 1
      `)
      .bind(tokenId, repositoryId, capability, path, path)
      .first<ExistsRow>();
    return row !== null;
  }

  async isInitialized(): Promise<boolean> {
    const row = await this.#db
      .prepare("SELECT 1 AS present FROM install_state WHERE id = 1")
      .first<ExistsRow>();
    return row !== null;
  }

  async install(input: BootstrapInstallation): Promise<void> {
    const statements: D1PreparedStatement[] = [
      this.#db
        .prepare("INSERT INTO install_state (id, initialized_at) VALUES (1, ?)")
        .bind(input.initializedAt),
    ];

    for (const repository of input.repositories) {
      statements.push(
        this.#db
          .prepare(`
            INSERT INTO repositories (
              id, slug, display_name, visibility, version_policy,
              allow_redeploy, status, revision, created_at, updated_at
            ) VALUES (?, ?, ?, 'private', ?, ?, 'active', 1, ?, ?)
          `)
          .bind(
            repository.id,
            repository.slug,
            repository.displayName,
            repository.versionPolicy,
            repository.allowRedeploy ? 1 : 0,
            input.initializedAt,
            input.initializedAt,
          ),
      );
    }

    statements.push(
      this.#db
        .prepare(`
          INSERT INTO tokens (
            id, label, secret_hash, role, expires_at, revoked_at, created_at
          ) VALUES (?, ?, ?, 'admin', ?, NULL, ?)
        `)
        .bind(
          input.adminToken.id,
          input.adminToken.label,
          input.adminToken.secretHash,
          input.adminToken.expiresAt,
          input.initializedAt,
        ),
    );

    for (const repository of input.repositories) {
      statements.push(
        this.#db
          .prepare(`
            INSERT INTO directories (
              repository_id, path, parent_path, name, created_at
            ) VALUES (?, '', NULL, '', ?)
          `)
          .bind(repository.id, input.initializedAt),
      );
    }

    statements.push(
      this.#db
        .prepare(`
          INSERT INTO audit_events (
            actor_id, repository_id, path, action, outcome, request_id, created_at
          ) VALUES (?, NULL, NULL, ?, ?, ?, ?)
        `)
        .bind(
          input.adminToken.id,
          input.audit.action,
          input.audit.outcome,
          input.audit.requestId,
          input.initializedAt,
        ),
    );

    await this.#db.batch(statements);
  }
}
