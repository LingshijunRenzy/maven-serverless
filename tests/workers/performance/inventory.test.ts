import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { D1Browse } from "../../../src/adapters/d1/browse";
import { parseDecodedLogicalPath } from "../../../src/domain/path";
import type { CatalogEntry } from "../../../src/domain/publication";
import { cleanupCatalog } from "../d1/fixtures";
import {
  createInventoryBrowse,
  createRecordingD1,
  INVENTORY_PAGE_LIMIT,
  type InventoryFixture,
  type InventoryRepositoryFixture,
  type InventoryViewer,
  inventoryExpectedPaths,
  inventoryFilePath,
  type QueryPlanRow,
  type RecordedQuery,
  seedExactFileReader,
  seedInventory,
  seedInventoryDirectories,
} from "./inventory-fixture";

interface TraversalSummary {
  readonly viewer: string;
  readonly elapsedMs: number;
  readonly pages: number;
  readonly items: number;
  readonly minimumPageSize: number;
  readonly maximumPageSize: number;
  readonly p95PageMs: number;
  readonly rowsRead: number | null;
  readonly rowsWritten: number | null;
  readonly queryPlan: readonly string[] | null;
}

interface TraversalResult {
  readonly paths: readonly string[];
  readonly summary: TraversalSummary;
}

function viewerName(viewer: InventoryViewer): string {
  return viewer.actorRole === null
    ? "anonymous"
    : `${viewer.actorRole}:${viewer.actorTokenId ?? "missing"}`;
}

function percentile(values: readonly number[], quantile: number): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(quantile * sorted.length) - 1));
  return sorted[index] ?? 0;
}

function mainBrowseQueries(queries: readonly RecordedQuery[]): RecordedQuery[] {
  return queries.filter(
    ({ sql }) => sql.includes("WITH directories_page AS") && sql.includes("FROM files f"),
  );
}

async function queryPlan(record: RecordedQuery): Promise<QueryPlanRow[]> {
  const result = await env.DB.prepare(`EXPLAIN QUERY PLAN ${record.sql}`)
    .bind(...record.bindings)
    .all<QueryPlanRow>();
  return result.results;
}

function assertIndexedPlan(plan: readonly QueryPlanRow[]): void {
  const details = plan.map(({ detail }) => detail).join("\n");
  const exactPrimaryKey =
    /SEARCH d USING PRIMARY KEY \(repository_id=\? AND path=\?\)/u.test(details) &&
    /SEARCH f USING PRIMARY KEY \(repository_id=\? AND path=\?\)/u.test(details);
  const paginatedIndexes =
    details.includes("directories_parent_name_idx") && details.includes("files_parent_name_idx");
  expect.soft(exactPrimaryKey || paginatedIndexes).toBe(true);
  expect.soft(details).not.toMatch(/\bSCAN d\b/u);
  expect.soft(details).not.toMatch(/\bSCAN f\b/u);
}

function assertExactPaths(observed: readonly string[], expected: readonly string[]): void {
  const unique = new Set(observed);
  expect(unique.size).toBe(observed.length);
  expect(observed).toEqual(expected);
}

async function traverseEveryPage(
  browse: D1Browse,
  recording: ReturnType<typeof createRecordingD1>,
  fixture: InventoryRepositoryFixture,
  viewer: InventoryViewer,
  expectedCount: number,
): Promise<TraversalResult> {
  recording.clear();
  const startedAt = performance.now();
  const paths: string[] = [];
  const durations: number[] = [];
  const pageSizes: number[] = [];
  let cursor: string | null = null;
  let pages = 0;
  const expectedPages = Math.max(1, Math.ceil(expectedCount / INVENTORY_PAGE_LIMIT));

  do {
    const pageStartedAt = performance.now();
    const page = await browse.listVisibleEntries({
      actorTokenId: viewer.actorTokenId,
      actorRole: viewer.actorRole,
      repositoryId: fixture.repositoryId,
      prefix: parseDecodedLogicalPath(fixture.prefix),
      cursor,
      limit: INVENTORY_PAGE_LIMIT,
    });
    durations.push(performance.now() - pageStartedAt);
    pages += 1;
    expect(pages).toBeLessThanOrEqual(expectedPages);
    expect(page.items.length).toBeLessThanOrEqual(INVENTORY_PAGE_LIMIT);
    pageSizes.push(page.items.length);
    for (const item of page.items) {
      expect(item.kind).toBe("file");
      expect(item.name).toMatch(/^file-\d{6}\.jar$/u);
      expect(item.path).toBe(item.name ? `${fixture.prefix}/${item.name}` : item.path);
      paths.push(item.path);
    }
    if (page.nextCursor !== null) {
      expect(page.items.length).toBeGreaterThan(0);
    }
    cursor = page.nextCursor;
  } while (cursor !== null);

  expect(pages).toBe(expectedPages);
  const queries = mainBrowseQueries(recording.queries);
  expect(queries).toHaveLength(pages);
  const rowsRead = queries.every(({ meta }) => Number.isSafeInteger(meta.rows_read))
    ? queries.reduce((total, { meta }) => total + meta.rows_read, 0)
    : null;
  const rowsWritten = queries.every(({ meta }) => Number.isSafeInteger(meta.rows_written))
    ? queries.reduce((total, { meta }) => total + meta.rows_written, 0)
    : null;
  if (rowsRead === null || rowsWritten === null) {
    throw new Error("D1 did not report rows_read and rows_written for every inventory page");
  }
  expect(rowsWritten).toBe(0);

  const firstQuery = queries[0];
  const lastQuery = queries.at(-1);
  let plan: readonly QueryPlanRow[] | null = null;
  if (firstQuery !== undefined) {
    const firstPlan = await queryPlan(firstQuery);
    assertIndexedPlan(firstPlan);
    if (lastQuery !== undefined) {
      const lastPlan = await queryPlan(lastQuery);
      const firstDetails = firstPlan.map(({ detail }) => detail);
      const lastDetails = lastPlan.map(({ detail }) => detail);
      expect.soft(lastDetails).toEqual(firstDetails);
    }
    plan = firstPlan;
  }

  return {
    paths,
    summary: {
      viewer: viewerName(viewer),
      elapsedMs: performance.now() - startedAt,
      pages,
      items: paths.length,
      minimumPageSize: Math.min(...pageSizes),
      maximumPageSize: Math.max(...pageSizes),
      p95PageMs: percentile(durations, 0.95),
      rowsRead,
      rowsWritten,
      queryPlan: plan?.map(({ detail }) => detail) ?? null,
    },
  };
}

function itemPaths(items: readonly CatalogEntry[]): string[] {
  return items.map(({ path }) => path);
}

describe("CP11 large inventory browse", { concurrent: false }, () => {
  let fixture: InventoryFixture;
  const summaries: TraversalSummary[] = [];

  beforeAll(async () => {
    fixture = await seedInventory(env.DB);
  }, 600_000);

  afterAll(async () => {
    const [
      seededFiles,
      seededOperations,
      seededDirectories,
      seededGrants,
      seededTokens,
      seededRepositories,
    ] = await Promise.all([
      env.DB.prepare("SELECT COUNT(*) AS count FROM files").first<{ count: number }>(),
      env.DB.prepare("SELECT COUNT(*) AS count FROM upload_operations").first<{
        count: number;
      }>(),
      env.DB.prepare("SELECT COUNT(*) AS count FROM directories").first<{
        count: number;
      }>(),
      env.DB.prepare("SELECT COUNT(*) AS count FROM grants").first<{ count: number }>(),
      env.DB.prepare("SELECT COUNT(*) AS count FROM tokens").first<{ count: number }>(),
      env.DB.prepare("SELECT COUNT(*) AS count FROM repositories").first<{
        count: number;
      }>(),
    ]);
    await cleanupCatalog();
    const [files, operations, directories, grants, tokens, repositories] = await Promise.all([
      env.DB.prepare("SELECT COUNT(*) AS count FROM files").first<{ count: number }>(),
      env.DB.prepare("SELECT COUNT(*) AS count FROM upload_operations").first<{
        count: number;
      }>(),
      env.DB.prepare("SELECT COUNT(*) AS count FROM directories").first<{
        count: number;
      }>(),
      env.DB.prepare("SELECT COUNT(*) AS count FROM grants").first<{ count: number }>(),
      env.DB.prepare("SELECT COUNT(*) AS count FROM tokens").first<{ count: number }>(),
      env.DB.prepare("SELECT COUNT(*) AS count FROM repositories").first<{
        count: number;
      }>(),
    ]);
    const afterCleanup = {
      files: files?.count,
      operations: operations?.count,
      directories: directories?.count,
      grants: grants?.count,
      tokens: tokens?.count,
      repositories: repositories?.count,
    };
    expect(afterCleanup).toEqual({
      files: 0,
      operations: 0,
      directories: 0,
      grants: 0,
      tokens: 0,
      repositories: 0,
    });
    const cleanup = {
      seeded: {
        files: seededFiles?.count,
        operations: seededOperations?.count,
        directories: seededDirectories?.count,
        grants: seededGrants?.count,
        tokens: seededTokens?.count,
        repositories: seededRepositories?.count,
      },
      afterCleanup,
      summaries,
      seed: fixture?.seed,
    };
    console.info(`[CP11 inventory] ${JSON.stringify(cleanup)}`);
  }, 600_000);

  it("traverses the single-entry scale with public and private visibility", async () => {
    const repository = fixture.repositories.get(1);
    if (repository === undefined) {
      throw new Error("Missing one-entry inventory");
    }
    const recording = createRecordingD1(env.DB);
    const browse = await createInventoryBrowse(recording.database);
    const anonymous: InventoryViewer = { actorTokenId: null, actorRole: null };

    const publicResult = await traverseEveryPage(browse, recording, repository, anonymous, 1);
    assertExactPaths(publicResult.paths, [inventoryFilePath(1, 0)]);
    summaries.push(publicResult.summary);

    await env.DB.prepare("UPDATE repositories SET visibility = 'private' WHERE id = ?")
      .bind(repository.repositoryId)
      .run();
    const privateResult = await traverseEveryPage(browse, recording, repository, anonymous, 0);
    assertExactPaths(privateResult.paths, []);
    summaries.push(privateResult.summary);

    const serviceResult = await traverseEveryPage(
      browse,
      recording,
      repository,
      repository.longReader,
      1,
    );
    assertExactPaths(serviceResult.paths, [inventoryFilePath(1, 0)]);
    summaries.push(serviceResult.summary);

    const exactPage = await browse.listVisibleEntries({
      actorTokenId: repository.exactReader.actorTokenId,
      actorRole: repository.exactReader.actorRole,
      repositoryId: repository.repositoryId,
      prefix: parseDecodedLogicalPath(repository.prefix),
      cursor: null,
      limit: INVENTORY_PAGE_LIMIT,
    });
    expect(itemPaths(exactPage.items)).toEqual([inventoryFilePath(1, 0)]);

    const nearMissPage = await browse.listVisibleEntries({
      actorTokenId: repository.nearMissReader.actorTokenId,
      actorRole: repository.nearMissReader.actorRole,
      repositoryId: repository.repositoryId,
      prefix: parseDecodedLogicalPath(repository.prefix),
      cursor: null,
      limit: INVENTORY_PAGE_LIMIT,
    });
    expect(nearMissPage.items).toEqual([]);
  }, 120_000);

  it("traverses all 1,000 rows and projects public, private, and nearest-prefix grants", async () => {
    const repository = fixture.repositories.get(1_000);
    if (repository === undefined) {
      throw new Error("Missing 1,000-entry inventory");
    }
    const recording = createRecordingD1(env.DB);
    const browse = await createInventoryBrowse(recording.database);
    const expected = inventoryExpectedPaths(1_000);
    const anonymous: InventoryViewer = { actorTokenId: null, actorRole: null };

    const publicResult = await traverseEveryPage(browse, recording, repository, anonymous, 1_000);
    assertExactPaths(publicResult.paths, expected);
    summaries.push(publicResult.summary);

    await env.DB.prepare("UPDATE repositories SET visibility = 'private' WHERE id = ?")
      .bind(repository.repositoryId)
      .run();
    const privateAnonymous = await traverseEveryPage(browse, recording, repository, anonymous, 0);
    assertExactPaths(privateAnonymous.paths, []);
    summaries.push(privateAnonymous.summary);

    const privateService = await traverseEveryPage(
      browse,
      recording,
      repository,
      repository.longReader,
      1_000,
    );
    assertExactPaths(privateService.paths, expected);
    summaries.push(privateService.summary);

    const exactPage = await browse.listVisibleEntries({
      actorTokenId: repository.exactReader.actorTokenId,
      actorRole: repository.exactReader.actorRole,
      repositoryId: repository.repositoryId,
      prefix: parseDecodedLogicalPath(repository.prefix),
      cursor: null,
      limit: INVENTORY_PAGE_LIMIT,
    });
    expect(itemPaths(exactPage.items)).toEqual([expected[0]]);

    const nearMissPage = await browse.listVisibleEntries({
      actorTokenId: repository.nearMissReader.actorTokenId,
      actorRole: repository.nearMissReader.actorRole,
      repositoryId: repository.repositoryId,
      prefix: parseDecodedLogicalPath(repository.prefix),
      cursor: null,
      limit: INVENTORY_PAGE_LIMIT,
    });
    expect(nearMissPage.items).toEqual([]);
  }, 180_000);

  it("paginates limit=1 across alternating file and directory union branches", async () => {
    const repository = fixture.repositories.get(1_000);
    if (repository === undefined) {
      throw new Error("Missing 1,000-entry inventory");
    }
    const directoryNames = ["file-000000a", "file-000001a"] as const;
    const directoryPaths = await seedInventoryDirectories(env.DB, repository, directoryNames);
    const recording = createRecordingD1(env.DB);
    const browse = createInventoryBrowse(recording.database);
    const expected = [
      {
        kind: "file" as const,
        name: "file-000000.jar",
        path: inventoryFilePath(1_000, 0),
      },
      {
        kind: "directory" as const,
        name: directoryNames[0],
        path: directoryPaths[0],
      },
      {
        kind: "file" as const,
        name: "file-000001.jar",
        path: inventoryFilePath(1_000, 1),
      },
      {
        kind: "directory" as const,
        name: directoryNames[1],
        path: directoryPaths[1],
      },
    ];
    const observed: {
      kind: "directory" | "file";
      name: string;
      path: string;
    }[] = [];
    let cursor: string | null = null;

    for (let pageIndex = 0; pageIndex < expected.length; pageIndex += 1) {
      const page = await browse.listVisibleEntries({
        actorTokenId: repository.longReader.actorTokenId,
        actorRole: repository.longReader.actorRole,
        repositoryId: repository.repositoryId,
        prefix: parseDecodedLogicalPath(repository.prefix),
        cursor,
        limit: 1,
      });
      expect(page.items).toHaveLength(1);
      const item = page.items[0];
      if (item === undefined) {
        throw new Error("Expected one mixed inventory item");
      }
      observed.push({
        kind: item.kind,
        name: item.name,
        path: item.path,
      });
      cursor = page.nextCursor;
      expect(cursor).not.toBeNull();
    }

    expect(observed).toEqual(expected);
    expect(new Set(observed.map(({ path }) => path)).size).toBe(observed.length);
    const queries = mainBrowseQueries(recording.queries);
    expect(queries).toHaveLength(expected.length);
    expect(queries.every(({ meta }) => Number.isSafeInteger(meta.rows_read))).toBe(true);
    expect(queries.every(({ meta }) => meta.rows_written === 0)).toBe(true);
    summaries.push({
      viewer: "service:mixed-limit-1",
      elapsedMs: 0,
      pages: expected.length,
      items: expected.length,
      minimumPageSize: 1,
      maximumPageSize: 1,
      p95PageMs: 0,
      rowsRead: queries.reduce((total, { meta }) => total + meta.rows_read, 0),
      rowsWritten: 0,
      queryPlan: null,
    });
  }, 30_000);

  it("traverses all 100,000 rows with a long prefix and exact ACL projection", async () => {
    const repository = fixture.repositories.get(100_000);
    if (repository === undefined) {
      throw new Error("Missing 100,000-entry inventory");
    }
    const recording = createRecordingD1(env.DB);
    const browse = await createInventoryBrowse(recording.database);
    const expected = inventoryExpectedPaths(100_000);
    const anonymous: InventoryViewer = { actorTokenId: null, actorRole: null };

    const publicResult = await traverseEveryPage(browse, recording, repository, anonymous, 100_000);
    assertExactPaths(publicResult.paths, expected);
    expect(publicResult.summary.pages).toBe(1_000);
    expect(publicResult.summary.maximumPageSize).toBe(100);
    summaries.push(publicResult.summary);

    await env.DB.prepare("UPDATE repositories SET visibility = 'private' WHERE id = ?")
      .bind(repository.repositoryId)
      .run();
    const privateAnonymous = await traverseEveryPage(browse, recording, repository, anonymous, 0);
    assertExactPaths(privateAnonymous.paths, []);
    summaries.push(privateAnonymous.summary);

    const exactResult = await traverseEveryPage(
      browse,
      recording,
      repository,
      repository.exactReader,
      1,
    );
    assertExactPaths(exactResult.paths, [inventoryFilePath(100_000, 0)]);
    summaries.push(exactResult.summary);

    const nearMissResult = await traverseEveryPage(
      browse,
      recording,
      repository,
      repository.nearMissReader,
      0,
    );
    assertExactPaths(nearMissResult.paths, []);
    summaries.push(nearMissResult.summary);
  }, 600_000);

  it("applies an exact grant before the file-branch limit for a late entry", async () => {
    const repository = fixture.repositories.get(100_000);
    if (repository === undefined) {
      throw new Error("Missing 100,000-entry inventory");
    }
    await env.DB.prepare(`
      UPDATE repositories
      SET visibility = 'private'
      WHERE id = ?
    `)
      .bind(repository.repositoryId)
      .run();
    const latePath = inventoryFilePath(100_000, 99_999);
    const earlier = await env.DB.prepare(`
      SELECT COUNT(*) AS count
      FROM files
      WHERE repository_id = ?
        AND parent_path = ?
        AND path COLLATE BINARY < ? COLLATE BINARY
    `)
      .bind(repository.repositoryId, repository.prefix, latePath)
      .first<{ count: number }>();
    expect(earlier?.count).toBe(99_999);

    const lateReader = await seedExactFileReader(env.DB, repository, latePath, 100);
    expect(lateReader.actorRole).toBe("service");
    const exactGrants = await env.DB.prepare(`
      SELECT COUNT(*) AS count
      FROM grants
      WHERE token_id = ?
        AND repository_id = ?
        AND prefix = ?
        AND capability = 'read'
    `)
      .bind(lateReader.actorTokenId, repository.repositoryId, latePath)
      .first<{ count: number }>();
    expect(exactGrants?.count).toBe(1);
    const recording = createRecordingD1(env.DB);
    const browse = createInventoryBrowse(recording.database);
    const page = await browse.listVisibleEntries({
      actorTokenId: lateReader.actorTokenId,
      actorRole: lateReader.actorRole,
      repositoryId: repository.repositoryId,
      prefix: parseDecodedLogicalPath(repository.prefix),
      cursor: null,
      limit: 1,
    });

    expect(itemPaths(page.items)).toEqual([latePath]);
    expect(page.nextCursor).toBeNull();
    const queries = mainBrowseQueries(recording.queries);
    expect(queries).toHaveLength(1);
    expect(queries[0]?.meta.rows_written).toBe(0);
    if (!Number.isSafeInteger(queries[0]?.meta.rows_read)) {
      throw new Error("D1 did not report rows_read for the late exact-grant page");
    }
    expect(queries[0]?.meta.rows_read).toBeLessThanOrEqual(150_000);
    summaries.push({
      viewer: "service:late-exact",
      elapsedMs: 0,
      pages: 1,
      items: 1,
      minimumPageSize: 1,
      maximumPageSize: 1,
      p95PageMs: 0,
      rowsRead: queries[0]?.meta.rows_read ?? 0,
      rowsWritten: 0,
      queryPlan: null,
    });
  }, 30_000);

  it("returns no visible rows for an archived repository", async () => {
    const repository = fixture.repositories.get(1_000);
    if (repository === undefined) {
      throw new Error("Missing 1,000-entry inventory");
    }
    await env.DB.prepare(`
      UPDATE repositories
      SET status = 'archived'
      WHERE id = ?
    `)
      .bind(repository.repositoryId)
      .run();
    const browse = createInventoryBrowse(env.DB);

    for (const viewer of [repository.admin, repository.longReader]) {
      const page = await browse.listVisibleEntries({
        actorTokenId: viewer.actorTokenId,
        actorRole: viewer.actorRole,
        repositoryId: repository.repositoryId,
        prefix: parseDecodedLogicalPath(repository.prefix),
        cursor: null,
        limit: 1,
      });
      expect(page.items).toEqual([]);
      expect(page.nextCursor).toBeNull();
    }
  }, 30_000);
});
