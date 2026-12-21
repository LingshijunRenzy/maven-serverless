import {
  type DeleteAuthorizationInput,
  type DeleteCommitInput,
  type DeleteResult,
  DeleteServiceError,
} from "../../application/delete";
import type { PublishedFile, RepositorySnapshot } from "../../domain/publication";
import type { CanonicalPath, Capability } from "../../domain/types";
import { readClock } from "./clock";
import { TransactionGuardBatch } from "./guards";
import {
  type PublishSnapshotRow,
  type PublishedFileRow,
  toPublishedFile,
  toPublishOutcome,
} from "./model";
import { type ParsedIfMatch, parseIfMatch } from "./write-conditions";

export interface D1DeleteOptions {
  readonly now?: () => number;
}

export interface DeletePathsAuthorizationInput {
  readonly actorTokenId: string;
  readonly actorRole: "admin" | "service";
  readonly repositoryId: string;
  readonly paths: readonly CanonicalPath[];
}

interface TokenRow {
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

interface GrantRow {
  readonly present: number;
}

function repositoryFromRow(row: RepositoryRow): RepositorySnapshot {
  return {
    id: row.id,
    slug: row.slug,
    visibility: row.visibility,
    versionPolicy: row.version_policy,
    allowRedeploy: row.allow_redeploy === 1,
    status: row.status,
    revision: row.revision,
  };
}

function containsCapability(capabilities: readonly Capability[], capability: Capability): boolean {
  return capabilities.includes(capability);
}

function fileMatchesExpected(actual: PublishedFile | null, expected: PublishedFile): boolean {
  return (
    actual !== null &&
    actual.repositoryId === expected.repositoryId &&
    actual.path === expected.path &&
    actual.uploadId === expected.uploadId &&
    actual.objectKey === expected.objectKey &&
    actual.size === expected.size &&
    actual.digests.sha256 === expected.digests.sha256 &&
    actual.revision === expected.revision
  );
}

function ifMatchGuardSql(ifMatch: ParsedIfMatch): string {
  switch (ifMatch.kind) {
    case "none":
      return "1";
    case "any":
      return `EXISTS (
        SELECT 1 FROM files
        WHERE repository_id = ? AND path = ?
      )`;
    case "strong":
      return `EXISTS (
        SELECT 1 FROM files
        WHERE repository_id = ? AND path = ? AND sha256 = ?
      )`;
  }
}

function ifMatchGuardParameters(
  repositoryId: string,
  path: CanonicalPath,
  ifMatch: ParsedIfMatch,
): readonly unknown[] {
  switch (ifMatch.kind) {
    case "none":
      return [];
    case "any":
      return [repositoryId, path];
    case "strong":
      return [repositoryId, path, ifMatch.tag];
  }
}

export class D1Delete {
  readonly #db: D1Database;
  readonly #now: () => number;

  constructor(db: D1Database, options: D1DeleteOptions = {}) {
    this.#db = db;
    this.#now = options.now ?? Date.now;
  }

  async authorize(input: DeleteAuthorizationInput): Promise<RepositorySnapshot> {
    if (
      (input.actorRole !== "admin" && input.actorRole !== "service") ||
      input.requiredCapabilities.length < 1 ||
      input.requiredCapabilities.length > 2 ||
      new Set(input.requiredCapabilities).size !== input.requiredCapabilities.length ||
      input.requiredCapabilities.some(
        (capability) => capability !== "read" && capability !== "delete",
      )
    ) {
      throw new DeleteServiceError("INVALID_INPUT");
    }

    try {
      const now = readClock(this.#now);
      const token = await this.#token(input.actorTokenId);
      if (
        token === null ||
        token.role !== input.actorRole ||
        token.revoked_at !== null ||
        token.expires_at <= now
      ) {
        throw new DeleteServiceError("TOKEN_INVALID");
      }
      const repository = await this.#repository(input.repositoryId);
      if (repository === null || repository.status !== "active") {
        throw new DeleteServiceError("NOT_FOUND");
      }
      if (token.role !== "admin") {
        for (const capability of input.requiredCapabilities) {
          if (
            !(await this.#hasGrant(input.actorTokenId, input.repositoryId, input.path, capability))
          ) {
            throw new DeleteServiceError("FORBIDDEN");
          }
        }
      }
      return repositoryFromRow(repository);
    } catch (error) {
      if (error instanceof DeleteServiceError) {
        throw error;
      }
      throw new DeleteServiceError("DATABASE_ERROR");
    }
  }

  async authorizePaths(input: DeletePathsAuthorizationInput): Promise<ReadonlySet<CanonicalPath>> {
    if (
      (input.actorRole !== "admin" && input.actorRole !== "service") ||
      !Array.isArray(input.paths)
    ) {
      throw new DeleteServiceError("INVALID_INPUT");
    }
    if (input.paths.length === 0) {
      return new Set<CanonicalPath>();
    }

    try {
      const now = readClock(this.#now);
      const token = await this.#token(input.actorTokenId);
      if (
        token === null ||
        token.role !== input.actorRole ||
        token.revoked_at !== null ||
        token.expires_at <= now
      ) {
        throw new DeleteServiceError("TOKEN_INVALID");
      }
      const repository = await this.#repository(input.repositoryId);
      if (repository === null || repository.status !== "active") {
        throw new DeleteServiceError("NOT_FOUND");
      }
      if (token.role === "admin") {
        return new Set(input.paths);
      }

      const grants = await this.#db
        .prepare(`
          SELECT prefix, capability
          FROM grants
          WHERE token_id = ?
            AND repository_id = ?
            AND capability IN ('read', 'delete')
        `)
        .bind(input.actorTokenId, input.repositoryId)
        .all<{ readonly prefix: string; readonly capability: string }>();
      const readPrefixes = grants.results
        .filter((grant) => grant.capability === "read")
        .map((grant) => grant.prefix);
      const deletePrefixes = grants.results
        .filter((grant) => grant.capability === "delete")
        .map((grant) => grant.prefix);
      const coversPath = (prefixes: readonly string[], path: CanonicalPath): boolean =>
        prefixes.some(
          (prefix) => prefix === "" || path === prefix || path.startsWith(`${prefix}/`),
        );

      const eligible = new Set<CanonicalPath>();
      for (const path of input.paths) {
        if (coversPath(readPrefixes, path) && coversPath(deletePrefixes, path)) {
          eligible.add(path);
        }
      }
      return eligible;
    } catch (error) {
      if (error instanceof DeleteServiceError) {
        throw error;
      }
      throw new DeleteServiceError("DATABASE_ERROR");
    }
  }

  async findFile(repositoryId: string, path: CanonicalPath): Promise<PublishedFile | null> {
    try {
      const row = await this.#db
        .prepare(`
          SELECT repository_id, path, parent_path, name, upload_id, object_key,
            size, md5, sha1, sha256, sha512, content_type, committed_at, revision
          FROM files
          WHERE repository_id = ? AND path = ?
        `)
        .bind(repositoryId, path)
        .first<PublishedFileRow>();
      return row === null ? null : toPublishedFile(row);
    } catch {
      throw new DeleteServiceError("DATABASE_ERROR");
    }
  }

  async findRetiredFile(
    repositoryId: string,
    path: CanonicalPath,
    sha256: string,
  ): Promise<PublishedFile | null> {
    if (!/^[0-9a-f]{64}$/u.test(sha256)) {
      return null;
    }
    try {
      const row = await this.#db
        .prepare(`
          SELECT outcome, outcome_path, outcome_upload_id, outcome_object_key,
            outcome_size, outcome_md5, outcome_sha1, outcome_sha256, outcome_sha512,
            outcome_content_type, outcome_committed_at, outcome_revision
          FROM upload_operations AS o
          WHERE o.repository_id = ?
            AND o.path = ?
            AND o.outcome_path = ?
            AND o.state = 'retired'
            AND o.outcome IS NOT NULL
            AND o.outcome_sha256 = ?
            AND NOT EXISTS (
              SELECT 1 FROM files f
              WHERE f.repository_id = o.repository_id AND f.path = o.path
            )
          ORDER BY o.retired_at DESC, o.created_at DESC, o.id DESC
          LIMIT 1
        `)
        .bind(repositoryId, path, path, sha256)
        .first<PublishSnapshotRow>();
      return row === null ? null : toPublishOutcome(row, repositoryId).file;
    } catch {
      throw new DeleteServiceError("DATABASE_ERROR");
    }
  }

  async deleteFile(input: DeleteCommitInput): Promise<DeleteResult> {
    const expected = input.expectedFile;
    if (
      (input.actorRole !== "admin" && input.actorRole !== "service") ||
      input.requiredCapabilities.length < 1 ||
      input.requiredCapabilities.length > 2 ||
      new Set(input.requiredCapabilities).size !== input.requiredCapabilities.length ||
      input.requiredCapabilities.some(
        (capability) => capability !== "read" && capability !== "delete",
      ) ||
      expected.repositoryId !== input.repository.id
    ) {
      throw new DeleteServiceError("INVALID_INPUT");
    }
    let now: number;
    let parsedIfMatch: ParsedIfMatch;
    try {
      now = readClock(this.#now);
      parsedIfMatch = parseIfMatch({ ifMatch: input.ifMatch, createOnly: false });
    } catch {
      throw new DeleteServiceError("INVALID_INPUT");
    }
    const guards = new TransactionGuardBatch(this.#db)
      .addGuard(
        "actor-token-current",
        `EXISTS (
          SELECT 1 FROM tokens
          WHERE id = ? AND role = ? AND revoked_at IS NULL AND expires_at > ?
        )`,
        [input.actorTokenId, input.actorRole, now],
      )
      .addGuard(
        "actor-delete-grant",
        `EXISTS (
          SELECT 1
          FROM tokens t
          WHERE t.id = ?
            AND (
              t.role = 'admin'
              OR EXISTS (
                SELECT 1 FROM grants g
                WHERE g.token_id = t.id
                  AND g.repository_id = ?
                  AND g.capability = 'delete'
                  AND (
                    g.prefix = ''
                    OR ? = g.prefix
                    OR substr(?, 1, length(g.prefix) + 1) = g.prefix || '/'
                  )
              )
            )
        )`,
        [input.actorTokenId, input.repository.id, expected.path, expected.path],
      );

    if (containsCapability(input.requiredCapabilities, "read")) {
      guards.addGuard(
        "actor-read-grant",
        `EXISTS (
          SELECT 1
          FROM tokens t
          WHERE t.id = ?
            AND (
              t.role = 'admin'
              OR EXISTS (
                SELECT 1 FROM grants g
                WHERE g.token_id = t.id
                  AND g.repository_id = ?
                  AND g.capability = 'read'
                  AND (
                    g.prefix = ''
                    OR ? = g.prefix
                    OR substr(?, 1, length(g.prefix) + 1) = g.prefix || '/'
                  )
              )
            )
        )`,
        [input.actorTokenId, input.repository.id, expected.path, expected.path],
      );
    }

    guards
      .addGuard(
        "repository-current",
        `EXISTS (
          SELECT 1 FROM repositories
          WHERE id = ? AND status = 'active' AND revision = ?
        )`,
        [input.repository.id, input.repository.revision],
      )
      .addGuard(
        "file-current",
        `EXISTS (
          SELECT 1 FROM files
          WHERE repository_id = ? AND path = ? AND upload_id = ?
            AND object_key = ? AND size = ? AND sha256 = ? AND revision = ?
        )`,
        [
          expected.repositoryId,
          expected.path,
          expected.uploadId,
          expected.objectKey,
          expected.size,
          expected.digests.sha256,
          expected.revision,
        ],
      )
      .addGuard(
        "operation-current-published",
        `EXISTS (
          SELECT 1
          FROM files f
          JOIN upload_operations o ON o.id = f.upload_id
          WHERE f.repository_id = ? AND f.path = ? AND f.upload_id = ?
            AND o.state = 'published' AND o.outcome IS NOT NULL
        )`,
        [expected.repositoryId, expected.path, expected.uploadId],
      )
      .addGuard(
        "if-match-condition",
        ifMatchGuardSql(parsedIfMatch),
        ifMatchGuardParameters(expected.repositoryId, expected.path, parsedIfMatch),
      )
      .add(
        this.#db
          .prepare(`
            UPDATE upload_operations
            SET state = 'retired', retired_at = ?
            WHERE id = ? AND state = 'published' AND outcome IS NOT NULL
          `)
          .bind(now, expected.uploadId),
      )
      .addGuard(
        "operation-retired",
        `EXISTS (
          SELECT 1 FROM upload_operations
          WHERE id = ? AND state = 'retired' AND retired_at = ?
        )`,
        [expected.uploadId, now],
      )
      .add(
        this.#db
          .prepare(`
            DELETE FROM files
            WHERE repository_id = ? AND path = ? AND upload_id = ?
          `)
          .bind(expected.repositoryId, expected.path, expected.uploadId),
      )
      .addGuard(
        "file-removed",
        `NOT EXISTS (
          SELECT 1 FROM files
          WHERE repository_id = ? AND path = ? AND upload_id = ?
        )`,
        [expected.repositoryId, expected.path, expected.uploadId],
      )
      .add(
        this.#db
          .prepare(`
            INSERT INTO audit_events (
              actor_id, repository_id, path, action, outcome, request_id, created_at
            ) VALUES (?, ?, ?, 'delete', 'deleted', ?, ?)
          `)
          .bind(input.actorTokenId, expected.repositoryId, expected.path, input.requestId, now),
      );

    try {
      await this.#db.batch([...guards.finish()]);
      return { kind: "deleted", file: expected };
    } catch (error) {
      throw await this.#diagnoseDeleteFailure(error, input, now);
    }
  }

  async #diagnoseDeleteFailure(
    error: unknown,
    input: DeleteCommitInput,
    now: number,
  ): Promise<DeleteServiceError> {
    if (error instanceof DeleteServiceError) {
      return error;
    }
    try {
      const token = await this.#token(input.actorTokenId);
      if (
        token === null ||
        token.role !== input.actorRole ||
        token.revoked_at !== null ||
        token.expires_at <= now
      ) {
        return new DeleteServiceError("TOKEN_INVALID");
      }
      const repository = await this.#repository(input.repository.id);
      if (repository === null || repository.status !== "active") {
        return new DeleteServiceError("NOT_FOUND");
      }
      if (repository.revision !== input.repository.revision) {
        return new DeleteServiceError("REPOSITORY_REVISION_MISMATCH");
      }
      if (token.role !== "admin") {
        for (const capability of input.requiredCapabilities) {
          if (
            !(await this.#hasGrant(
              input.actorTokenId,
              input.repository.id,
              input.expectedFile.path,
              capability,
            ))
          ) {
            return new DeleteServiceError("FORBIDDEN");
          }
        }
      }
      const current = await this.findFile(input.repository.id, input.expectedFile.path);
      if (!fileMatchesExpected(current, input.expectedFile)) {
        return new DeleteServiceError("PRECONDITION_FAILED");
      }
      return new DeleteServiceError("DATABASE_ERROR");
    } catch {
      return new DeleteServiceError("DATABASE_ERROR");
    }
  }

  async #token(id: string): Promise<TokenRow | null> {
    return this.#db
      .prepare("SELECT role, expires_at, revoked_at FROM tokens WHERE id = ?")
      .bind(id)
      .first<TokenRow>();
  }

  async #repository(id: string): Promise<RepositoryRow | null> {
    return this.#db
      .prepare(`
        SELECT id, slug, visibility, status, version_policy, allow_redeploy, revision
        FROM repositories
        WHERE id = ?
      `)
      .bind(id)
      .first<RepositoryRow>();
  }

  async #hasGrant(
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
      .first<GrantRow>();
    return row !== null;
  }
}
