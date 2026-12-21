import { type CatalogEntry, directoryEtag, type EntryPage } from "../../domain/publication";
import type { CanonicalPath } from "../../domain/types";
import { CatalogError, invalidArgument } from "./errors";

const DEFAULT_PAGE_LIMIT = 50;
const MAX_PAGE_LIMIT = 100;
const CURSOR_VERSION = 1;
const MAX_CURSOR_PAYLOAD_BYTES = 4_096;

export interface ListDirectoryInput {
  readonly repositoryId: string;
  readonly parentPath: CanonicalPath;
  readonly cursor: string | null;
  readonly limit?: number;
}

export interface DirectoryCursorState {
  readonly version: typeof CURSOR_VERSION;
  readonly repositoryId: string;
  readonly parentPath: string;
  readonly name: string;
  readonly kind: "directory" | "file";
  readonly path: string;
}

export interface DirectoryCursorCodec {
  encode(state: DirectoryCursorState): Promise<string>;
  decode(cursor: string): Promise<DirectoryCursorState>;
}

export interface DirectoryCursorKeyStore {
  load(): Promise<Uint8Array | null>;
  ensure(): Promise<Uint8Array>;
}

interface DirectoryRow {
  readonly kind: "directory" | "file";
  readonly name: string;
  readonly path: string;
  readonly size: number | null;
  readonly etag: string | null;
  readonly revision: number | null;
  readonly updated_at: number;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const HMAC_ALGORITHM = { name: "HMAC", hash: "SHA-256" } as const;
const MAX_SIGNED_CURSOR_LENGTH = 8_192;
const SIGNATURE_BYTES = 32;

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function base64UrlToBytes(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) {
    throw new CatalogError("INVALID_CURSOR");
  }
  const padding = "=".repeat((4 - (value.length % 4)) % 4);
  const binary = atob(value.replaceAll("-", "+").replaceAll("_", "/") + padding);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function keyFromHex(value: string): Uint8Array {
  if (!/^[0-9a-f]{64}$/iu.test(value)) {
    throw new CatalogError("DATABASE_ERROR");
  }
  return Uint8Array.from(value.match(/.{2}/gu) ?? [], (pair) => Number.parseInt(pair, 16));
}

export class D1CursorSigningKeyStore implements DirectoryCursorKeyStore {
  readonly #db: D1Database;

  constructor(db: D1Database) {
    this.#db = db;
  }

  async load(): Promise<Uint8Array | null> {
    const row = await this.#db
      .prepare("SELECT hex(key) AS key_hex FROM cursor_signing_keys WHERE id = 1")
      .first<{ key_hex: string }>();
    return row === null ? null : keyFromHex(row.key_hex);
  }

  async ensure(): Promise<Uint8Array> {
    const existing = await this.load();
    if (existing !== null) {
      return existing;
    }

    const generated = crypto.getRandomValues(new Uint8Array(32));
    await this.#db
      .prepare(`
        INSERT INTO cursor_signing_keys (id, key, created_at)
        VALUES (1, ?, ?)
        ON CONFLICT(id) DO NOTHING
      `)
      .bind(generated, Date.now())
      .run();
    const persisted = await this.load();
    if (persisted === null) {
      throw new CatalogError("DATABASE_ERROR");
    }
    return persisted;
  }
}

async function importHmacKey(key: Uint8Array): Promise<CryptoKey> {
  if (key.byteLength !== 32) {
    throw new CatalogError("INVALID_CURSOR");
  }
  return crypto.subtle.importKey("raw", key, HMAC_ALGORITHM, false, ["sign", "verify"]);
}

export async function encodeSignedDirectoryCursorPayload(
  payload: Uint8Array,
  key: Uint8Array,
): Promise<string> {
  if (payload.byteLength === 0 || payload.byteLength > MAX_CURSOR_PAYLOAD_BYTES) {
    throw new CatalogError("INVALID_CURSOR");
  }
  const signature = new Uint8Array(
    await crypto.subtle.sign("HMAC", await importHmacKey(key), payload),
  );
  return `${bytesToBase64Url(payload)}.${bytesToBase64Url(signature)}`;
}

export async function decodeSignedCursorPayload(
  cursor: string,
  key: Uint8Array,
): Promise<Uint8Array> {
  if (cursor.length === 0 || cursor.length > MAX_SIGNED_CURSOR_LENGTH) {
    throw new CatalogError("INVALID_CURSOR");
  }
  const parts = cursor.split(".");
  const encodedPayload = parts[0];
  const encodedSignature = parts[1];
  if (parts.length !== 2 || encodedPayload === undefined || encodedSignature === undefined) {
    throw new CatalogError("INVALID_CURSOR");
  }

  try {
    const payload = base64UrlToBytes(encodedPayload);
    const signature = base64UrlToBytes(encodedSignature);
    if (
      payload.byteLength === 0 ||
      payload.byteLength > MAX_CURSOR_PAYLOAD_BYTES ||
      signature.byteLength !== SIGNATURE_BYTES
    ) {
      throw new CatalogError("INVALID_CURSOR");
    }
    const verified = await crypto.subtle.verify(
      "HMAC",
      await importHmacKey(key),
      signature,
      payload,
    );
    if (!verified) {
      throw new CatalogError("INVALID_CURSOR");
    }
    return payload;
  } catch (error) {
    if (error instanceof CatalogError) {
      throw error;
    }
    throw new CatalogError("INVALID_CURSOR");
  }
}

export class HmacDirectoryCursorCodec implements DirectoryCursorCodec {
  readonly #keyStore: DirectoryCursorKeyStore;

  constructor(keyStore: DirectoryCursorKeyStore) {
    this.#keyStore = keyStore;
  }

  async encode(state: DirectoryCursorState): Promise<string> {
    if (!isCursorState(state)) {
      throw new CatalogError("INVALID_CURSOR");
    }
    return encodeSignedDirectoryCursorPayload(
      textEncoder.encode(JSON.stringify(state)),
      await this.#keyStore.ensure(),
    );
  }

  async decode(cursor: string): Promise<DirectoryCursorState> {
    const key = await this.#keyStore.load();
    if (key === null) {
      throw new CatalogError("INVALID_CURSOR");
    }
    const payload = await decodeSignedCursorPayload(cursor, key);
    try {
      const parsed: unknown = JSON.parse(textDecoder.decode(payload));
      if (!isCursorState(parsed)) {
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

function isCursorState(value: unknown): value is DirectoryCursorState {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Partial<Record<keyof DirectoryCursorState, unknown>>;
  return (
    candidate.version === CURSOR_VERSION &&
    typeof candidate.repositoryId === "string" &&
    candidate.repositoryId.length <= 128 &&
    typeof candidate.parentPath === "string" &&
    textEncoder.encode(candidate.parentPath).byteLength <= 1_024 &&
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
      (candidate.parentPath === "" ? candidate.name : `${candidate.parentPath}/${candidate.name}`)
  );
}

export class D1Directories {
  readonly #db: D1Database;
  readonly #cursorCodec: DirectoryCursorCodec;

  constructor(
    db: D1Database,
    cursorCodec: DirectoryCursorCodec = new HmacDirectoryCursorCodec(
      new D1CursorSigningKeyStore(db),
    ),
  ) {
    this.#db = db;
    this.#cursorCodec = cursorCodec;
  }

  async listPage(input: ListDirectoryInput): Promise<EntryPage> {
    const limit = input.limit ?? DEFAULT_PAGE_LIMIT;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_LIMIT) {
      invalidArgument();
    }
    const cursor = input.cursor === null ? null : await this.#cursorCodec.decode(input.cursor);
    if (
      cursor !== null &&
      (cursor.repositoryId !== input.repositoryId || cursor.parentPath !== input.parentPath)
    ) {
      throw new CatalogError("INVALID_CURSOR");
    }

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
    const parameters: unknown[] = [
      input.repositoryId,
      input.parentPath,
      input.repositoryId,
      input.parentPath,
    ];
    if (cursor !== null) {
      parameters.push(cursor.name, cursor.name, cursor.kind, cursor.name, cursor.kind, cursor.path);
    }
    parameters.push(limit + 1);

    const result = await this.#db
      .prepare(`
      SELECT kind, name, path, size, etag, revision, updated_at
      FROM (
        SELECT
          'directory' AS kind,
          name,
          path,
          NULL AS size,
          NULL AS etag,
          revision,
          created_at AS updated_at
        FROM directories
        WHERE repository_id = ? AND parent_path = ? AND path <> ''
        UNION ALL
        SELECT
          'file' AS kind,
          name,
          path,
          size,
          '"' || sha256 || '"' AS etag,
          NULL AS revision,
          committed_at AS updated_at
        FROM files
        WHERE repository_id = ? AND parent_path = ?
      ) AS entries
      ${cursorClause}
      ORDER BY name COLLATE BINARY, kind COLLATE BINARY, path COLLATE BINARY
      LIMIT ?
    `)
      .bind(...parameters)
      .all<DirectoryRow>();

    const visible = result.results.slice(0, limit);
    const hasMore = result.results.length > limit;
    const items: CatalogEntry[] = visible.map((row) => {
      if (row.kind === "directory") {
        if (row.revision === null) {
          throw new CatalogError("DATABASE_ERROR");
        }
        return {
          kind: "directory",
          name: row.name,
          path: row.path as CanonicalPath,
          etag: directoryEtag(row.revision, row.updated_at),
          updatedAt: row.updated_at,
        };
      }
      if (row.size === null || row.etag === null) {
        throw new CatalogError("DATABASE_ERROR");
      }
      return {
        kind: "file",
        name: row.name,
        path: row.path as CanonicalPath,
        size: row.size,
        etag: row.etag,
        updatedAt: row.updated_at,
      };
    });

    const last = visible.at(-1);
    const nextCursor =
      hasMore && last !== undefined
        ? await this.#cursorCodec.encode({
            version: CURSOR_VERSION,
            repositoryId: input.repositoryId,
            parentPath: input.parentPath,
            name: last.name,
            kind: last.kind,
            path: last.path,
          })
        : null;

    return { items, nextCursor };
  }
}
