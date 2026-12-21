import { type AuditCursorCodec, InvalidAuditCursorError } from "../../application/audit";
import type {
  AuthorizedFileLookup,
  BrowseRepositoryPort,
  VisibleFileInfo,
} from "../../application/browse";
import { directoryEtag, type EntryPage, type TokenRole } from "../../domain/publication";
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

type ViewerProjection =
  | { readonly kind: "anonymous" }
  | { readonly kind: "admin" }
  | { readonly kind: "service"; readonly grants: readonly string[] };

interface ViewerPredicate {
  readonly sql: string;
  readonly bindings: readonly string[];
}

function covers(prefix: string, path: string): boolean {
  return prefix === "" || path === prefix || path.startsWith(`${prefix}/`);
}

function viewerPredicate(
  alias: "d" | "f",
  listingPrefix: string,
  projection: ViewerProjection,
): ViewerPredicate {
  if (projection.kind === "anonymous") {
    return { sql: "r.visibility = 'public'", bindings: [] };
  }
  if (projection.kind === "admin") {
    return { sql: "1 = 1", bindings: [] };
  }

  const branches: string[] = [];
  const bindings: string[] = [];
  for (const grant of projection.grants) {
    if (covers(grant, listingPrefix)) {
      return { sql: "1 = 1", bindings: [] };
    }
    if (!covers(listingPrefix, grant)) {
      continue;
    }
    const remainder = listingPrefix === "" ? grant : grant.slice(listingPrefix.length + 1);
    const child = remainder.split("/", 1)[0];
    if (child === undefined || child === "") {
      continue;
    }
    branches.push(`${alias}.path = ? COLLATE BINARY`);
    bindings.push(
      alias === "d" ? (listingPrefix === "" ? child : `${listingPrefix}/${child}`) : grant,
    );
  }
  return {
    sql: branches.length === 0 ? "0 = 1" : `(${branches.join(" OR ")})`,
    bindings,
  };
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

  async #viewerProjection(input: {
    readonly actorTokenId: string | null;
    readonly actorRole: TokenRole | null;
    readonly repositoryId: string;
    readonly now: number;
  }): Promise<ViewerProjection | null> {
    if (input.actorRole === null) {
      return { kind: "anonymous" };
    }
    const token = await this.#db
      .prepare(`
        SELECT role
        FROM tokens
        WHERE id = ?
          AND role = ?
          AND revoked_at IS NULL
          AND expires_at > ?
        LIMIT 1
      `)
      .bind(input.actorTokenId, input.actorRole, input.now)
      .first<{ role: TokenRole }>();
    if (token === null || token.role !== input.actorRole) {
      return null;
    }
    if (input.actorRole === "admin") {
      return { kind: "admin" };
    }
    const grants = await this.#db
      .prepare(`
        SELECT prefix
        FROM grants
        WHERE token_id = ?
          AND repository_id = ?
          AND capability = 'read'
        ORDER BY prefix COLLATE BINARY
      `)
      .bind(input.actorTokenId, input.repositoryId)
      .all<{ prefix: string }>();
    return {
      kind: "service",
      grants: grants.results.map(({ prefix }) => prefix),
    };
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
    const projection = await this.#viewerProjection({
      actorTokenId: input.actorTokenId,
      actorRole: input.actorRole,
      repositoryId: input.repositoryId,
      now,
    });
    if (projection === null || (projection.kind === "service" && projection.grants.length === 0)) {
      return { items: [], nextCursor: null };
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
    const directoryCursorParameters = [cursor?.name ?? "", cursor?.path ?? ""];
    const fileCursorParameters = [cursor?.name ?? "", cursor?.kind === "file" ? cursor.path : ""];
    const directoryViewer = viewerPredicate("d", input.prefix, projection);
    const fileViewer = viewerPredicate("f", input.prefix, projection);

    const result = await this.#db
      .prepare(`
        WITH directories_page AS (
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
            d.created_at AS committed_at,
            d.revision AS revision
          FROM directories d
          JOIN repositories r ON r.id = d.repository_id
          WHERE d.repository_id = ?
            AND d.parent_path = ?
            AND d.path <> ''
            AND r.status = 'active'
            AND ${directoryViewer.sql}
            AND d.name COLLATE BINARY > ? COLLATE BINARY
            AND d.path COLLATE BINARY <> ? COLLATE BINARY
          ORDER BY d.name COLLATE BINARY, 'directory' COLLATE BINARY, d.path COLLATE BINARY
          LIMIT ?
        ),
        files_page AS (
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
          WHERE f.repository_id = ?
            AND f.parent_path = ?
            AND r.status = 'active'
            AND ${fileViewer.sql}
            AND f.name COLLATE BINARY >= ? COLLATE BINARY
            AND f.path COLLATE BINARY <> ? COLLATE BINARY
          ORDER BY f.name COLLATE BINARY, 'file' COLLATE BINARY, f.path COLLATE BINARY
          LIMIT ?
        )
        SELECT
          kind, name, path, size, etag,
          md5, sha1, sha256, sha512, content_type, committed_at, revision
        FROM (
          SELECT * FROM directories_page
          UNION ALL
          SELECT * FROM files_page
        ) AS entries
        ORDER BY name COLLATE BINARY, kind COLLATE BINARY, path COLLATE BINARY
        LIMIT ?
      `)
      .bind(
        ...directoryParameters,
        ...directoryViewer.bindings,
        ...directoryCursorParameters,
        input.limit + 1,
        ...fileParameters,
        ...fileViewer.bindings,
        ...fileCursorParameters,
        input.limit + 1,
        input.limit + 1,
      )
      .all<BrowseRow>();

    const visible = result.results.slice(0, input.limit);
    const hasMore = result.results.length > input.limit;
    const items = visible.map((row) => {
      if (row.committed_at === null) {
        throw new CatalogError("DATABASE_ERROR");
      }
      if (row.kind === "directory") {
        if (row.revision === null) {
          throw new CatalogError("DATABASE_ERROR");
        }
        return {
          kind: "directory" as const,
          name: row.name,
          path: row.path as CanonicalPath,
          etag: directoryEtag(row.revision, row.committed_at),
          updatedAt: row.committed_at,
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
        updatedAt: row.committed_at,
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
    const projection = await this.#viewerProjection({
      actorTokenId: input.actorTokenId,
      actorRole: input.actorRole,
      repositoryId: input.repositoryId,
      now,
    });
    if (projection === null || (projection.kind === "service" && projection.grants.length === 0)) {
      return null;
    }
    const viewer = viewerPredicate("f", input.path, projection);
    const row = await this.#db
      .prepare(`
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
        WHERE f.repository_id = ?
          AND f.path = ?
          AND r.status = 'active'
          AND ${viewer.sql}
        LIMIT 1
      `)
      .bind(input.repositoryId, input.path, ...viewer.bindings)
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
