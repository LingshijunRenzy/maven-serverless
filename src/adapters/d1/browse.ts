import { type AuditCursorCodec, InvalidAuditCursorError } from "../../application/audit";
import type {
  AuthorizedFileLookup,
  BrowseRepositoryPort,
  VisibleFileInfo,
} from "../../application/browse";
import type { EntryPage, TokenRole } from "../../domain/publication";
import type { CanonicalPath } from "../../domain/types";
import {
  D1CursorSigningKeyStore,
  type DirectoryCursorKeyStore,
  decodeSignedCursorPayload,
  encodeSignedDirectoryCursorPayload,
} from "./directories";
import { CatalogError, invalidArgument } from "./errors";

export const BROWSE_CURSOR_ORDER = "name-binary-kind-binary-path-binary-v1" as const;
export const AUDIT_CURSOR_ORDER = "audit-id-desc-v1" as const;

const BROWSE_CURSOR_VERSION = 2;
const AUDIT_CURSOR_VERSION = 1;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

export interface BrowseCursorState {
  readonly version: typeof BROWSE_CURSOR_VERSION;
  readonly repositoryId: string;
  readonly prefix: string;
  readonly viewer: string;
  readonly order: typeof BROWSE_CURSOR_ORDER;
  readonly name: string;
  readonly kind: "directory" | "file";
  readonly path: string;
}

export interface BrowseCursorCodec {
  encode(state: BrowseCursorState): Promise<string>;
  decode(cursor: string): Promise<BrowseCursorState>;
}

export class D1BrowseCursorCodec implements BrowseCursorCodec {
  readonly #keyStore: DirectoryCursorKeyStore;

  constructor(keyStore: DirectoryCursorKeyStore) {
    this.#keyStore = keyStore;
  }

  async encode(state: BrowseCursorState): Promise<string> {
    if (!isBrowseCursorState(state)) {
      throw new CatalogError("INVALID_CURSOR");
    }
    return encodeSignedDirectoryCursorPayload(
      textEncoder.encode(JSON.stringify(state)),
      await this.#keyStore.ensure(),
    );
  }

  async decode(cursor: string): Promise<BrowseCursorState> {
    const key = await this.#keyStore.load();
    if (key === null) {
      throw new CatalogError("INVALID_CURSOR");
    }
    const payload = await decodeSignedCursorPayload(cursor, key);
    try {
      const parsed: unknown = JSON.parse(textDecoder.decode(payload));
      if (!isBrowseCursorState(parsed)) {
        throw new CatalogError("INVALID_CURSOR");
      }
      return parsed;
    } catch (error) {
      if (error instanceof CatalogError) {
        throw error;
      }
      throw new CatalogError("INVALID_CURSOR");
    }
  }
}

interface AuditCursorState {
  readonly version: typeof AUDIT_CURSOR_VERSION;
  readonly order: typeof AUDIT_CURSOR_ORDER;
  readonly beforeId: number;
}

export class HmacAuditCursorCodec implements AuditCursorCodec {
  readonly #keyStore: DirectoryCursorKeyStore;

  constructor(keyStore: DirectoryCursorKeyStore) {
    this.#keyStore = keyStore;
  }

  async encode(beforeId: number): Promise<string> {
    if (!Number.isSafeInteger(beforeId) || beforeId < 1) {
      throw new InvalidAuditCursorError();
    }
    const state: AuditCursorState = {
      version: AUDIT_CURSOR_VERSION,
      order: AUDIT_CURSOR_ORDER,
      beforeId,
    };
    return encodeSignedDirectoryCursorPayload(
      textEncoder.encode(JSON.stringify(state)),
      await this.#keyStore.ensure(),
    );
  }

  async decode(cursor: string): Promise<number> {
    const key = await this.#keyStore.load();
    if (key === null) {
      throw new InvalidAuditCursorError();
    }
    try {
      const parsed: unknown = JSON.parse(
        textDecoder.decode(await decodeSignedCursorPayload(cursor, key)),
      );
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        (parsed as Partial<AuditCursorState>).version !== AUDIT_CURSOR_VERSION ||
        (parsed as Partial<AuditCursorState>).order !== AUDIT_CURSOR_ORDER ||
        !Number.isSafeInteger((parsed as Partial<AuditCursorState>).beforeId) ||
        ((parsed as Partial<AuditCursorState>).beforeId ?? 0) < 1
      ) {
        throw new InvalidAuditCursorError();
      }
      return (parsed as AuditCursorState).beforeId;
    } catch (error) {
      if (error instanceof InvalidAuditCursorError) {
        throw error;
      }
      throw new InvalidAuditCursorError();
    }
  }
}

function isBrowseCursorState(value: unknown): value is BrowseCursorState {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Partial<Record<keyof BrowseCursorState, unknown>>;
  return (
    candidate.version === BROWSE_CURSOR_VERSION &&
    candidate.order === BROWSE_CURSOR_ORDER &&
    typeof candidate.repositoryId === "string" &&
    candidate.repositoryId.length >= 16 &&
    candidate.repositoryId.length <= 128 &&
    typeof candidate.prefix === "string" &&
    textEncoder.encode(candidate.prefix).byteLength <= 1_024 &&
    typeof candidate.viewer === "string" &&
    /^(?:anonymous|admin:t_[A-Za-z0-9_-]{16}|service:t_[A-Za-z0-9_-]{16})$/u.test(
      candidate.viewer,
    ) &&
    typeof candidate.name === "string" &&
    candidate.name.length > 0 &&
    !candidate.name.includes("/") &&
    candidate.name !== "." &&
    candidate.name !== ".." &&
    textEncoder.encode(candidate.name).byteLength <= 255 &&
    (candidate.kind === "directory" || candidate.kind === "file") &&
    typeof candidate.path === "string" &&
    candidate.path.length > 0 &&
    textEncoder.encode(candidate.path).byteLength <= 1_024 &&
    candidate.path ===
      (candidate.prefix === "" ? candidate.name : `${candidate.prefix}/${candidate.name}`)
  );
}

interface BrowseRow {
  readonly kind: "directory" | "file";
  readonly name: string;
  readonly path: string;
  readonly size: number | null;
  readonly etag: string | null;
  readonly md5: string | null;
  readonly sha1: string | null;
  readonly sha256: string | null;
  readonly sha512: string | null;
  readonly content_type: string | null;
  readonly committed_at: number | null;
  readonly revision: number | null;
}

function browseViewerKey(actorTokenId: string | null, actorRole: TokenRole | null): string {
  return actorRole === null ? "anonymous" : `${actorRole}:${actorTokenId}`;
}

function viewerPredicate(alias: "d" | "f"): string {
  return `AND (
    (v.kind = 'anonymous' AND r.visibility = 'public')
    OR (
      v.kind IN ('admin', 'service')
      AND EXISTS (
        SELECT 1
        FROM tokens t
        WHERE t.id = v.token_id
          AND t.role = v.kind
          AND t.revoked_at IS NULL
          AND t.expires_at > v.checked_at
      )
      AND (
        v.kind = 'admin'
        OR EXISTS (
          SELECT 1
          FROM grants g
          WHERE g.token_id = v.token_id
            AND g.repository_id = r.id
            AND g.capability = 'read'
            AND (
              g.prefix = ''
              OR ${alias}.path COLLATE BINARY = g.prefix COLLATE BINARY
              OR substr(${alias}.path, 1, length(g.prefix) + 1) =
                g.prefix COLLATE BINARY || '/'
              ${
                alias === "d"
                  ? `OR substr(g.prefix, 1, length(${alias}.path) + 1) =
                ${alias}.path COLLATE BINARY || '/'`
                  : ""
              }
            )
        )
      )
    )
  )`;
}

function validateProjectionIdentity(
  actorTokenId: string | null,
  actorRole: TokenRole | null,
): void {
  const valid =
    (actorRole === null && actorTokenId === null) ||
    ((actorRole === "admin" || actorRole === "service") && actorTokenId !== null);
  if (!valid) {
    invalidArgument();
  }
}

export class D1Browse implements BrowseRepositoryPort {
  readonly #db: D1Database;
  readonly #cursorCodec: BrowseCursorCodec;
  readonly #now: () => number;

  constructor(
    db: D1Database,
    cursorCodec: BrowseCursorCodec = new D1BrowseCursorCodec(new D1CursorSigningKeyStore(db)),
    now: () => number = Date.now,
  ) {
    this.#db = db;
    this.#cursorCodec = cursorCodec;
    this.#now = now;
  }

  async listVisibleEntries(input: {
    readonly actorTokenId: string | null;
    readonly actorRole: TokenRole | null;
    readonly repositoryId: string;
    readonly prefix: CanonicalPath;
    readonly cursor: string | null;
    readonly limit: number;
  }): Promise<EntryPage> {
    validateProjectionIdentity(input.actorTokenId, input.actorRole);
    if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 100) {
      invalidArgument();
    }
    const now = this.#now();
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new CatalogError("DATABASE_ERROR");
    }
    const viewer = browseViewerKey(input.actorTokenId, input.actorRole);
    const cursor = input.cursor === null ? null : await this.#cursorCodec.decode(input.cursor);
    if (
      cursor !== null &&
      (cursor.repositoryId !== input.repositoryId ||
        cursor.prefix !== input.prefix ||
        cursor.viewer !== viewer)
    ) {
      throw new CatalogError("INVALID_CURSOR");
    }

    const directoryParameters: unknown[] = [input.repositoryId, input.prefix];
    const fileParameters: unknown[] = [input.repositoryId, input.prefix];
    const cursorClause =
      cursor === null
        ? ""
        : `WHERE (
            name COLLATE BINARY > ? COLLATE BINARY
            OR (
              name COLLATE BINARY = ? COLLATE BINARY
              AND kind COLLATE BINARY > ? COLLATE BINARY
            )
            OR (
              name COLLATE BINARY = ? COLLATE BINARY
              AND kind COLLATE BINARY = ? COLLATE BINARY
              AND path COLLATE BINARY > ? COLLATE BINARY
            )
          )`;
    const cursorParameters =
      cursor === null
        ? []
        : [cursor.name, cursor.name, cursor.kind, cursor.name, cursor.kind, cursor.path];

    const result = await this.#db
      .prepare(`
        WITH viewer(kind, token_id, checked_at) AS (
          SELECT ?, ?, ?
        )
        SELECT
          kind, name, path, size, etag,
          md5, sha1, sha256, sha512, content_type, committed_at, revision
        FROM (
          SELECT
            'directory' AS kind,
            d.name,
            d.path,
            NULL AS size,
            NULL AS etag,
            NULL AS md5,
            NULL AS sha1,
            NULL AS sha256,
            NULL AS sha512,
            NULL AS content_type,
            NULL AS committed_at,
            NULL AS revision
          FROM directories d
          JOIN repositories r ON r.id = d.repository_id
          CROSS JOIN viewer v
          WHERE d.repository_id = ?
            AND d.parent_path = ?
            AND d.path <> ''
            AND r.status = 'active'
            ${viewerPredicate("d")}
          UNION ALL
          SELECT
            'file' AS kind,
            f.name,
            f.path,
            f.size,
            '"' || f.sha256 || '"' AS etag,
            f.md5,
            f.sha1,
            f.sha256,
            f.sha512,
            f.content_type,
            f.committed_at,
            f.revision
          FROM files f
          JOIN repositories r ON r.id = f.repository_id
          CROSS JOIN viewer v
          WHERE f.repository_id = ?
            AND f.parent_path = ?
            AND r.status = 'active'
            ${viewerPredicate("f")}
        ) AS entries
        ${cursorClause}
        ORDER BY name COLLATE BINARY, kind COLLATE BINARY, path COLLATE BINARY
        LIMIT ?
      `)
      .bind(
        input.actorRole ?? "anonymous",
        input.actorTokenId,
        now,
        ...directoryParameters,
        ...fileParameters,
        ...cursorParameters,
        input.limit + 1,
      )
      .all<BrowseRow>();

    const visible = result.results.slice(0, input.limit);
    const hasMore = result.results.length > input.limit;
    const items = visible.map((row) => {
      if (row.kind === "directory") {
        return {
          kind: "directory" as const,
          name: row.name,
          path: row.path as CanonicalPath,
        };
      }
      if (row.size === null || row.etag === null) {
        throw new CatalogError("DATABASE_ERROR");
      }
      return {
        kind: "file" as const,
        name: row.name,
        path: row.path as CanonicalPath,
        size: row.size,
        etag: row.etag,
      };
    });
    const last = visible.at(-1);
    const nextCursor =
      hasMore && last !== undefined
        ? await this.#cursorCodec.encode({
            version: BROWSE_CURSOR_VERSION,
            repositoryId: input.repositoryId,
            prefix: input.prefix,
            viewer,
            order: BROWSE_CURSOR_ORDER,
            name: last.name,
            kind: last.kind,
            path: last.path,
          })
        : null;
    return { items, nextCursor };
  }

  async findVisibleFile(input: AuthorizedFileLookup): Promise<VisibleFileInfo | null> {
    validateProjectionIdentity(input.actorTokenId, input.actorRole);
    if (input.path === "") {
      invalidArgument();
    }
    const now = this.#now();
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new CatalogError("DATABASE_ERROR");
    }
    const row = await this.#db
      .prepare(`
        WITH viewer(kind, token_id, checked_at) AS (
          SELECT ?, ?, ?
        )
        SELECT
          'file' AS kind,
          f.name,
          f.path,
          f.size,
          '"' || f.sha256 || '"' AS etag,
          f.md5,
          f.sha1,
          f.sha256,
          f.sha512,
          f.content_type,
          f.committed_at,
          f.revision
        FROM files f
        JOIN repositories r ON r.id = f.repository_id
        CROSS JOIN viewer v
        WHERE f.repository_id = ?
          AND f.path = ?
          AND r.status = 'active'
          ${viewerPredicate("f")}
        LIMIT 1
      `)
      .bind(input.actorRole ?? "anonymous", input.actorTokenId, now, input.repositoryId, input.path)
      .first<BrowseRow>();
    if (row === null) {
      return null;
    }
    if (
      row.kind !== "file" ||
      row.size === null ||
      row.etag === null ||
      row.md5 === null ||
      row.sha1 === null ||
      row.sha256 === null ||
      row.sha512 === null ||
      row.content_type === null ||
      row.committed_at === null ||
      row.revision === null
    ) {
      throw new CatalogError("DATABASE_ERROR");
    }
    return {
      kind: "file",
      name: row.name,
      path: row.path as CanonicalPath,
      size: row.size,
      etag: row.etag,
      digests: {
        md5: row.md5,
        sha1: row.sha1,
        sha256: row.sha256,
        sha512: row.sha512,
      },
      contentType: row.content_type,
      committedAt: row.committed_at,
      revision: row.revision,
    };
  }
}
