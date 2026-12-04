import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";

import { D1Catalog } from "../../../src/adapters/d1/catalog";
import {
  D1CursorSigningKeyStore,
  D1Directories,
  encodeSignedDirectoryCursorPayload,
  HmacDirectoryCursorCodec,
} from "../../../src/adapters/d1/directories";
import { parseDecodedLogicalPath } from "../../../src/domain/path";
import {
  authorizedUpload,
  cleanupCatalog,
  DEFAULT_NOW,
  seedCatalogFixture,
  storedObject,
} from "./fixtures";

async function publishFile(
  catalog: D1Catalog,
  fixture: Awaited<ReturnType<typeof seedCatalogFixture>>,
  path: string,
  variant: string,
): Promise<void> {
  const input = authorizedUpload(fixture, path);
  const operation = await catalog.reserve(input);
  await catalog.markUploading(operation.id, null);
  await catalog.markObjectReady(operation.id, storedObject(operation.objectKey, variant));
  await catalog.publish(operation.id, input.conditions);
}

describe("CP02 directory indexing", { concurrent: false }, () => {
  afterEach(async () => {
    await cleanupCatalog();
  });

  it("pages one parent with BINARY name plus kind ordering and an opaque cursor", async () => {
    const fixture = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
    const directories = new D1Directories(env.DB);

    await publishFile(catalog, fixture, "com/acme/demo/1.0/Zeta.jar", "a");
    await publishFile(catalog, fixture, "com/acme/demo/1.0/alpha.jar", "b");
    await publishFile(catalog, fixture, "com/acme/demo/1.0/middle.jar", "c");
    await publishFile(catalog, fixture, "com/acme/demo/1.0/sub/nested.jar", "d");

    const parent = parseDecodedLogicalPath("com/acme/demo/1.0", { allowRoot: true });
    const firstPage = await directories.listPage({
      repositoryId: fixture.repository.id,
      parentPath: parent,
      cursor: null,
      limit: 2,
    });
    expect(firstPage.items.map((item) => `${item.kind}:${item.name}`)).toEqual([
      "file:Zeta.jar",
      "file:alpha.jar",
    ]);
    expect(firstPage.nextCursor).not.toBeNull();

    const secondPage = await directories.listPage({
      repositoryId: fixture.repository.id,
      parentPath: parent,
      cursor: firstPage.nextCursor,
      limit: 2,
    });
    expect(secondPage.items.map((item) => `${item.kind}:${item.name}`)).toEqual([
      "file:middle.jar",
      "directory:sub",
    ]);
    expect(secondPage.nextCursor).toBeNull();

    await expect(
      directories.listPage({
        repositoryId: fixture.repository.id,
        parentPath: parent,
        cursor: `${firstPage.nextCursor ?? ""}tampered`,
        limit: 2,
      }),
    ).rejects.toMatchObject({ code: "INVALID_CURSOR" });
  });

  it("authenticates cursor version and tuple and rejects a valid re-encoding with a wrong key", async () => {
    const fixture = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
    const directories = new D1Directories(env.DB);

    await publishFile(catalog, fixture, "com/acme/demo/1.0/alpha.jar", "a");
    await publishFile(catalog, fixture, "com/acme/demo/1.0/beta.jar", "b");

    const parent = parseDecodedLogicalPath("com/acme/demo/1.0");
    const firstPage = await directories.listPage({
      repositoryId: fixture.repository.id,
      parentPath: parent,
      cursor: null,
      limit: 1,
    });
    if (firstPage.nextCursor === null) {
      throw new Error("Expected a next cursor");
    }

    const keyStore = new D1CursorSigningKeyStore(env.DB);
    const validCodec = new HmacDirectoryCursorCodec(keyStore);
    const state = await validCodec.decode(firstPage.nextCursor);
    const storedKey = await keyStore.load();
    if (storedKey === null) {
      throw new Error("Expected persisted cursor signing key");
    }
    const wrongKey = new Uint8Array(32);
    wrongKey.fill(0x5a);
    const tamperedState = {
      ...state,
      name: "gamma.jar",
      kind: "directory" as const,
      path: `${state.parentPath}/gamma.jar`,
    };
    const tampered = await encodeSignedDirectoryCursorPayload(
      new TextEncoder().encode(JSON.stringify(tamperedState)),
      wrongKey,
    );

    await expect(
      directories.listPage({
        repositoryId: fixture.repository.id,
        parentPath: parent,
        cursor: tampered,
        limit: 1,
      }),
    ).rejects.toMatchObject({ code: "INVALID_CURSOR" });

    const repositoryMismatch = await validCodec.encode({
      ...state,
      repositoryId: crypto.randomUUID(),
    });
    await expect(
      directories.listPage({
        repositoryId: fixture.repository.id,
        parentPath: parent,
        cursor: repositoryMismatch,
        limit: 1,
      }),
    ).rejects.toMatchObject({ code: "INVALID_CURSOR" });

    const parentMismatch = await encodeSignedDirectoryCursorPayload(
      new TextEncoder().encode(
        JSON.stringify({
          ...state,
          parentPath: `${state.parentPath}/other`,
        }),
      ),
      storedKey,
    );
    await expect(
      directories.listPage({
        repositoryId: fixture.repository.id,
        parentPath: parent,
        cursor: parentMismatch,
        limit: 1,
      }),
    ).rejects.toMatchObject({ code: "INVALID_CURSOR" });

    const unknownVersion = await encodeSignedDirectoryCursorPayload(
      new TextEncoder().encode(JSON.stringify({ ...state, version: 2 })),
      storedKey,
    );
    await expect(
      directories.listPage({
        repositoryId: fixture.repository.id,
        parentPath: parent,
        cursor: unknownVersion,
        limit: 1,
      }),
    ).rejects.toMatchObject({ code: "INVALID_CURSOR" });

    const keyRow = await env.DB.prepare(`
      SELECT COUNT(*) AS count, MIN(length(key)) AS key_length
      FROM cursor_signing_keys
    `).first<{ count: number; key_length: number }>();
    expect(keyRow).toEqual({ count: 1, key_length: 32 });
  });

  it("does not leak another repository with the same parent and name", async () => {
    const first = await seedCatalogFixture();
    const second = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
    const directories = new D1Directories(env.DB);

    await publishFile(catalog, first, "com/acme/demo/1.0/demo-1.0.jar", "e");
    await publishFile(catalog, second, "com/acme/demo/1.0/demo-1.0.jar", "f");

    const page = await directories.listPage({
      repositoryId: first.repository.id,
      parentPath: parseDecodedLogicalPath("com/acme/demo/1.0"),
      cursor: null,
      limit: 100,
    });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.path).toBe("com/acme/demo/1.0/demo-1.0.jar");
  });

  it("uses exact BINARY parent equality for a long canonical prefix", async () => {
    const fixture = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
    const directories = new D1Directories(env.DB);
    const segment = "p".repeat(220);
    const longPrefix = [segment, segment, segment, segment].join("/");
    const path = `${longPrefix}/artifact-1.0.jar`;

    expect(new TextEncoder().encode(longPrefix).byteLength).toBeLessThanOrEqual(1_024);
    await publishFile(catalog, fixture, path, "1");

    const page = await directories.listPage({
      repositoryId: fixture.repository.id,
      parentPath: parseDecodedLogicalPath(longPrefix),
      cursor: null,
      limit: 10,
    });
    expect(page.items).toEqual([
      {
        kind: "file",
        name: "artifact-1.0.jar",
        path,
        size: 128,
        etag: `"${"1".repeat(64)}"`,
        updatedAt: expect.any(Number),
      },
    ]);
  });

  it("rejects unbounded or malformed listing inputs", async () => {
    const fixture = await seedCatalogFixture();
    const directories = new D1Directories(env.DB);

    await expect(
      directories.listPage({
        repositoryId: fixture.repository.id,
        parentPath: parseDecodedLogicalPath("com/acme"),
        cursor: null,
        limit: 101,
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });
});
