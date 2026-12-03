import { D1Browse, D1BrowseCursorCodec } from "../../../src/adapters/d1/browse";
import type { DirectoryCursorKeyStore } from "../../../src/adapters/d1/directories";
import type { TokenRole } from "../../../src/domain/publication";

export const INVENTORY_NOW = 1_800_000_000_000;
export const INVENTORY_TOKEN_EXPIRES_AT = INVENTORY_NOW + 86_400_000;
export const INVENTORY_PAGE_LIMIT = 100;
export const INVENTORY_SEED_BATCH_ROWS = 500;
export const LONG_PREFIX = [
  `long-${"a".repeat(220)}`,
  "b".repeat(220),
  "c".repeat(220),
  "inventory",
].join("/");

const FILE_TRIGGER_NAMES = [
  "files_reject_directory_or_file_kind_conflict_insert",
  "files_reject_directory_or_file_kind_conflict_update",
] as const;

const FILE_TRIGGER_DDL = [
  `
    CREATE TRIGGER files_reject_directory_or_file_kind_conflict_insert
    BEFORE INSERT ON files
    WHEN
      EXISTS (
        SELECT 1
        FROM directories
        WHERE repository_id = NEW.repository_id
          AND path <> ''
          AND (
            path = NEW.path
            OR substr(path, 1, length(NEW.path) + 1) = NEW.path || '/'
          )
      )
      OR EXISTS (
        SELECT 1
        FROM files
        WHERE repository_id = NEW.repository_id
          AND path <> NEW.path
          AND (
            substr(NEW.path, 1, length(path) + 1) = path || '/'
            OR substr(path, 1, length(NEW.path) + 1) = NEW.path || '/'
          )
      )
    BEGIN
      SELECT RAISE(ABORT, 'file-directory kind conflict');
    END
  `,
  `
    CREATE TRIGGER files_reject_directory_or_file_kind_conflict_update
    BEFORE UPDATE OF repository_id, path, parent_path, name ON files
    WHEN
      EXISTS (
        SELECT 1
        FROM directories
        WHERE repository_id = NEW.repository_id
          AND path <> ''
          AND (
            path = NEW.path
            OR substr(path, 1, length(NEW.path) + 1) = NEW.path || '/'
          )
      )
      OR EXISTS (
        SELECT 1
        FROM files
        WHERE repository_id = NEW.repository_id
          AND path <> NEW.path
          AND upload_id <> NEW.upload_id
          AND (
            substr(NEW.path, 1, length(path) + 1) = path || '/'
            OR substr(path, 1, length(NEW.path) + 1) = NEW.path || '/'
          )
      )
    BEGIN
      SELECT RAISE(ABORT, 'file-directory kind conflict');
    END
  `,
] as const;

export interface InventoryViewer {
  readonly actorTokenId: string | null;
  readonly actorRole: TokenRole | null;
}

export interface InventoryRepositoryFixture {
  readonly repositoryId: string;
  readonly size: number;
  readonly prefix: typeof LONG_PREFIX;
  readonly admin: InventoryViewer;
  readonly longReader: InventoryViewer;
  readonly exactReader: InventoryViewer;
  readonly nearMissReader: InventoryViewer;
}

export interface InventoryFixture {
  readonly repositories: ReadonlyMap<number, InventoryRepositoryFixture>;
  readonly seed: InventorySeedSummary;
}

export interface InventorySeedSummary {
  readonly rows: number;
  readonly batches: number;
  readonly elapsedMs: number;
}

export interface RecordedQuery {
  readonly sql: string;
  readonly bindings: readonly unknown[];
  readonly meta: D1Result<unknown>["meta"];
}

export interface RecordingD1 {
  readonly database: D1Database;
  readonly queries: RecordedQuery[];
  clear(): void;
}

export interface QueryPlanRow {
  readonly id: number;
  readonly parent: number;
  readonly notused: number;
  readonly detail: string;
}

interface RawPreparedStatement {
  readonly sql: string;
  readonly bindings: readonly unknown[];
  readonly statement: D1PreparedStatement;
}

function wrapPreparedStatement(
  prepared: RawPreparedStatement,
  queries: RecordedQuery[],
): D1PreparedStatement {
  return new Proxy(prepared.statement, {
    get(target, property, receiver) {
      if (property === "bind") {
        return (...bindings: unknown[]): D1PreparedStatement =>
          wrapPreparedStatement(
            {
              sql: prepared.sql,
              bindings,
              statement: target.bind(...bindings),
            },
            queries,
          );
      }
      if (property === "all") {
        return async (): Promise<D1Result<Record<string, unknown>>> => {
          const result = await target.all<Record<string, unknown>>();
          queries.push({
            sql: prepared.sql,
            bindings: prepared.bindings,
            meta: result.meta,
          });
          return result;
        };
      }
      const value: unknown = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export function createRecordingD1(database: D1Database): RecordingD1 {
  const queries: RecordedQuery[] = [];
  const proxy = new Proxy(database, {
    get(target, property, receiver) {
      if (property === "prepare") {
        return (sql: string): D1PreparedStatement =>
          wrapPreparedStatement(
            {
              sql,
              bindings: [],
              statement: target.prepare(sql),
            },
            queries,
          );
      }
      const value: unknown = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return {
    database: proxy,
    queries,
    clear() {
      queries.length = 0;
    },
  };
}

class FixtureDirectoryCursorKeyStore implements DirectoryCursorKeyStore {
  readonly #key = Uint8Array.from({ length: 32 }, (_, index) => index);

  async load(): Promise<Uint8Array> {
    return this.#key;
  }

  async ensure(): Promise<Uint8Array> {
    return this.#key;
  }
}

export function createInventoryBrowse(database: D1Database): D1Browse {
  const cursorCodec = new D1BrowseCursorCodec(new FixtureDirectoryCursorKeyStore());
  return new D1Browse(database, cursorCodec, () => INVENTORY_NOW);
}

export function inventoryFilePath(size: number, index: number): string {
  if (!Number.isSafeInteger(index) || index < 0 || index >= size) {
    throw new Error("Inventory index is out of range");
  }
  return `${LONG_PREFIX}/file-${String(index).padStart(6, "0")}.jar`;
}

export function inventoryExpectedPaths(size: number): string[] {
  return Array.from({ length: size }, (_, index) => inventoryFilePath(size, index));
}

export async function seedInventoryDirectories(
  database: D1Database,
  fixture: InventoryRepositoryFixture,
  names: readonly string[],
): Promise<string[]> {
  await database.batch(
    names.map((name) =>
      database
        .prepare(`
          INSERT INTO directories (repository_id, path, parent_path, name, created_at)
          VALUES (?, ?, ?, ?, ?)
        `)
        .bind(
          fixture.repositoryId,
          `${fixture.prefix}/${name}`,
          fixture.prefix,
          name,
          INVENTORY_NOW,
        ),
    ),
  );
  return names.map((name) => `${fixture.prefix}/${name}`);
}

export async function seedExactFileReader(
  database: D1Database,
  fixture: InventoryRepositoryFixture,
  path: string,
  seed: number,
): Promise<InventoryViewer> {
  const viewer = seedViewer(seed, "service");
  if (viewer.actorTokenId === null) {
    throw new Error("Exact file reader requires a token ID");
  }
  await database.batch([
    database
      .prepare(`
        INSERT INTO tokens (
          id, label, secret_hash, role, expires_at, revoked_at, created_at
        ) VALUES (?, ?, ?, 'service', ?, NULL, ?)
      `)
      .bind(
        viewer.actorTokenId,
        `inventory ${fixture.size} exact late reader`,
        digest(seed, 64),
        INVENTORY_TOKEN_EXPIRES_AT,
        INVENTORY_NOW,
      ),
    database
      .prepare(`
        INSERT INTO grants (token_id, repository_id, prefix, capability, created_at)
        VALUES (?, ?, ?, 'read', ?)
      `)
      .bind(viewer.actorTokenId, fixture.repositoryId, path, INVENTORY_NOW),
  ]);
  return viewer;
}

function tokenId(seed: number): string {
  return `t_${seed.toString(36).padStart(16, "0")}`;
}

function digest(seed: number, length: number): string {
  return seed.toString(16).padStart(length, "0").slice(-length);
}

function repositoryId(seed: number): string {
  return `00000000-0000-4000-8000-${seed.toString(16).padStart(12, "0")}`;
}

function seedViewer(seed: number, role: TokenRole): InventoryViewer {
  return {
    actorTokenId: tokenId(seed),
    actorRole: role,
  };
}

function pathSegments(): readonly string[] {
  return LONG_PREFIX.split("/");
}

function directoryStatements(database: D1Database, repository: string): D1PreparedStatement[] {
  const segments = pathSegments();
  const statements = [
    database
      .prepare(`
        INSERT INTO directories (repository_id, path, parent_path, name, created_at)
        VALUES (?, '', NULL, '', ?)
      `)
      .bind(repository, INVENTORY_NOW - 10_000),
  ];
  for (let index = 0; index < segments.length; index += 1) {
    const current = segments.slice(0, index + 1).join("/");
    const parent = index === 0 ? "" : segments.slice(0, index).join("/");
    const segment = segments[index];
    if (segment === undefined) {
      throw new Error("Missing inventory path segment");
    }
    statements.push(
      database
        .prepare(`
          INSERT INTO directories (repository_id, path, parent_path, name, created_at)
          VALUES (?, ?, ?, ?, ?)
        `)
        .bind(repository, current, parent, segment, INVENTORY_NOW - 10_000),
    );
  }
  return statements;
}

async function seedRepository(
  database: D1Database,
  size: number,
  seedOffset: number,
): Promise<InventoryRepositoryFixture> {
  const repository = repositoryId(size);
  const admin = seedViewer(seedOffset, "admin");
  const longReader = seedViewer(seedOffset + 1, "service");
  const exactReader = seedViewer(seedOffset + 2, "service");
  const nearMissReader = seedViewer(seedOffset + 3, "service");
  const actorTokenId = admin.actorTokenId;
  if (
    actorTokenId === null ||
    longReader.actorTokenId === null ||
    exactReader.actorTokenId === null ||
    nearMissReader.actorTokenId === null
  ) {
    throw new Error("Inventory admin/service viewers require token IDs");
  }

  const baseStatements: D1PreparedStatement[] = [
    database
      .prepare(`
        INSERT INTO repositories (
          id, slug, display_name, visibility, version_policy, allow_redeploy,
          status, revision, created_at, updated_at
        ) VALUES (?, ?, ?, 'public', 'mixed', 0, 'active', 1, ?, ?)
      `)
      .bind(
        repository,
        `inventory-${size}`,
        `Inventory ${size}`,
        INVENTORY_NOW - 10_000,
        INVENTORY_NOW - 10_000,
      ),
    ...[admin, longReader, exactReader, nearMissReader].map((viewer, index) => {
      if (viewer.actorRole === null || viewer.actorTokenId === null) {
        throw new Error("Inventory viewer is missing token identity");
      }
      return database
        .prepare(`
          INSERT INTO tokens (
            id, label, secret_hash, role, expires_at, revoked_at, created_at
          ) VALUES (?, ?, ?, ?, ?, NULL, ?)
        `)
        .bind(
          viewer.actorTokenId,
          `inventory ${size} viewer ${index}`,
          digest(seedOffset + index, 64),
          viewer.actorRole,
          INVENTORY_TOKEN_EXPIRES_AT,
          INVENTORY_NOW - 10_000,
        );
    }),
    ...directoryStatements(database, repository),
    ...[
      {
        viewer: longReader,
        prefix: LONG_PREFIX,
      },
      {
        viewer: exactReader,
        prefix: inventoryFilePath(size, 0),
      },
      {
        viewer: nearMissReader,
        prefix: `${LONG_PREFIX}x`,
      },
    ].map(({ viewer, prefix }) =>
      database
        .prepare(`
          INSERT INTO grants (token_id, repository_id, prefix, capability, created_at)
          VALUES (?, ?, ?, 'read', ?)
        `)
        .bind(viewer.actorTokenId, repository, prefix, INVENTORY_NOW - 10_000),
    ),
  ];
  await database.batch(baseStatements);

  return {
    repositoryId: repository,
    size,
    prefix: LONG_PREFIX,
    admin,
    longReader,
    exactReader,
    nearMissReader,
  };
}

function operationInsert(
  database: D1Database,
  fixture: InventoryRepositoryFixture,
  start: number,
  end: number,
): D1PreparedStatement {
  return database
    .prepare(`
      WITH RECURSIVE sequence(value) AS (
        SELECT ?
        UNION ALL
        SELECT value + 1 FROM sequence WHERE value < ?
      )
      INSERT INTO upload_operations (
        id, repository_id, path, object_key, actor_token_id, repository_revision,
        state, multipart_id, created_at, expires_at, retired_at,
        stored_size, stored_r2_etag, stored_md5, stored_sha1, stored_sha256, stored_sha512,
        outcome, outcome_path, outcome_upload_id, outcome_object_key, outcome_size,
        outcome_md5, outcome_sha1, outcome_sha256, outcome_sha512,
        outcome_content_type, outcome_committed_at, outcome_revision
      )
      SELECT
        printf('op-%04x%012x', ?, value),
        ?,
        ? || '/file-' || printf('%06d', value) || '.jar',
        'repositories/' || ? || '/objects/' || printf('op-%04x%012x', ?, value),
        ?,
        1,
        'published',
        NULL,
        1,
        ?,
        NULL,
        0,
        'r2-inventory',
        printf('%032d', value),
        printf('%040d', value),
        printf('%064d', value),
        printf('%0128d', value),
        'created',
        ? || '/file-' || printf('%06d', value) || '.jar',
        printf('op-%04x%012x', ?, value),
        'repositories/' || ? || '/objects/' || printf('op-%04x%012x', ?, value),
        0,
        printf('%032d', value),
        printf('%040d', value),
        printf('%064d', value),
        printf('%0128d', value),
        'application/java-archive',
        1,
        1
      FROM sequence
    `)
    .bind(
      start,
      end,
      fixture.size,
      fixture.repositoryId,
      fixture.prefix,
      fixture.repositoryId,
      fixture.size,
      fixture.admin.actorTokenId,
      INVENTORY_TOKEN_EXPIRES_AT,
      fixture.prefix,
      fixture.size,
      fixture.repositoryId,
      fixture.size,
    );
}

function fileInsert(
  database: D1Database,
  fixture: InventoryRepositoryFixture,
  start: number,
  end: number,
): D1PreparedStatement {
  return database
    .prepare(`
      WITH RECURSIVE sequence(value) AS (
        SELECT ?
        UNION ALL
        SELECT value + 1 FROM sequence WHERE value < ?
      )
      INSERT INTO files (
        repository_id, path, upload_id, object_key, parent_path, name, size,
        md5, sha1, sha256, sha512, content_type, committed_at, revision
      )
      SELECT
        ?,
        ? || '/file-' || printf('%06d', value) || '.jar',
        printf('op-%04x%012x', ?, value),
        'repositories/' || ? || '/objects/' || printf('op-%04x%012x', ?, value),
        ?,
        'file-' || printf('%06d', value) || '.jar',
        0,
        printf('%032d', value),
        printf('%040d', value),
        printf('%064d', value),
        printf('%0128d', value),
        'application/java-archive',
        1,
        1
      FROM sequence
    `)
    .bind(
      start,
      end,
      fixture.repositoryId,
      fixture.prefix,
      fixture.size,
      fixture.repositoryId,
      fixture.size,
      fixture.prefix,
    );
}

async function seedRows(
  database: D1Database,
  fixture: InventoryRepositoryFixture,
): Promise<number> {
  let batches = 0;
  for (let start = 0; start < fixture.size; start += INVENTORY_SEED_BATCH_ROWS) {
    const end = Math.min(fixture.size - 1, start + INVENTORY_SEED_BATCH_ROWS - 1);
    await database.batch([
      operationInsert(database, fixture, start, end),
      fileInsert(database, fixture, start, end),
    ]);
    batches += 1;
  }
  return batches;
}

export async function seedInventory(database: D1Database): Promise<InventoryFixture> {
  const startedAt = performance.now();
  const key = Uint8Array.from({ length: 32 }, (_, index) => index);
  await database
    .prepare(`
      INSERT INTO cursor_signing_keys (id, key, created_at)
      VALUES (1, ?, ?)
    `)
    .bind(key, INVENTORY_NOW)
    .run();

  await database.batch([
    database.prepare("DROP TRIGGER files_reject_directory_or_file_kind_conflict_insert"),
    database.prepare("DROP TRIGGER files_reject_directory_or_file_kind_conflict_update"),
  ]);
  const repositories = new Map<number, InventoryRepositoryFixture>();
  let batches = 0;
  const sizes = [1, 1_000, 100_000] as const;
  try {
    for (let index = 0; index < sizes.length; index += 1) {
      const size = sizes[index];
      if (size === undefined) {
        throw new Error("Missing inventory size");
      }
      const fixture = await seedRepository(database, size, 1 + index * 10);
      batches += await seedRows(database, fixture);
      repositories.set(size, fixture);
    }
  } finally {
    await database.batch(FILE_TRIGGER_DDL.map((ddl) => database.prepare(ddl)));
  }

  const restoredTriggers = await database
    .prepare(`
      SELECT COUNT(*) AS count
      FROM sqlite_master
      WHERE type = 'trigger'
        AND name IN (?, ?)
    `)
    .bind(...FILE_TRIGGER_NAMES)
    .first<{ count: number }>();
  if (restoredTriggers?.count !== FILE_TRIGGER_NAMES.length) {
    throw new Error("Inventory seed did not restore file conflict triggers");
  }

  const count = await database
    .prepare("SELECT COUNT(*) AS count FROM files")
    .first<{ count: number }>();
  const expectedRows = sizes.reduce((total, size) => total + size, 0);
  if (count?.count !== expectedRows) {
    throw new Error(`Inventory seed count mismatch: ${count?.count ?? "null"}/${expectedRows}`);
  }
  return {
    repositories,
    seed: {
      rows: expectedRows,
      batches,
      elapsedMs: performance.now() - startedAt,
    },
  };
}
