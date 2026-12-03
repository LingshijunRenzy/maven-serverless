import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";

import { D1Catalog } from "../../../src/adapters/d1/catalog";
import { D1GcCatalog, GC_CLAIM_PARAMETER_COUNT, GC_CLAIM_SQL } from "../../../src/adapters/d1/gc";
import { R2ArtifactStore } from "../../../src/adapters/r2/store";
import { GarbageCollectionService } from "../../../src/application/gc";
import worker, { scheduled } from "../../../src/index";
import {
  authorizedUpload,
  cleanupCatalog,
  DEFAULT_NOW,
  seedCatalogFixture,
  storedObject,
} from "../d1/fixtures";

const GC_LIMIT = { now: DEFAULT_NOW, limit: 49 } as const;
const trackedKeys = new Set<string>();

function gc(db: D1Database, options: ConstructorParameters<typeof D1GcCatalog>[1] = {}) {
  return new D1GcCatalog(db, options);
}

function commitThenThrowOnGcClaim(db: D1Database): D1Database {
  const wrapStatement = (
    statement: D1PreparedStatement,
    throwAfterAll: boolean,
  ): D1PreparedStatement =>
    new Proxy(statement, {
      get(target, property) {
        if (property === "bind") {
          return (...values: unknown[]) => wrapStatement(target.bind(...values), throwAfterAll);
        }
        if (property === "all" && throwAfterAll) {
          return async () => {
            await target.all();
            throw new Error("D1 committed the GC claim but the response was lost");
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

  return new Proxy(db, {
    get(target, property) {
      if (property === "prepare") {
        return (query: string) =>
          wrapStatement(target.prepare(query), query.includes("UPDATE upload_operations AS o"));
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function readyObject(
  path: string,
  variant: string,
): Promise<{
  readonly fixture: Awaited<ReturnType<typeof seedCatalogFixture>>;
  readonly catalog: D1Catalog;
  readonly operation: Awaited<ReturnType<D1Catalog["reserve"]>>;
  readonly input: ReturnType<typeof authorizedUpload>;
}> {
  const fixture = await seedCatalogFixture();
  const catalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
  const input = authorizedUpload(fixture, path);
  const operation = await catalog.reserve(input);
  await catalog.markUploading(operation.id, null);
  const object = await env.R2_ARTIFACTS.put(operation.objectKey, new Uint8Array([1, 2, 3]));
  if (object === null) {
    throw new Error("R2 did not store the GC fixture object");
  }
  await catalog.markObjectReady(operation.id, {
    ...storedObject(operation.objectKey, variant),
    r2Etag: object.etag,
  });
  trackedKeys.add(operation.objectKey);
  return { fixture, catalog, operation, input };
}

async function operationRow(id: string) {
  return env.DB.prepare(`
    SELECT state, gc_claim_id, gc_attempts, gc_retry_at, gc_storage_cleaned_at,
      gc_collected_at, gc_last_error, gc_lease_until, gc_quarantine_until,
      gc_exhausted_at, gc_due_at
    FROM upload_operations
    WHERE id = ?
  `)
    .bind(id)
    .first<{
      state: string;
      gc_claim_id: string | null;
      gc_attempts: number;
      gc_retry_at: number | null;
      gc_storage_cleaned_at: number | null;
      gc_collected_at: number | null;
      gc_last_error: string | null;
      gc_lease_until: number | null;
      gc_quarantine_until: number | null;
      gc_exhausted_at: number | null;
      gc_due_at: number | null;
    }>();
}

describe("CP08 GC claim and finalize", { concurrent: false }, () => {
  afterEach(async () => {
    await cleanupCatalog();
    for (const objectKey of trackedKeys) {
      await env.R2_ARTIFACTS.delete(objectKey);
    }
    trackedKeys.clear();
  });

  it("claims only after expiry and deletes an unreferenced completed object", async () => {
    const { fixture, operation, input } = await readyObject("com/acme/gc/1.0/gc-1.0.jar", "a");
    const garbageCatalog = gc(env.DB);
    const store = new R2ArtifactStore(env.R2_ARTIFACTS);
    const service = new GarbageCollectionService({ catalog: garbageCatalog, store });

    expect(await garbageCatalog.claimGarbage(GC_LIMIT)).toEqual([]);
    expect(await env.R2_ARTIFACTS.head(operation.objectKey)).not.toBeNull();

    const firstRun = await service.run(operation.expiresAt);
    expect(firstRun).toEqual({
      claimed: 1,
      collected: 0,
      retryScheduled: 0,
      exhausted: 0,
      claimLost: 0,
      quarantined: 1,
    });
    expect(firstRun.collected).toBe(0);
    expect(await env.R2_ARTIFACTS.head(operation.objectKey)).toBeNull();
    const quarantined = await operationRow(operation.id);
    expect(quarantined).toMatchObject({
      state: "gc_claimed",
      gc_attempts: 0,
      gc_retry_at: null,
      gc_last_error: null,
      gc_lease_until: null,
      gc_collected_at: null,
    });
    if (
      quarantined?.gc_quarantine_until === null ||
      quarantined?.gc_quarantine_until === undefined
    ) {
      throw new Error("Missing GC quarantine timestamp");
    }

    const secondRun = await service.run(quarantined.gc_quarantine_until);
    expect(secondRun.collected).toBe(1);
    expect(await operationRow(operation.id)).toMatchObject({
      state: "collected",
      gc_attempts: 0,
      gc_retry_at: null,
      gc_last_error: null,
      gc_collected_at: quarantined.gc_quarantine_until,
    });
    expect(
      await env.DB.prepare(
        "SELECT action, outcome FROM audit_events WHERE repository_id = ? ORDER BY id",
      )
        .bind(fixture.repository.id)
        .all<{ action: string; outcome: string }>(),
    ).toMatchObject({
      results: [{ action: "gc.collect", outcome: "collected" }],
    });
    expect(
      await gc(env.DB).claimGarbage({
        now: quarantined.gc_quarantine_until,
        limit: 49,
      }),
    ).toEqual([]);
    expect((await operationRow(operation.id))?.state).toBe("collected");
    expect(input.path).toBe(operation.path);
  });

  it("blocks GC while an uploading source lease is active", async () => {
    const fixture = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB, {
      now: () => DEFAULT_NOW,
      sourceLeaseTtlMs: 1_000,
    });
    const input = authorizedUpload(fixture, "com/acme/gc/source/1.0/source-1.0.jar");
    const operation = await catalog.reserve(input);
    await catalog.markUploading(operation.id, null);
    const lease = await env.DB.prepare(`
      SELECT source_lease_until FROM upload_operations WHERE id = ?
    `)
      .bind(operation.id)
      .first<{ source_lease_until: number }>();
    if (lease === null) {
      throw new Error("Missing source lease fixture");
    }
    await env.DB.prepare("UPDATE upload_operations SET expires_at = created_at WHERE id = ?")
      .bind(operation.id)
      .run();

    expect(
      await gc(env.DB).claimGarbage({
        now: lease.source_lease_until - 1,
        limit: 1,
      }),
    ).toEqual([]);
    expect(
      await gc(env.DB).claimGarbage({
        now: lease.source_lease_until,
        limit: 1,
      }),
    ).toHaveLength(1);
  });

  it("collects an object whose source worker dies after R2 completes", async () => {
    const fixture = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB, {
      now: () => DEFAULT_NOW,
      sourceLeaseTtlMs: 1_000,
    });
    const input = authorizedUpload(fixture, "com/acme/gc/source-death/1.0/source-death-1.0.jar");
    const operation = await catalog.reserve(input);
    await catalog.markUploading(operation.id, null);
    await env.R2_ARTIFACTS.put(operation.objectKey, new Uint8Array([1, 2, 3]));
    trackedKeys.add(operation.objectKey);
    const lease = await env.DB.prepare(`
      SELECT source_lease_until FROM upload_operations WHERE id = ?
    `)
      .bind(operation.id)
      .first<{ source_lease_until: number }>();
    if (lease === null) {
      throw new Error("Missing source lease fixture");
    }
    await env.DB.prepare("UPDATE upload_operations SET expires_at = created_at WHERE id = ?")
      .bind(operation.id)
      .run();

    const garbageCatalog = gc(env.DB, {
      leaseMs: 1_000,
      quarantineMs: 1_000,
    });
    const service = new GarbageCollectionService({
      catalog: garbageCatalog,
      store: new R2ArtifactStore(env.R2_ARTIFACTS),
    });
    expect((await service.run(lease.source_lease_until)).quarantined).toBe(1);
    const quarantined = await operationRow(operation.id);
    if (
      quarantined?.gc_quarantine_until === null ||
      quarantined?.gc_quarantine_until === undefined
    ) {
      throw new Error("Missing source-death quarantine timestamp");
    }
    expect((await service.run(quarantined.gc_quarantine_until)).collected).toBe(1);
    expect(await env.R2_ARTIFACTS.head(operation.objectKey)).toBeNull();
  });

  it("keeps the claim ID stable during the lease and reclaims only after it expires", async () => {
    const { operation } = await readyObject("com/acme/gc/lease/1.0/lease-1.0.jar", "a");
    const garbageCatalog = gc(env.DB, {
      leaseMs: 1_000,
      quarantineMs: 1_000,
    });
    const first = await garbageCatalog.claimGarbage({
      now: operation.expiresAt,
      limit: 1,
    });
    expect(first).toHaveLength(1);
    const firstClaim = first[0];
    if (firstClaim === undefined) {
      throw new Error("Missing first lease claim");
    }
    if (firstClaim.leaseUntil === null) {
      throw new Error("First claim did not receive a lease");
    }
    const duringLease = await garbageCatalog.claimGarbage({
      now: operation.expiresAt,
      limit: 1,
    });
    expect(duringLease).toEqual([]);
    expect((await operationRow(operation.id))?.gc_claim_id).toBe(firstClaim.claimId);

    const afterLease = await garbageCatalog.claimGarbage({
      now: firstClaim.leaseUntil,
      limit: 1,
    });
    expect(afterLease).toHaveLength(1);
    expect(afterLease[0]?.claimId).not.toBe(firstClaim.claimId);
    expect((await operationRow(operation.id))?.gc_claim_id).toBe(afterLease[0]?.claimId);
  });

  it("allows only one of two simultaneous same-time claims", async () => {
    const { operation } = await readyObject("com/acme/gc/concurrent/1.0/concurrent-1.0.jar", "a");
    const garbageCatalog = gc(env.DB);
    const [left, right] = await Promise.all([
      garbageCatalog.claimGarbage({ now: operation.expiresAt, limit: 1 }),
      garbageCatalog.claimGarbage({ now: operation.expiresAt, limit: 1 }),
    ]);

    expect(left.length + right.length).toBe(1);
    const winner = left[0] ?? right[0];
    expect((await operationRow(operation.id))?.gc_claim_id).toBe(winner?.claimId);
  });

  it("counts expired abandoned leases as attempts and exhausts without endless zero-attempt reclaim", async () => {
    const { operation } = await readyObject("com/acme/gc/liveness/1.0/liveness-1.0.jar", "a");
    const garbageCatalog = gc(env.DB, {
      leaseMs: 1_000,
      maxAttempts: 2,
      backoffBaseMs: 1_000,
      backoffCapMs: 1_000,
    });
    const first = await garbageCatalog.claimGarbage({
      now: operation.expiresAt,
      limit: 1,
    });
    expect(first).toHaveLength(1);
    expect((await operationRow(operation.id))?.gc_attempts).toBe(0);

    const reclaim = await garbageCatalog.claimGarbage({
      now: operation.expiresAt + 1_000,
      limit: 1,
    });
    expect(reclaim).toHaveLength(1);
    expect((await operationRow(operation.id))?.gc_attempts).toBe(1);

    const exhausted = await garbageCatalog.claimGarbage({
      now: operation.expiresAt + 2_000,
      limit: 1,
    });
    expect(exhausted).toEqual([]);
    expect(await operationRow(operation.id)).toMatchObject({
      state: "gc_claimed",
      gc_attempts: 2,
      gc_lease_until: null,
      gc_exhausted_at: operation.expiresAt + 2_000,
      gc_last_error: "LEASE_EXPIRED",
      gc_collected_at: null,
    });
    expect(
      await env.DB.prepare(`
        SELECT action, outcome FROM audit_events
        WHERE repository_id = (SELECT repository_id FROM upload_operations WHERE id = ?)
        ORDER BY id
      `)
        .bind(operation.id)
        .all<{ action: string; outcome: string }>(),
    ).toMatchObject({
      results: [{ action: "gc.exhausted", outcome: "LEASE_EXPIRED" }],
    });
    expect(
      await garbageCatalog.claimGarbage({
        now: operation.expiresAt + 10_000,
        limit: 1,
      }),
    ).toEqual([]);
  });

  it("reconciles a committed claim when the D1 response is lost", async () => {
    const { operation } = await readyObject("com/acme/gc/ambiguous/1.0/ambiguous-1.0.jar", "a");
    const garbageCatalog = gc(commitThenThrowOnGcClaim(env.DB));

    const claims = await garbageCatalog.claimGarbage({
      now: operation.expiresAt,
      limit: 1,
    });

    expect(claims).toHaveLength(1);
    expect((await operationRow(operation.id))?.gc_claim_id).toBe(claims[0]?.claimId);
    expect((await operationRow(operation.id))?.state).toBe("gc_claimed");
  });

  it("makes publish and GC mutually exclusive when their D1 batches race", async () => {
    const { catalog, operation, input } = await readyObject(
      "com/acme/gc/race/1.0/race-1.0.jar",
      "b",
    );
    const garbageCatalog = gc(env.DB);
    const publish = catalog.publish(operation.id, input.conditions);
    const claim = garbageCatalog.claimGarbage({ now: operation.expiresAt, limit: 1 });
    const [publishResult, claimResult] = await Promise.allSettled([publish, claim]);

    const published = publishResult.status === "fulfilled";
    const claimed = claimResult.status === "fulfilled" && claimResult.value.length === 1;
    expect(Number(published) + Number(claimed)).toBe(1);

    if (claimed) {
      await expect(catalog.publish(operation.id, input.conditions)).rejects.toMatchObject({
        code: "INVALID_STATE",
      });
      expect((await operationRow(operation.id))?.state).toBe("gc_claimed");
    } else {
      expect((await operationRow(operation.id))?.state).toBe("published");
    }
  });

  it("rejects publication after a committed claim even with an older publisher clock", async () => {
    const { operation, input } = await readyObject("com/acme/gc/claimed/1.0/claimed-1.0.jar", "b");
    const claim = await gc(env.DB).claimGarbage({
      now: operation.expiresAt,
      limit: 1,
    });
    expect(claim).toHaveLength(1);

    const oldClockCatalog = new D1Catalog(env.DB, {
      now: () => operation.expiresAt - 1,
    });
    await expect(oldClockCatalog.publish(operation.id, input.conditions)).rejects.toMatchObject({
      code: "INVALID_STATE",
    });
    expect((await operationRow(operation.id))?.state).toBe("gc_claimed");
  });

  it("never claims the current published object or a retired object inside grace", async () => {
    const {
      catalog,
      operation: first,
      input,
    } = await readyObject("com/acme/gc/grace/1.0/grace-1.0.jar", "c");
    await catalog.publish(first.id, input.conditions);

    const garbageCatalog = gc(env.DB, {
      retiredGraceMs: 86_400_000,
    });
    expect(
      await garbageCatalog.claimGarbage({
        now: first.expiresAt + 86_400_000,
        limit: 49,
      }),
    ).toEqual([]);
    expect(await catalog.findFile(first.repositoryId, first.path)).not.toBeNull();
    expect(await env.R2_ARTIFACTS.head(first.objectKey)).not.toBeNull();
  });

  it("refuses to claim even an expired operation while a files pointer references it", async () => {
    const { fixture, operation } = await readyObject(
      "com/acme/gc/referenced/1.0/referenced-1.0.jar",
      "c",
    );
    const stored = storedObject(operation.objectKey, "c");
    const parentPath = operation.path.slice(0, operation.path.lastIndexOf("/"));
    const name = operation.path.slice(operation.path.lastIndexOf("/") + 1);
    await env.DB.prepare(`
      INSERT INTO files (
        repository_id, path, upload_id, object_key, parent_path, name, size,
        md5, sha1, sha256, sha512, content_type, committed_at, revision
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'application/octet-stream', ?, 1)
    `)
      .bind(
        fixture.repository.id,
        operation.path,
        operation.id,
        operation.objectKey,
        parentPath,
        name,
        stored.size,
        stored.digests.md5,
        stored.digests.sha1,
        stored.digests.sha256,
        stored.digests.sha512,
        DEFAULT_NOW,
      )
      .run();

    expect(
      await gc(env.DB).claimGarbage({
        now: operation.expiresAt,
        limit: 49,
      }),
    ).toEqual([]);
    expect((await operationRow(operation.id))?.state).toBe("object_ready");
    expect(await env.R2_ARTIFACTS.head(operation.objectKey)).not.toBeNull();
  });

  it("claims a retired unreferenced object only after grace while preserving the current pointer object", async () => {
    const fixture = await seedCatalogFixture();
    let now = DEFAULT_NOW;
    const catalog = new D1Catalog(env.DB, { now: () => now });
    const input = authorizedUpload(fixture, "com/acme/gc/retired/1.0/retired-1.0.jar");
    const first = await catalog.reserve(input);
    await catalog.markUploading(first.id, null);
    const firstObject = await env.R2_ARTIFACTS.put(first.objectKey, new Uint8Array([1, 2, 3]));
    if (firstObject === null) {
      throw new Error("R2 did not store the first retired fixture object");
    }
    trackedKeys.add(first.objectKey);
    await catalog.markObjectReady(first.id, {
      ...storedObject(first.objectKey, "f"),
      r2Etag: firstObject.etag,
    });
    await catalog.publish(first.id, input.conditions);

    now += 1_000;
    const retry = await catalog.reserve(input);
    await catalog.markUploading(retry.id, null);
    const retryObject = await env.R2_ARTIFACTS.put(retry.objectKey, new Uint8Array([1, 2, 3]));
    if (retryObject === null) {
      throw new Error("R2 did not store the retired fixture object");
    }
    trackedKeys.add(retry.objectKey);
    await catalog.markObjectReady(retry.id, {
      ...storedObject(retry.objectKey, "f"),
      r2Etag: retryObject.etag,
    });
    await catalog.publish(retry.id, input.conditions);
    const retired = await catalog.findOperation(retry.id);
    expect(retired).toMatchObject({ state: "retired", retiredAt: now });
    if (retired?.retiredAt === null || retired?.retiredAt === undefined) {
      throw new Error("Missing retired-at timestamp");
    }

    const garbageCatalog = gc(env.DB, { retiredGraceMs: 10_000 });
    const artifactStore = new R2ArtifactStore(env.R2_ARTIFACTS);
    const activeDownload = await artifactStore.read(retry.objectKey);
    if (activeDownload === null) {
      throw new Error("Missing retired object for the active-download assertion");
    }
    expect(
      await garbageCatalog.claimGarbage({
        now: retired.retiredAt + 9_999,
        limit: 49,
      }),
    ).toEqual([]);
    const service = new GarbageCollectionService({
      catalog: garbageCatalog,
      store: new R2ArtifactStore(env.R2_ARTIFACTS),
    });
    const firstRun = await service.run(retired.retiredAt + 10_000);
    expect(firstRun.quarantined).toBe(1);
    const quarantined = await operationRow(retry.id);
    if (
      quarantined?.gc_quarantine_until === null ||
      quarantined?.gc_quarantine_until === undefined
    ) {
      throw new Error("Missing retired GC quarantine timestamp");
    }
    const secondRun = await service.run(quarantined.gc_quarantine_until);

    expect(secondRun.collected).toBe(1);
    expect((await operationRow(first.id))?.state).toBe("published");
    expect((await operationRow(retry.id))?.state).toBe("collected");
    expect(await env.R2_ARTIFACTS.head(first.objectKey)).not.toBeNull();
    expect(await env.R2_ARTIFACTS.head(retry.objectKey)).toBeNull();
    const downloaded = [];
    for await (const chunk of activeDownload.body) {
      downloaded.push(...chunk);
    }
    expect(new Uint8Array(downloaded)).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("keeps an already-started stream readable through replace and grace-period GC", async () => {
    const fixture = await seedCatalogFixture({ allowRedeploy: true });
    const catalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
    const input = authorizedUpload(fixture, "com/acme/gc/stream/1.0/stream-1.0.jar");
    const firstBytes = new Uint8Array(2 * 1024 * 1024);
    for (let index = 0; index < firstBytes.length; index += 1) {
      firstBytes[index] = index % 251;
    }
    const secondBytes = new Uint8Array(firstBytes);
    secondBytes[secondBytes.length - 1] = 255;

    const publish = async (bytes: Uint8Array, variant: "a" | "b") => {
      const operation = await catalog.reserve(input);
      await catalog.markUploading(operation.id, null);
      const object = await env.R2_ARTIFACTS.put(operation.objectKey, bytes);
      if (object === null) {
        throw new Error("R2 did not store the streaming GC fixture object");
      }
      trackedKeys.add(operation.objectKey);
      await catalog.markObjectReady(operation.id, {
        ...storedObject(operation.objectKey, variant, bytes.byteLength),
        r2Etag: object.etag,
      });
      const outcome = await catalog.publish(operation.id, input.conditions);
      return { operation, outcome };
    };

    const first = await publish(firstBytes, "a");
    const store = new R2ArtifactStore(env.R2_ARTIFACTS);
    const activeDownload = await store.read(first.operation.objectKey);
    if (activeDownload === null) {
      throw new Error("Missing first object stream");
    }
    const reader = activeDownload.body.getReader();
    const firstChunk = await reader.read();
    expect(firstChunk.done).toBe(false);

    const second = await publish(secondBytes, "b");
    expect(first.outcome.kind).toBe("created");
    expect(second.outcome.kind).toBe("replaced");
    const retired = await catalog.findOperation(first.operation.id);
    expect(retired?.state).toBe("retired");
    if (retired?.retiredAt === null || retired?.retiredAt === undefined) {
      throw new Error("Missing streaming fixture retirement timestamp");
    }

    const garbageCatalog = gc(env.DB, { retiredGraceMs: 10_000 });
    expect(
      await garbageCatalog.claimGarbage({
        now: retired.retiredAt + 9_999,
        limit: 49,
      }),
    ).toEqual([]);
    expect(await env.R2_ARTIFACTS.head(first.operation.objectKey)).not.toBeNull();

    const chunks: Buffer[] = firstChunk.value === undefined ? [] : [Buffer.from(firstChunk.value)];
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      chunks.push(Buffer.from(chunk.value));
    }
    expect(activeDownload.fullSize).toBe(firstBytes.byteLength);
    expect(Buffer.concat(chunks).equals(Buffer.from(firstBytes))).toBe(true);

    const service = new GarbageCollectionService({
      catalog: garbageCatalog,
      store,
    });
    const firstGcRun = await service.run(retired.retiredAt + 10_000);
    expect(firstGcRun.quarantined).toBe(1);
    const retiredRow = await operationRow(first.operation.id);
    if (retiredRow?.gc_quarantine_until === null || retiredRow?.gc_quarantine_until === undefined) {
      throw new Error("Missing streaming fixture GC quarantine timestamp");
    }
    const secondGcRun = await service.run(retiredRow.gc_quarantine_until);
    expect(secondGcRun.collected).toBe(1);
    expect(await env.R2_ARTIFACTS.head(first.operation.objectKey)).toBeNull();
    expect(await env.R2_ARTIFACTS.head(second.operation.objectKey)).not.toBeNull();
    expect((await catalog.findFile(fixture.repository.id, input.path))?.uploadId).toBe(
      second.operation.id,
    );
  });

  it("aborts an incomplete multipart only after the claim is visible", async () => {
    const fixture = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
    const input = authorizedUpload(fixture, "com/acme/gc/multipart/1.0/multipart-1.0.jar");
    const operation = await catalog.reserve(input);
    await catalog.markUploading(operation.id, null);
    const upload = await env.R2_ARTIFACTS.createMultipartUpload(operation.objectKey);
    await catalog.recordMultipartId(operation.id, upload.uploadId);
    trackedKeys.add(operation.objectKey);

    const baseStore = new R2ArtifactStore(env.R2_ARTIFACTS);
    const observed: string[] = [];
    const store = {
      async head(key: string) {
        observed.push("head");
        return baseStore.head(key);
      },
      async delete(key: string) {
        observed.push("delete");
        return baseStore.delete(key);
      },
      async abortMultipart(key: string, multipartId: string) {
        const row = await operationRow(operation.id);
        observed.push(`abort:${row?.state ?? "missing"}`);
        return baseStore.abortMultipart(key, multipartId);
      },
    };
    const service = new GarbageCollectionService({
      catalog: gc(env.DB),
      store,
    });

    const firstRun = await service.run(operation.expiresAt);
    expect(firstRun.quarantined).toBe(1);
    expect(observed).toEqual(["abort:gc_claimed", "head"]);
    const quarantined = await operationRow(operation.id);
    expect(await operationRow(operation.id)).toMatchObject({
      state: "gc_claimed",
      gc_collected_at: null,
    });
    expect(quarantined?.gc_storage_cleaned_at).not.toBeNull();
    expect(await env.R2_ARTIFACTS.head(operation.objectKey)).toBeNull();
    if (
      quarantined?.gc_quarantine_until === null ||
      quarantined?.gc_quarantine_until === undefined
    ) {
      throw new Error("Missing multipart GC quarantine timestamp");
    }

    const secondRun = await service.run(quarantined.gc_quarantine_until);
    expect(secondRun.collected).toBe(1);
    expect(observed).toEqual(["abort:gc_claimed", "head", "abort:gc_claimed", "head", "head"]);

    await service.run(quarantined.gc_quarantine_until + 1);
    expect(observed).toEqual(["abort:gc_claimed", "head", "abort:gc_claimed", "head", "head"]);
  });

  it("keeps multipart abort retries idempotent", async () => {
    const objectKey = `repositories/gc/objects/idempotent-${crypto.randomUUID()}`;
    trackedKeys.add(objectKey);
    const store = new R2ArtifactStore(env.R2_ARTIFACTS);
    const upload = await env.R2_ARTIFACTS.createMultipartUpload(objectKey);

    await store.abortMultipart(objectKey, upload.uploadId);
    await expect(store.abortMultipart(objectKey, upload.uploadId)).resolves.toBeUndefined();
    expect(await env.R2_ARTIFACTS.head(objectKey)).toBeNull();
  });

  it("retries a multipart abort when the runtime cannot prove it is missing", async () => {
    const fixture = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
    const input = authorizedUpload(fixture, "com/acme/gc/missing/1.0/missing-1.0.jar");
    const operation = await catalog.reserve(input);
    await catalog.markUploading(operation.id, null);
    await catalog.recordMultipartId(operation.id, `missing-${crypto.randomUUID()}`);
    trackedKeys.add(operation.objectKey);

    const baseStore = new R2ArtifactStore(env.R2_ARTIFACTS);
    let abortCalls = 0;
    const store = {
      head: (key: string) => baseStore.head(key),
      delete: (key: string) => baseStore.delete(key),
      abortMultipart: async (key: string, multipartId: string) => {
        abortCalls += 1;
        return baseStore.abortMultipart(key, multipartId);
      },
    };
    const garbageCatalog = gc(env.DB, { quarantineMs: 1_000 });
    const service = new GarbageCollectionService({ catalog: garbageCatalog, store });

    const firstRun = await service.run(operation.expiresAt);
    expect(firstRun).toEqual({
      claimed: 1,
      collected: 0,
      retryScheduled: 1,
      exhausted: 0,
      claimLost: 0,
      quarantined: 0,
    });
    expect(abortCalls).toBe(1);
    expect(await operationRow(operation.id)).toMatchObject({
      state: "gc_claimed",
      gc_attempts: 1,
      gc_exhausted_at: null,
      gc_retry_at: operation.expiresAt + 60_000,
    });
  });

  it("backs off genuine multipart abort failures and emits exhaustion", async () => {
    const fixture = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
    const input = authorizedUpload(fixture, "com/acme/gc/abort-failure/1.0/abort-failure-1.0.jar");
    const operation = await catalog.reserve(input);
    await catalog.markUploading(operation.id, null);
    const upload = await env.R2_ARTIFACTS.createMultipartUpload(operation.objectKey);
    await catalog.recordMultipartId(operation.id, upload.uploadId);
    trackedKeys.add(operation.objectKey);
    const baseStore = new R2ArtifactStore(env.R2_ARTIFACTS);
    const store = {
      head: (key: string) => baseStore.head(key),
      delete: (key: string) => baseStore.delete(key),
      abortMultipart: async () => {
        throw Object.assign(new Error("permission denied"), {
          code: "MULTIPART_ABORT_FAILED",
        });
      },
    };
    const garbageCatalog = gc(env.DB, {
      maxAttempts: 2,
      backoffBaseMs: 1_000,
      backoffCapMs: 1_000,
    });
    const service = new GarbageCollectionService({ catalog: garbageCatalog, store });

    expect((await service.run(operation.expiresAt)).retryScheduled).toBe(1);
    expect(await operationRow(operation.id)).toMatchObject({
      gc_attempts: 1,
      gc_retry_at: operation.expiresAt + 1_000,
      gc_storage_cleaned_at: null,
      state: "gc_claimed",
    });
    expect((await service.run(operation.expiresAt + 1_000)).exhausted).toBe(1);
    expect(await operationRow(operation.id)).toMatchObject({
      gc_attempts: 2,
      gc_last_error: "MULTIPART_ABORT_FAILED",
      gc_storage_cleaned_at: null,
      state: "gc_claimed",
    });
    expect(
      await env.DB.prepare(`
        SELECT action, outcome FROM audit_events
        WHERE repository_id = ? AND action IN ('gc.retry', 'gc.exhausted')
        ORDER BY id
      `)
        .bind(fixture.repository.id)
        .all(),
    ).toMatchObject({
      results: [
        { action: "gc.retry", outcome: "MULTIPART_ABORT_FAILED" },
        { action: "gc.exhausted", outcome: "MULTIPART_ABORT_FAILED" },
      ],
    });

    await baseStore.abortMultipart(operation.objectKey, upload.uploadId);
  });

  it("treats an idempotent already-aborted multipart response as success", async () => {
    const fixture = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
    const input = authorizedUpload(fixture, "com/acme/gc/aborted/1.0/aborted-1.0.jar");
    const operation = await catalog.reserve(input);
    await catalog.markUploading(operation.id, null);
    const upload = await env.R2_ARTIFACTS.createMultipartUpload(operation.objectKey);
    await upload.abort();
    await catalog.recordMultipartId(operation.id, upload.uploadId);
    trackedKeys.add(operation.objectKey);

    const garbageCatalog = gc(env.DB, { quarantineMs: 1_000 });
    const service = new GarbageCollectionService({
      catalog: garbageCatalog,
      store: new R2ArtifactStore(env.R2_ARTIFACTS),
    });
    const firstRun = await service.run(operation.expiresAt);
    expect(firstRun.quarantined).toBe(1);
    const quarantined = await operationRow(operation.id);
    if (
      quarantined?.gc_quarantine_until === null ||
      quarantined?.gc_quarantine_until === undefined
    ) {
      throw new Error("Missing already-aborted quarantine timestamp");
    }
    const secondRun = await service.run(quarantined.gc_quarantine_until);

    expect(secondRun.collected).toBe(1);
    expect((await operationRow(operation.id))?.state).toBe("collected");
  });

  it("catches a multipart completion that lands after the first cleanup pass", async () => {
    const fixture = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
    const input = authorizedUpload(fixture, "com/acme/gc/late/1.0/late-1.0.jar");
    const operation = await catalog.reserve(input);
    await catalog.markUploading(operation.id, null);
    const upload = await env.R2_ARTIFACTS.createMultipartUpload(operation.objectKey);
    const part = await upload.uploadPart(1, new Uint8Array([7]));
    await catalog.recordMultipartId(operation.id, upload.uploadId);
    trackedKeys.add(operation.objectKey);

    const ambiguousStore = {
      abortMultipart: async () => undefined,
      head: async () => null,
      delete: async () => undefined,
    };
    const garbageCatalog = gc(env.DB, {
      leaseMs: 1_000,
      quarantineMs: 1_000,
    });
    const service = new GarbageCollectionService({
      catalog: garbageCatalog,
      store: ambiguousStore,
    });
    const firstRun = await service.run(operation.expiresAt);
    expect(firstRun.quarantined).toBe(1);

    await upload.complete([part]);
    expect(await env.R2_ARTIFACTS.head(operation.objectKey)).not.toBeNull();
    const quarantined = await operationRow(operation.id);
    if (
      quarantined?.gc_quarantine_until === null ||
      quarantined?.gc_quarantine_until === undefined
    ) {
      throw new Error("Missing late-complete quarantine timestamp");
    }
    const secondRun = await new GarbageCollectionService({
      catalog: garbageCatalog,
      store: new R2ArtifactStore(env.R2_ARTIFACTS),
    }).run(quarantined.gc_quarantine_until);

    expect(secondRun.collected).toBe(1);
    expect(await env.R2_ARTIFACTS.head(operation.objectKey)).toBeNull();
    expect((await operationRow(operation.id))?.state).toBe("collected");
  });

  it("keeps R2 failures retryable with bounded backoff and no false collected state", async () => {
    const { operation } = await readyObject("com/acme/gc/retry/1.0/retry-1.0.jar", "d");
    const baseStore = new R2ArtifactStore(env.R2_ARTIFACTS);
    let failures = 1;
    const store = {
      head: (key: string) => baseStore.head(key),
      delete: async (key: string) => {
        if (failures > 0) {
          failures -= 1;
          throw Object.assign(new Error("delete failed"), { code: "R2_DELETE_ERROR" });
        }
        return baseStore.delete(key);
      },
      abortMultipart: (key: string, multipartId: string) =>
        baseStore.abortMultipart(key, multipartId),
    };
    const garbageCatalog = gc(env.DB, {
      maxAttempts: 2,
      backoffBaseMs: 1_000,
      backoffCapMs: 1_000,
    });
    const service = new GarbageCollectionService({
      catalog: garbageCatalog,
      store,
    });

    const firstRun = await service.run(operation.expiresAt);
    expect(firstRun.retryScheduled).toBe(1);
    expect(await operationRow(operation.id)).toMatchObject({
      state: "gc_claimed",
      gc_attempts: 1,
      gc_retry_at: operation.expiresAt + 1_000,
      gc_storage_cleaned_at: null,
      gc_collected_at: null,
      gc_last_error: "R2_DELETE_ERROR",
    });
    expect(await env.R2_ARTIFACTS.head(operation.objectKey)).not.toBeNull();

    expect(
      await garbageCatalog.claimGarbage({
        now: operation.expiresAt + 999,
        limit: 49,
      }),
    ).toEqual([]);
    const secondRun = await service.run(operation.expiresAt + 1_000);
    expect(secondRun.quarantined).toBe(1);
    const quarantined = await operationRow(operation.id);
    expect(quarantined).toMatchObject({
      state: "gc_claimed",
      gc_attempts: 1,
      gc_retry_at: null,
      gc_collected_at: null,
    });
    if (
      quarantined?.gc_quarantine_until === null ||
      quarantined?.gc_quarantine_until === undefined
    ) {
      throw new Error("Missing retry GC quarantine timestamp");
    }
    const thirdRun = await service.run(quarantined.gc_quarantine_until);
    expect(thirdRun.collected).toBe(1);
    expect(await operationRow(operation.id)).toMatchObject({
      state: "collected",
      gc_attempts: 1,
      gc_retry_at: null,
      gc_collected_at: quarantined.gc_quarantine_until,
    });
  });

  it("skips repeated R2 cleanup after the cleanup marker commits but collection does not", async () => {
    const { operation } = await readyObject("com/acme/gc/cleaned/1.0/cleaned-1.0.jar", "d");
    const garbageCatalog = gc(env.DB);
    const baseStore = new R2ArtifactStore(env.R2_ARTIFACTS);
    const [claim] = await garbageCatalog.claimGarbage({
      now: operation.expiresAt,
      limit: 1,
    });
    if (claim === undefined) {
      throw new Error("Missing cleanup marker fixture claim");
    }
    await baseStore.delete(operation.objectKey);
    expect(await garbageCatalog.markStorageCleaned(claim, operation.expiresAt)).toBe(true);
    const quarantined = await operationRow(operation.id);
    if (
      quarantined?.gc_quarantine_until === null ||
      quarantined?.gc_quarantine_until === undefined
    ) {
      throw new Error("Missing cleanup marker quarantine timestamp");
    }

    const store = {
      head: async () => null,
      delete: async () => undefined,
      abortMultipart: async () => {
        throw new Error("completed cleanup was repeated");
      },
    };
    const service = new GarbageCollectionService({
      catalog: garbageCatalog,
      store,
    });
    const earlyRun = await service.run(operation.expiresAt);
    expect(earlyRun.claimed).toBe(0);
    const result = await service.run(quarantined.gc_quarantine_until);

    expect(result.collected).toBe(1);
    expect((await operationRow(operation.id))?.state).toBe("collected");
  });

  it("uses capped exponential backoff between retryable failures", async () => {
    const { operation } = await readyObject("com/acme/gc/backoff/1.0/backoff-1.0.jar", "e");
    const garbageCatalog = gc(env.DB, {
      maxAttempts: 3,
      backoffBaseMs: 1_000,
      backoffCapMs: 1_500,
    });
    const [first] = await garbageCatalog.claimGarbage({
      now: operation.expiresAt,
      limit: 1,
    });
    if (first === undefined) {
      throw new Error("Missing first backoff claim");
    }
    expect(await garbageCatalog.markRetry(first, operation.expiresAt, "R2_DELETE_ERROR")).toEqual({
      attempts: 1,
      retryAt: operation.expiresAt + 1_000,
      exhaustedAt: null,
    });

    const [second] = await garbageCatalog.claimGarbage({
      now: operation.expiresAt + 1_000,
      limit: 1,
    });
    if (second === undefined) {
      throw new Error("Missing second backoff claim");
    }
    expect(
      await garbageCatalog.markRetry(second, operation.expiresAt + 1_000, "R2_DELETE_ERROR"),
    ).toEqual({
      attempts: 2,
      retryAt: operation.expiresAt + 2_500,
      exhaustedAt: null,
    });
  });

  it("stops after the configured attempt limit while retaining the claimed journal", async () => {
    const { operation } = await readyObject("com/acme/gc/exhaust/1.0/exhaust-1.0.jar", "e");
    const baseStore = new R2ArtifactStore(env.R2_ARTIFACTS);
    const store = {
      head: (key: string) => baseStore.head(key),
      delete: async () => {
        throw Object.assign(new Error("delete failed"), { code: "R2_DELETE_ERROR" });
      },
      abortMultipart: (key: string, multipartId: string) =>
        baseStore.abortMultipart(key, multipartId),
    };
    const garbageCatalog = gc(env.DB, {
      maxAttempts: 2,
      backoffBaseMs: 1_000,
      backoffCapMs: 1_000,
    });
    const service = new GarbageCollectionService({
      catalog: garbageCatalog,
      store,
    });

    await service.run(operation.expiresAt);
    const exhaustedRun = await service.run(operation.expiresAt + 1_000);
    expect(exhaustedRun.exhausted).toBe(1);
    expect(await operationRow(operation.id)).toMatchObject({
      state: "gc_claimed",
      gc_attempts: 2,
      gc_retry_at: null,
      gc_collected_at: null,
      gc_lease_until: null,
      gc_exhausted_at: operation.expiresAt + 1_000,
    });
    expect(
      await env.DB.prepare(`
        SELECT action, outcome FROM audit_events
        WHERE repository_id = (SELECT repository_id FROM upload_operations WHERE id = ?)
        ORDER BY id
      `)
        .bind(operation.id)
        .all<{ action: string; outcome: string }>(),
    ).toMatchObject({
      results: [
        { action: "gc.retry", outcome: "R2_DELETE_ERROR" },
        { action: "gc.exhausted", outcome: "R2_DELETE_ERROR" },
      ],
    });
    expect(
      await garbageCatalog.claimGarbage({
        now: operation.expiresAt + 10_000,
        limit: 49,
      }),
    ).toEqual([]);
    expect(await env.R2_ARTIFACTS.head(operation.objectKey)).not.toBeNull();
  });

  it("rejects a claim batch above 49", async () => {
    await expect(gc(env.DB).claimGarbage({ now: DEFAULT_NOW, limit: 50 })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
  });

  it("keeps claim plus finalize within the Free D1 budget at 49 items", async () => {
    const fixture = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
    for (let index = 0; index < 49; index += 1) {
      const suffix = index.toString().padStart(2, "0");
      const operation = await catalog.reserve(
        authorizedUpload(fixture, `com/acme/gc/budget/${suffix}/budget-${suffix}.jar`),
      );
      await catalog.markUploading(operation.id, null);
      trackedKeys.add(operation.objectKey);
    }

    let claimQueries = 0;
    let batchQueries = 0;
    const countedDb = new Proxy(env.DB, {
      get(target, property) {
        if (property === "prepare") {
          return (query: string) => {
            if (query.includes("UPDATE upload_operations AS o")) {
              claimQueries += 1;
            }
            return target.prepare(query);
          };
        }
        if (property === "batch") {
          return (statements: D1PreparedStatement[]) => {
            batchQueries += 1;
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const result = await new GarbageCollectionService({
      catalog: new D1GcCatalog(countedDb),
      store: new R2ArtifactStore(env.R2_ARTIFACTS),
      batchLimit: 49,
    }).run(DEFAULT_NOW + 3_600_001);

    expect(result.quarantined).toBe(49);
    expect(claimQueries).toBe(1);
    expect(batchQueries).toBe(49);
    expect(claimQueries + batchQueries).toBe(50);
  });

  it("uses the dedicated due index for the single claimed-page query", async () => {
    const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${GC_CLAIM_SQL}`)
      .bind(...Array.from({ length: GC_CLAIM_PARAMETER_COUNT }, () => DEFAULT_NOW))
      .all<{ detail: string }>();
    const details = plan.results.map((row) => row.detail);

    expect(details.some((detail) => detail.includes("upload_operations_gc_due_idx"))).toBe(true);
    expect(details.some((detail) => /^SCAN (?:o|c)$/u.test(detail))).toBe(false);
  });

  it("runs the exported scheduled handler against the real local bindings", async () => {
    const { operation } = await readyObject("com/acme/gc/scheduled/1.0/scheduled-1.0.jar", "f");
    const executionContext = {
      waitUntil() {},
      passThroughOnException() {},
      props: {},
    } as unknown as ExecutionContext;
    expect(worker.fetch).toBeTypeOf("function");
    expect(worker.scheduled).toBe(scheduled);
    await worker.scheduled(
      {
        scheduledTime: operation.expiresAt,
        cron: "* * * * *",
        noRetry() {},
      } as ScheduledController,
      env,
      executionContext,
    );

    expect(await env.R2_ARTIFACTS.head(operation.objectKey)).toBeNull();
    const quarantined = await operationRow(operation.id);
    expect(quarantined?.state).toBe("gc_claimed");
    if (
      quarantined?.gc_quarantine_until === null ||
      quarantined?.gc_quarantine_until === undefined
    ) {
      throw new Error("Missing scheduled GC quarantine timestamp");
    }
    await worker.scheduled(
      {
        scheduledTime: quarantined.gc_quarantine_until,
        cron: "* * * * *",
        noRetry() {},
      } as ScheduledController,
      env,
      executionContext,
    );
    expect((await operationRow(operation.id))?.state).toBe("collected");
  });
});
