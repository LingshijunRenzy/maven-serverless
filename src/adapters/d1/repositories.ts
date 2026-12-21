import {
  type CreateRepositoryStoreInput,
  type FindVisibleRepositoryBySlugInput,
  type FindVisibleRepositoryInput,
  isRepositoryServiceError,
  type ListRepositoriesInput,
  type ListUploadRepositoriesInput,
  type RepositoryChanges,
  type RepositoryPage,
  type RepositoryRecord,
  RepositoryServiceError,
  type RepositoryStore,
  type UpdateRepositoryStoreInput,
  type UploadRepositoryStore,
} from "../../application/repositories";
import type { Principal } from "../../application/tokens";
import type { RepositoryStatus, RepositoryVisibility, VersionPolicy } from "../../domain/types";
import { D1CursorSigningKeyStore } from "./directories";
import { TransactionGuardBatch } from "./guards";

const CURSOR_VERSION = 1;
const MAX_CURSOR_LENGTH = 4_096;
const REPOSITORY_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/u;
const HMAC_ALGORITHM = { name: "HMAC", hash: "SHA-256" } as const;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

interface RepositoryRow {
  readonly id: string;
  readonly slug: string;
  readonly display_name: string;
  readonly visibility: RepositoryVisibility;
  readonly version_policy: VersionPolicy;
  readonly allow_redeploy: number;
  readonly status: RepositoryStatus;
  readonly revision: number;
  readonly created_at: number;
  readonly updated_at: number;
}

interface RepositoryCursor {
  readonly version: typeof CURSOR_VERSION;
  readonly viewer: string;
  readonly includeInactive: boolean;
  readonly slug: string;
  readonly id: string;
}

const REPOSITORY_COLUMNS = `
  id, slug, display_name, visibility, version_policy, allow_redeploy,
  status, revision, created_at, updated_at
`;

export class D1Repositories implements RepositoryStore, UploadRepositoryStore {
  readonly #db: D1Database;
  readonly #cursorKeys: D1CursorSigningKeyStore;

  constructor(db: D1Database) {
    this.#db = db;
    this.#cursorKeys = new D1CursorSigningKeyStore(db);
  }

  async listVisible(input: ListRepositoriesInput): Promise<RepositoryPage> {
    return this.#list(input, false);
  }

  async listUploadable(input: ListUploadRepositoriesInput): Promise<RepositoryPage> {
    return this.#list({ ...input, includeInactive: false }, true);
  }

  async canUploadUnder(input: {
    readonly principal: Principal;
    readonly repositoryId: string;
    readonly prefix: string;
  }): Promise<boolean> {
    try {
      const role = viewerRole(input.principal);
      if (role === "admin") {
        const row = await this.#db
          .prepare(`
            SELECT EXISTS (
              SELECT 1
              FROM repositories
              WHERE id = ? AND status = 'active'
            ) AS allowed
          `)
          .bind(input.repositoryId)
          .first<{ allowed: number }>();
        return row?.allowed === 1;
      }
      if (role !== "service") {
        return false;
      }

      const tokenId = input.principal.tokenId ?? "";
      const row = await this.#db
        .prepare(`
          SELECT EXISTS (
            SELECT 1
            FROM repositories r
            JOIN grants read_grant
              ON read_grant.repository_id = r.id
              AND read_grant.token_id = ?
              AND read_grant.capability = 'read'
            JOIN grants deploy_grant
              ON deploy_grant.repository_id = r.id
              AND deploy_grant.token_id = read_grant.token_id
              AND deploy_grant.capability = 'deploy'
            WHERE r.id = ?
              AND r.status = 'active'
              AND (
                read_grant.prefix = ''
                OR deploy_grant.prefix = ''
                OR read_grant.prefix = deploy_grant.prefix
                OR substr(
                  read_grant.prefix,
                  1,
                  length(deploy_grant.prefix) + 1
                ) = deploy_grant.prefix || '/'
                OR substr(
                  deploy_grant.prefix,
                  1,
                  length(read_grant.prefix) + 1
                ) = read_grant.prefix || '/'
              )
              AND (
                ? = ''
                OR read_grant.prefix = ''
                OR read_grant.prefix = ?
                OR substr(read_grant.prefix, 1, length(?) + 1) = ? || '/'
                OR substr(?, 1, length(read_grant.prefix) + 1) = read_grant.prefix || '/'
              )
              AND (
                ? = ''
                OR deploy_grant.prefix = ''
                OR deploy_grant.prefix = ?
                OR substr(deploy_grant.prefix, 1, length(?) + 1) = ? || '/'
                OR substr(?, 1, length(deploy_grant.prefix) + 1) = deploy_grant.prefix || '/'
              )
          ) AS allowed
        `)
        .bind(
          tokenId,
          input.repositoryId,
          input.prefix,
          input.prefix,
          input.prefix,
          input.prefix,
          input.prefix,
          input.prefix,
          input.prefix,
          input.prefix,
          input.prefix,
          input.prefix,
        )
        .first<{ allowed: number }>();
      return row?.allowed === 1;
    } catch (error) {
      rethrowRepositoryError(error);
    }
  }

  async #list(input: ListRepositoriesInput, requireUploadGrants: boolean): Promise<RepositoryPage> {
    try {
      const cursor =
        input.cursor === null ? null : await decodeRepositoryCursor(input.cursor, this.#cursorKeys);
      const cursorViewer = requireUploadGrants
        ? `${viewerKey(input.principal)}:upload`
        : viewerKey(input.principal);
      if (
        cursor !== null &&
        (cursor.viewer !== cursorViewer || cursor.includeInactive !== input.includeInactive)
      ) {
        throw new RepositoryServiceError("INVALID_CURSOR");
      }

      const role = viewerRole(input.principal);
      const tokenId = input.principal.tokenId ?? "";
      const visibilityPredicate = requireUploadGrants
        ? `status = 'active'
          AND (
            ? = 'admin'
            OR (
              ? = 'service'
              AND EXISTS (
                SELECT 1
                FROM grants read_grant
                JOIN grants deploy_grant
                  ON deploy_grant.token_id = read_grant.token_id
                  AND deploy_grant.repository_id = read_grant.repository_id
                WHERE read_grant.token_id = ?
                  AND read_grant.repository_id = repositories.id
                  AND read_grant.capability = 'read'
                  AND deploy_grant.capability = 'deploy'
                  AND (
                    read_grant.prefix = ''
                    OR deploy_grant.prefix = ''
                    OR read_grant.prefix = deploy_grant.prefix
                    OR substr(
                      read_grant.prefix,
                      1,
                      length(deploy_grant.prefix) + 1
                    ) = deploy_grant.prefix || '/'
                    OR substr(
                      deploy_grant.prefix,
                      1,
                      length(read_grant.prefix) + 1
                    ) = read_grant.prefix || '/'
                  )
              )
            )
          )`
        : `(
            (? = 'admin' AND (? = 1 OR status = 'active'))
            OR (
              ? = 'service'
              AND status = 'active'
              AND (
                visibility = 'public'
                OR EXISTS (
                  SELECT 1
                  FROM grants g
                  WHERE g.token_id = ?
                    AND g.repository_id = repositories.id
                    AND g.capability = 'read'
                )
              )
            )
            OR (
              ? = 'anonymous'
              AND status = 'active'
              AND visibility = 'public'
            )
          )`;
      const cursorClause =
        cursor === null
          ? ""
          : `AND (
              slug COLLATE BINARY > ? COLLATE BINARY
              OR (
                slug COLLATE BINARY = ? COLLATE BINARY
                AND id COLLATE BINARY > ? COLLATE BINARY
              )
            )`;
      const parameters: unknown[] = requireUploadGrants
        ? [role, role, tokenId]
        : [role, input.includeInactive ? 1 : 0, role, tokenId, role];
      if (cursor !== null) {
        parameters.push(cursor.slug, cursor.slug, cursor.id);
      }
      parameters.push(input.limit + 1);

      const result = await this.#db
        .prepare(`
          SELECT ${REPOSITORY_COLUMNS}
          FROM repositories
          WHERE ${visibilityPredicate}
          ${cursorClause}
          ORDER BY slug COLLATE BINARY, id COLLATE BINARY
          LIMIT ?
        `)
        .bind(...parameters)
        .all<RepositoryRow>();

      const visibleRows = result.results.slice(0, input.limit);
      const items = visibleRows.map(toRepositoryRecord);
      const last = visibleRows.at(-1);
      const nextCursor =
        result.results.length > input.limit && last !== undefined
          ? await encodeRepositoryCursor(
              {
                version: CURSOR_VERSION,
                viewer: cursorViewer,
                includeInactive: input.includeInactive,
                slug: last.slug,
                id: last.id,
              },
              this.#cursorKeys,
            )
          : null;
      return { items, nextCursor };
    } catch (error) {
      rethrowRepositoryError(error);
    }
  }

  async findVisibleById(input: FindVisibleRepositoryInput): Promise<RepositoryRecord | null> {
    try {
      const role = viewerRole(input.principal);
      const tokenId = input.principal.tokenId ?? "";
      const row = await this.#db
        .prepare(`
          SELECT ${REPOSITORY_COLUMNS}
          FROM repositories
          WHERE id = ?
            AND (
              ? = 'admin'
              OR (
                ? = 'service'
                AND status = 'active'
                AND (
                  visibility = 'public'
                  OR EXISTS (
                    SELECT 1
                    FROM grants g
                    WHERE g.token_id = ?
                      AND g.repository_id = repositories.id
                      AND g.capability = 'read'
                  )
                )
              )
              OR (
                ? = 'anonymous'
                AND status = 'active'
                AND visibility = 'public'
              )
            )
        `)
        .bind(input.id, role, role, tokenId, role)
        .first<RepositoryRow>();
      return row === null ? null : toRepositoryRecord(row);
    } catch (error) {
      rethrowRepositoryError(error);
    }
  }

  async findVisibleBySlug(
    input: FindVisibleRepositoryBySlugInput,
  ): Promise<RepositoryRecord | null> {
    try {
      const role = viewerRole(input.principal);
      const tokenId = input.principal.tokenId ?? "";
      const row = await this.#db
        .prepare(`
          SELECT ${REPOSITORY_COLUMNS}
          FROM repositories
          WHERE slug = ?
            AND (
              (? = 'admin' AND status = 'active')
              OR (
                ? = 'service'
                AND status = 'active'
                AND (
                  visibility = 'public'
                  OR EXISTS (
                    SELECT 1
                    FROM grants g
                    WHERE g.token_id = ?
                      AND g.repository_id = repositories.id
                      AND g.capability = 'read'
                  )
                )
              )
              OR (
                ? = 'anonymous'
                AND status = 'active'
                AND visibility = 'public'
              )
            )
          LIMIT 1
        `)
        .bind(input.slug, role, role, tokenId, role)
        .first<RepositoryRow>();
      return row === null ? null : toRepositoryRecord(row);
    } catch (error) {
      rethrowRepositoryError(error);
    }
  }

  async create(input: CreateRepositoryStoreInput): Promise<RepositoryRecord> {
    try {
      const guard = new TransactionGuardBatch(this.#db);
      guard.addGuard(
        "repository-actor-admin",
        `EXISTS (
          SELECT 1
          FROM tokens
          WHERE id = ?
            AND role = 'admin'
            AND revoked_at IS NULL
            AND expires_at > ?
        )`,
        [input.actorTokenId, input.repository.createdAt],
      );
      guard.add(
        this.#db
          .prepare(`
            INSERT INTO repositories (
              id, slug, display_name, visibility, version_policy,
              allow_redeploy, status, revision, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `)
          .bind(
            input.repository.id,
            input.repository.slug,
            input.repository.displayName,
            input.repository.visibility,
            input.repository.versionPolicy,
            input.repository.allowRedeploy ? 1 : 0,
            input.repository.status,
            input.repository.revision,
            input.repository.createdAt,
            input.repository.updatedAt,
          ),
      );
      guard.add(
        this.#db
          .prepare(`
            INSERT INTO directories (
              repository_id, path, parent_path, name, created_at
            ) VALUES (?, '', NULL, '', ?)
          `)
          .bind(input.repository.id, input.repository.createdAt),
      );
      guard.add(
        this.#db
          .prepare(`
            INSERT INTO audit_events (
              actor_id, repository_id, path, action, outcome, request_id, created_at
            ) VALUES (?, ?, NULL, 'repository.create', 'created', ?, ?)
          `)
          .bind(
            input.actorTokenId,
            input.repository.id,
            input.requestId,
            input.repository.createdAt,
          ),
      );
      await this.#db.batch([...guard.finish()]);
      return input.repository;
    } catch (error) {
      if (databaseMessage(error).includes("UNIQUE constraint failed: repositories.slug")) {
        throw new RepositoryServiceError("SLUG_CONFLICT");
      }
      if (isGuardFailure(error)) {
        const actorIsAdmin = await this.#isActiveAdmin(
          input.actorTokenId,
          input.repository.createdAt,
        );
        if (!actorIsAdmin) {
          throw new RepositoryServiceError("FORBIDDEN");
        }
      }
      rethrowRepositoryError(error);
    }
  }

  async update(input: UpdateRepositoryStoreInput): Promise<RepositoryRecord> {
    let current: RepositoryRecord | null;
    try {
      const row = await this.#db
        .prepare(`
          SELECT ${REPOSITORY_COLUMNS}
          FROM repositories
          WHERE id = ?
        `)
        .bind(input.id)
        .first<RepositoryRow>();
      current = row === null ? null : toRepositoryRecord(row);
    } catch (error) {
      rethrowRepositoryError(error);
    }
    if (current === null) {
      throw new RepositoryServiceError("NOT_FOUND");
    }
    if (current.revision !== input.expectedRevision) {
      throw new RepositoryServiceError("PRECONDITION_FAILED");
    }
    if (input.now < current.createdAt) {
      throw new RepositoryServiceError("DATABASE_ERROR");
    }

    const changes: Required<RepositoryChanges> = {
      displayName: input.changes.displayName ?? current.displayName,
      visibility: input.changes.visibility ?? current.visibility,
      versionPolicy: input.changes.versionPolicy ?? current.versionPolicy,
      allowRedeploy: input.changes.allowRedeploy ?? current.allowRedeploy,
      status: input.changes.status ?? current.status,
    };
    const nextRevision = current.revision + 1;
    const updated: RepositoryRecord = {
      ...current,
      ...changes,
      revision: nextRevision,
      updatedAt: input.now,
    };

    try {
      const guard = new TransactionGuardBatch(this.#db);
      guard.addGuard(
        "repository-actor-admin",
        `EXISTS (
          SELECT 1
          FROM tokens
          WHERE id = ?
            AND role = 'admin'
            AND revoked_at IS NULL
            AND expires_at > ?
        )`,
        [input.actorTokenId, input.now],
      );
      guard.addGuard(
        "repository-current-revision",
        `EXISTS (
          SELECT 1
          FROM repositories
          WHERE id = ? AND revision = ?
        )`,
        [input.id, input.expectedRevision],
      );
      guard.add(
        this.#db
          .prepare(`
            UPDATE repositories
            SET display_name = ?,
              visibility = ?,
              version_policy = ?,
              allow_redeploy = ?,
              status = ?,
              revision = revision + 1,
              updated_at = ?
            WHERE id = ? AND revision = ?
          `)
          .bind(
            changes.displayName,
            changes.visibility,
            changes.versionPolicy,
            changes.allowRedeploy ? 1 : 0,
            changes.status,
            input.now,
            input.id,
            input.expectedRevision,
          ),
      );
      guard.addGuard(
        "repository-revision-advanced",
        `EXISTS (
          SELECT 1
          FROM repositories
          WHERE id = ? AND revision = ?
        )`,
        [input.id, nextRevision],
      );
      guard.add(
        this.#db
          .prepare(`
            INSERT INTO audit_events (
              actor_id, repository_id, path, action, outcome, request_id, created_at
            ) VALUES (?, ?, NULL, 'repository.update', 'updated', ?, ?)
          `)
          .bind(input.actorTokenId, input.id, input.requestId, input.now),
      );
      await this.#db.batch([...guard.finish()]);
      return updated;
    } catch (error) {
      const classified = await this.#classifyUpdateFailure(error, input, current);
      if (classified !== null) {
        throw classified;
      }
      rethrowRepositoryError(error);
    }
  }

  async #classifyUpdateFailure(
    error: unknown,
    input: UpdateRepositoryStoreInput,
    snapshot: RepositoryRecord,
  ): Promise<RepositoryServiceError | null> {
    if (!isGuardFailure(error)) {
      return null;
    }
    try {
      const row = await this.#db
        .prepare(`
          SELECT ${REPOSITORY_COLUMNS}
          FROM repositories
          WHERE id = ?
        `)
        .bind(input.id)
        .first<RepositoryRow>();
      if (row === null) {
        return new RepositoryServiceError("NOT_FOUND");
      }
      const current = toRepositoryRecord(row);
      if (current.revision !== snapshot.revision) {
        return new RepositoryServiceError("PRECONDITION_FAILED");
      }
      if (!(await this.#isActiveAdmin(input.actorTokenId, input.now))) {
        return new RepositoryServiceError("FORBIDDEN");
      }
      return new RepositoryServiceError("DATABASE_ERROR");
    } catch {
      return new RepositoryServiceError("DATABASE_ERROR");
    }
  }

  async #isActiveAdmin(tokenId: string, now: number): Promise<boolean> {
    if (!Number.isSafeInteger(now) || now < 0) {
      return false;
    }
    const row = await this.#db
      .prepare(`
        SELECT 1 AS present
        FROM tokens
        WHERE id = ?
          AND role = 'admin'
          AND revoked_at IS NULL
          AND expires_at > ?
      `)
      .bind(tokenId, now)
      .first<{ present: number }>();
    return row !== null;
  }
}

function toRepositoryRecord(row: RepositoryRow): RepositoryRecord {
  if (row.allow_redeploy !== 0 && row.allow_redeploy !== 1) {
    throw new RepositoryServiceError("DATABASE_ERROR");
  }
  return {
    id: row.id,
    slug: row.slug,
    displayName: row.display_name,
    visibility: row.visibility,
    versionPolicy: row.version_policy,
    allowRedeploy: row.allow_redeploy === 1,
    status: row.status,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function viewerKey(principal: Principal): string {
  const role = viewerRole(principal);
  return role === "anonymous" ? role : `${role}:${principal.tokenId}`;
}

function viewerRole(principal: Principal): "anonymous" | "admin" | "service" {
  if (principal.kind === "anonymous") {
    return "anonymous";
  }
  return principal.kind === "admin" && principal.role === "admin" ? "admin" : "service";
}

async function encodeRepositoryCursor(
  cursor: RepositoryCursor,
  keyStore: D1CursorSigningKeyStore,
): Promise<string> {
  const payload = textEncoder.encode(JSON.stringify(cursor));
  if (payload.byteLength === 0 || payload.byteLength > 2_048) {
    throw new RepositoryServiceError("INVALID_CURSOR");
  }
  const signature = new Uint8Array(
    await crypto.subtle.sign("HMAC", await importHmacKey(await keyStore.ensure()), payload),
  );
  const encoded = `${bytesToBase64Url(payload)}.${bytesToBase64Url(signature)}`;
  if (encoded.length > MAX_CURSOR_LENGTH) {
    throw new RepositoryServiceError("INVALID_CURSOR");
  }
  return encoded;
}

async function decodeRepositoryCursor(
  cursor: string,
  keyStore: D1CursorSigningKeyStore,
): Promise<RepositoryCursor> {
  if (cursor.length === 0 || cursor.length > MAX_CURSOR_LENGTH) {
    throw new RepositoryServiceError("INVALID_CURSOR");
  }
  const parts = cursor.split(".");
  const encodedPayload = parts[0];
  const encodedSignature = parts[1];
  if (parts.length !== 2 || encodedPayload === undefined || encodedSignature === undefined) {
    throw new RepositoryServiceError("INVALID_CURSOR");
  }
  let payload: Uint8Array;
  let signature: Uint8Array;
  try {
    payload = base64UrlToBytes(encodedPayload);
    signature = base64UrlToBytes(encodedSignature);
  } catch {
    throw new RepositoryServiceError("INVALID_CURSOR");
  }

  let key: Uint8Array | null;
  try {
    key = await keyStore.load();
  } catch (error) {
    rethrowRepositoryError(error);
  }
  if (
    key === null ||
    payload.byteLength === 0 ||
    payload.byteLength > 2_048 ||
    signature.byteLength !== 32
  ) {
    throw new RepositoryServiceError("INVALID_CURSOR");
  }

  try {
    const verified = await crypto.subtle.verify(
      "HMAC",
      await importHmacKey(key),
      signature,
      payload,
    );
    if (!verified) {
      throw new RepositoryServiceError("INVALID_CURSOR");
    }
    const parsed: unknown = JSON.parse(textDecoder.decode(payload));
    if (!isRepositoryCursor(parsed)) {
      throw new RepositoryServiceError("INVALID_CURSOR");
    }
    return parsed;
  } catch (error) {
    if (isRepositoryServiceError(error)) {
      throw error;
    }
    throw new RepositoryServiceError("INVALID_CURSOR");
  }
}

async function importHmacKey(key: Uint8Array): Promise<CryptoKey> {
  if (key.byteLength !== 32) {
    throw new RepositoryServiceError("INVALID_CURSOR");
  }
  return crypto.subtle.importKey("raw", key, HMAC_ALGORITHM, false, ["sign", "verify"]);
}

function isRepositoryCursor(value: unknown): value is RepositoryCursor {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Partial<Record<keyof RepositoryCursor, unknown>>;
  return (
    Object.keys(value).length === 5 &&
    candidate.version === CURSOR_VERSION &&
    typeof candidate.viewer === "string" &&
    candidate.viewer.length <= 256 &&
    typeof candidate.includeInactive === "boolean" &&
    typeof candidate.slug === "string" &&
    SLUG_PATTERN.test(candidate.slug) &&
    typeof candidate.id === "string" &&
    REPOSITORY_ID_PATTERN.test(candidate.id)
  );
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function base64UrlToBytes(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) {
    throw new RepositoryServiceError("INVALID_CURSOR");
  }
  const padding = "=".repeat((4 - (value.length % 4)) % 4);
  const binary = atob(value.replaceAll("-", "+").replaceAll("_", "/") + padding);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function databaseMessage(error: unknown): string {
  if (typeof error !== "object" || error === null || !("message" in error)) {
    return "";
  }
  const message = (error as { readonly message?: unknown }).message;
  return typeof message === "string" ? message : "";
}

function isGuardFailure(error: unknown): boolean {
  const message = databaseMessage(error);
  return (
    message.includes("CHECK constraint failed") &&
    (message.includes("ok = 1") || message.includes("transaction_guards"))
  );
}

function rethrowRepositoryError(error: unknown): never {
  if (isRepositoryServiceError(error)) {
    throw error;
  }
  throw new RepositoryServiceError("DATABASE_ERROR");
}
