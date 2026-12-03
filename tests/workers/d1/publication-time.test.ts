import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";

import { D1Catalog } from "../../../src/adapters/d1/catalog";
import { D1GcCatalog } from "../../../src/adapters/d1/gc";
import type { UploadOperation } from "../../../src/domain/publication";
import {
  authorizedUpload,
  catalogCounts,
  cleanupCatalog,
  DEFAULT_NOW,
  seedCatalogFixture,
  storedObject,
} from "./fixtures";

const TRANSACTION_NOW_MS_SQL = "CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER)";
const EXPIRY_DELAY_MS = 400;

interface DatabaseHooks {
  readonly beforeVersionPolicy?: () => Promise<void>;
  readonly beforeBatch?: () => Promise<void>;
}

function gatedDatabase(database: D1Database, hooks: DatabaseHooks): D1Database {
  const wrapStatement = (statement: D1PreparedStatement, sql: string): D1PreparedStatement =>
    new Proxy(statement, {
      get(target, property) {
        if (property === "bind") {
          return (...values: unknown[]) => wrapStatement(target.bind(...values), sql);
        }
        if (
          property === "first" &&
          sql.includes("SELECT version_policy FROM repositories") &&
          hooks.beforeVersionPolicy !== undefined
        ) {
          return async (columnName?: string) => {
            await hooks.beforeVersionPolicy?.();
            return columnName === undefined ? target.first() : target.first(columnName);
          };
        }
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

  return new Proxy(database, {
    get(target, property) {
      if (property === "prepare") {
        return (sql: string) => wrapStatement(target.prepare(sql), sql);
      }
      if (property === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          await hooks.beforeBatch?.();
          return target.batch(statements);
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function databaseNow(): Promise<number> {
  const row = await env.DB.prepare(`SELECT ${TRANSACTION_NOW_MS_SQL} AS now_ms`).first<{
    now_ms: number;
  }>();
  if (row === null || !Number.isSafeInteger(row.now_ms)) {
    throw new Error("D1 did not return an integer millisecond clock");
  }
  return row.now_ms;
}

async function waitUntilDatabaseTimeAtLeast(target: number): Promise<void> {
  while ((await databaseNow()) < target) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

async function operationReady(
  catalog: D1Catalog,
  input: ReturnType<typeof authorizedUpload>,
  variant: string,
): Promise<UploadOperation> {
  const operation = await catalog.reserve(input);
  await catalog.markUploading(operation.id, null);
  await catalog.markObjectReady(operation.id, storedObject(operation.objectKey, variant));
  return operation;
}

describe("D1 publication execution-time guards", { concurrent: false }, () => {
  afterEach(async () => {
    await cleanupCatalog();
  });

  it("rejects token expiry crossed while the policy lookup is paused", async () => {
    const initialNow = await databaseNow();
    const tokenExpiresAt = initialNow + EXPIRY_DELAY_MS;
    const fixture = await seedCatalogFixture({ tokenExpiresAt });
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let armed = true;
    const db = gatedDatabase(env.DB, {
      beforeVersionPolicy: async () => {
        if (!armed) {
          return;
        }
        armed = false;
        reached.resolve();
        await release.promise;
      },
    });
    const catalog = new D1Catalog(db, { now: () => initialNow });
    const input = authorizedUpload(fixture, "com/acme/policy-expiry/1.0/policy-expiry-1.0.jar");
    const operation = await operationReady(catalog, input, "a");
    const before = await catalogCounts();

    const publication = catalog.publish(operation.id, input.conditions);
    await reached.promise;
    await waitUntilDatabaseTimeAtLeast(tokenExpiresAt);
    release.resolve();

    await expect(publication).rejects.toMatchObject({ code: "TOKEN_INVALID" });
    expect(await catalogCounts()).toEqual(before);
    expect(await catalog.findFile(fixture.repository.id, input.path)).toBeNull();
    expect((await catalog.findOperation(operation.id))?.state).toBe("object_ready");
  });

  it("rejects token expiry crossed while the final D1 batch is queued", async () => {
    const initialNow = await databaseNow();
    const tokenExpiresAt = initialNow + EXPIRY_DELAY_MS;
    const fixture = await seedCatalogFixture({ tokenExpiresAt });
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let armed = false;
    const db = gatedDatabase(env.DB, {
      beforeBatch: async () => {
        if (!armed) {
          return;
        }
        armed = false;
        reached.resolve();
        await release.promise;
      },
    });
    const catalog = new D1Catalog(db, { now: () => initialNow });
    const input = authorizedUpload(fixture, "com/acme/batch-expiry/1.0/batch-expiry-1.0.jar");
    const operation = await operationReady(catalog, input, "b");
    const before = await catalogCounts();

    armed = true;
    const publication = catalog.publish(operation.id, input.conditions);
    await reached.promise;
    await waitUntilDatabaseTimeAtLeast(tokenExpiresAt);
    release.resolve();

    await expect(publication).rejects.toMatchObject({ code: "TOKEN_INVALID" });
    expect(await catalogCounts()).toEqual(before);
    expect(await catalog.findFile(fixture.repository.id, input.path)).toBeNull();
    expect((await catalog.findOperation(operation.id))?.state).toBe("object_ready");
  });

  it("rejects reservation expiry crossed while the final D1 batch is queued", async () => {
    const initialNow = await databaseNow();
    const fixture = await seedCatalogFixture();
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let armed = false;
    const db = gatedDatabase(env.DB, {
      beforeBatch: async () => {
        if (!armed) {
          return;
        }
        armed = false;
        reached.resolve();
        await release.promise;
      },
    });
    const catalog = new D1Catalog(db, { now: () => initialNow });
    const input = authorizedUpload(fixture, "com/acme/reservation-expiry/1.0/expired-1.0.jar");
    const operation = await operationReady(catalog, input, "c");
    const operationExpiresAt = (await databaseNow()) + EXPIRY_DELAY_MS;
    await env.DB.prepare("UPDATE upload_operations SET expires_at = ?, gc_due_at = ? WHERE id = ?")
      .bind(operationExpiresAt, operationExpiresAt, operation.id)
      .run();
    const before = await catalogCounts();

    armed = true;
    const publication = catalog.publish(operation.id, input.conditions);
    await reached.promise;
    await waitUntilDatabaseTimeAtLeast(operationExpiresAt);
    release.resolve();

    await expect(publication).rejects.toMatchObject({ code: "OPERATION_EXPIRED" });
    expect(await catalogCounts()).toEqual(before);
    expect(await catalog.findFile(fixture.repository.id, input.path)).toBeNull();
    expect((await catalog.findOperation(operation.id))?.state).toBe("object_ready");
  });

  it("rejects a zero source lease without a transaction-time handoff proof", async () => {
    const fixture = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB);
    const input = authorizedUpload(fixture, "com/acme/lease-expiry/1.0/lease-expiry-1.0.jar");
    const operation = await catalog.reserve(input);
    await catalog.markUploading(operation.id, null);
    const object = storedObject(operation.objectKey, "d");
    await env.DB.prepare(`
      UPDATE upload_operations
      SET state = 'object_ready',
        source_lease_until = 0,
        source_lease_closed_at = NULL,
        source_lease_handoff_until = NULL,
        stored_size = ?,
        stored_r2_etag = ?,
        stored_md5 = ?,
        stored_sha1 = ?,
        stored_sha256 = ?,
        stored_sha512 = ?
      WHERE id = ?
    `)
      .bind(
        object.size,
        object.r2Etag,
        object.digests.md5,
        object.digests.sha1,
        object.digests.sha256,
        object.digests.sha512,
        operation.id,
      )
      .run();
    const before = await catalogCounts();

    const publication = catalog.publish(operation.id, input.conditions);

    await expect(publication).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(await catalogCounts()).toEqual(before);
    expect(await catalog.findFile(fixture.repository.id, input.path)).toBeNull();
    expect((await catalog.findOperation(operation.id))?.state).toBe("object_ready");
  });

  it("rejects markObjectReady when the source lease expires before the handoff batch executes", async () => {
    const initialNow = await databaseNow();
    const fixture = await seedCatalogFixture({ allowRedeploy: true });
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let armed = false;
    const db = gatedDatabase(env.DB, {
      beforeBatch: async () => {
        if (!armed) {
          return;
        }
        armed = false;
        reached.resolve();
        await release.promise;
      },
    });
    const catalog = new D1Catalog(db, { now: () => initialNow });
    const input = authorizedUpload(fixture, "com/acme/handoff-expiry/1.0/handoff-1.0.jar");
    const first = await operationReady(catalog, input, "a");
    const original = await catalog.publish(first.id, input.conditions);

    const late = await catalog.reserve(input);
    await catalog.markUploading(late.id, null);
    const sourceLeaseExpiresAt = (await databaseNow()) + EXPIRY_DELAY_MS;
    await env.DB.prepare("UPDATE upload_operations SET source_lease_until = ? WHERE id = ?")
      .bind(sourceLeaseExpiresAt, late.id)
      .run();
    const before = await catalogCounts();

    armed = true;
    const ready = catalog.markObjectReady(late.id, storedObject(late.objectKey, "b"));
    await reached.promise;
    await waitUntilDatabaseTimeAtLeast(sourceLeaseExpiresAt);
    release.resolve();

    await expect(ready).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(await catalog.findFile(fixture.repository.id, input.path)).toEqual(original.file);
    expect(await catalogCounts()).toEqual(before);
    expect((await catalog.findOperation(late.id))?.state).toBe("uploading");
    await expect(catalog.publish(late.id, input.conditions)).rejects.toMatchObject({
      code: "INVALID_STATE",
    });
    expect(await catalog.findFile(fixture.repository.id, input.path)).toEqual(original.file);
  });

  it("keeps the source-lease handoff proof immutable", async () => {
    const fixture = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB);
    const input = authorizedUpload(fixture, "com/acme/handoff-proof/1.0/handoff-proof-1.0.jar");
    const operation = await operationReady(catalog, input, "c");
    const proof = await env.DB.prepare(`
      SELECT source_lease_until, source_lease_closed_at, source_lease_handoff_until
      FROM upload_operations
      WHERE id = ?
    `)
      .bind(operation.id)
      .first<{
        source_lease_until: number;
        source_lease_closed_at: number | null;
        source_lease_handoff_until: number | null;
      }>();
    if (
      proof === null ||
      proof.source_lease_closed_at === null ||
      proof.source_lease_handoff_until === null
    ) {
      throw new Error("Missing source-lease handoff proof");
    }
    expect(proof.source_lease_until).toBe(0);
    expect(proof.source_lease_closed_at).toBeLessThan(proof.source_lease_handoff_until);

    await expect(
      env.DB.prepare("UPDATE upload_operations SET source_lease_closed_at = NULL WHERE id = ?")
        .bind(operation.id)
        .run(),
    ).rejects.toThrow(/source lease handoff/);
    await expect(
      env.DB.prepare(
        "UPDATE upload_operations SET source_lease_closed_at = source_lease_handoff_until WHERE id = ?",
      )
        .bind(operation.id)
        .run(),
    ).rejects.toThrow(/source lease handoff/);
  });

  it("accepts a valid handoff when the final batch runs after the original lease deadline", async () => {
    const initialNow = await databaseNow();
    const fixture = await seedCatalogFixture();
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let armed = false;
    const db = gatedDatabase(env.DB, {
      beforeBatch: async () => {
        if (!armed) {
          return;
        }
        armed = false;
        reached.resolve();
        await release.promise;
      },
    });
    const catalog = new D1Catalog(db, { now: () => initialNow });
    const input = authorizedUpload(fixture, "com/acme/handoff-valid/1.0/handoff-valid-1.0.jar");
    const operation = await catalog.reserve(input);
    await catalog.markUploading(operation.id, null);
    const sourceLeaseExpiresAt = (await databaseNow()) + EXPIRY_DELAY_MS;
    await env.DB.prepare("UPDATE upload_operations SET source_lease_until = ? WHERE id = ?")
      .bind(sourceLeaseExpiresAt, operation.id)
      .run();
    await catalog.markObjectReady(operation.id, storedObject(operation.objectKey, "e"));

    armed = true;
    const publication = catalog.publish(operation.id, input.conditions);
    await reached.promise;
    await waitUntilDatabaseTimeAtLeast(sourceLeaseExpiresAt);
    release.resolve();

    const outcome = await publication;
    expect(outcome.kind).toBe("created");
    expect(await catalog.findFile(fixture.repository.id, input.path)).toEqual(outcome.file);
  });

  it("rejects token revocation while the final D1 batch is queued without replacing a pointer", async () => {
    const initialNow = await databaseNow();
    const fixture = await seedCatalogFixture({ allowRedeploy: true });
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let armed = false;
    const db = gatedDatabase(env.DB, {
      beforeBatch: async () => {
        if (!armed) {
          return;
        }
        armed = false;
        reached.resolve();
        await release.promise;
      },
    });
    const catalog = new D1Catalog(db, { now: () => initialNow });
    const input = authorizedUpload(fixture, "com/acme/revocation/1.0/revocation-1.0.jar");
    const first = await operationReady(catalog, input, "a");
    const original = await catalog.publish(first.id, input.conditions);
    const replacement = await operationReady(catalog, input, "b");
    const before = await catalogCounts();

    armed = true;
    const publication = catalog.publish(replacement.id, input.conditions);
    await reached.promise;
    const revokedAt = await databaseNow();
    await env.DB.prepare(`
      UPDATE tokens
      SET revoked_at = CASE WHEN ? < created_at THEN created_at ELSE ? END
      WHERE id = ?
    `)
      .bind(revokedAt, revokedAt, fixture.tokenId)
      .run();
    release.resolve();

    await expect(publication).rejects.toMatchObject({ code: "TOKEN_INVALID" });
    expect(await catalog.findFile(fixture.repository.id, input.path)).toEqual(original.file);
    expect(await catalogCounts()).toEqual(before);
    expect((await catalog.findOperation(first.id))?.state).toBe("published");
    expect((await catalog.findOperation(replacement.id))?.state).toBe("object_ready");
  });

  it("rejects repository invalidation while the final D1 batch is queued", async () => {
    const initialNow = await databaseNow();
    const fixture = await seedCatalogFixture();
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let armed = false;
    const db = gatedDatabase(env.DB, {
      beforeBatch: async () => {
        if (!armed) {
          return;
        }
        armed = false;
        reached.resolve();
        await release.promise;
      },
    });
    const catalog = new D1Catalog(db, { now: () => initialNow });
    const input = authorizedUpload(fixture, "com/acme/repository/1.0/repository-1.0.jar");
    const operation = await operationReady(catalog, input, "c");
    const before = await catalogCounts();

    armed = true;
    const publication = catalog.publish(operation.id, input.conditions);
    await reached.promise;
    await env.DB.prepare("UPDATE repositories SET status = 'disabled' WHERE id = ?")
      .bind(fixture.repository.id)
      .run();
    release.resolve();

    await expect(publication).rejects.toMatchObject({ code: "REPOSITORY_UNAVAILABLE" });
    expect(await catalogCounts()).toEqual(before);
    expect(await catalog.findFile(fixture.repository.id, input.path)).toBeNull();
    expect((await catalog.findOperation(operation.id))?.state).toBe("object_ready");
  });

  it("prevents source finalization once an expired lease lets GC claim the operation", async () => {
    const fixture = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB, {
      now: () => DEFAULT_NOW,
      sourceLeaseTtlMs: 5_000,
    });
    const input = authorizedUpload(fixture, "com/acme/source-lease/1.0/source-lease-1.0.jar");
    const operation = await catalog.reserve(input);
    await catalog.markUploading(operation.id, null);
    const lease = await env.DB.prepare(
      "SELECT source_lease_until FROM upload_operations WHERE id = ?",
    )
      .bind(operation.id)
      .first<{ source_lease_until: number }>();
    if (lease === null) {
      throw new Error("Missing source lease");
    }
    await env.DB.prepare(
      "UPDATE upload_operations SET expires_at = created_at, gc_due_at = created_at WHERE id = ?",
    )
      .bind(operation.id)
      .run();
    const garbage = new D1GcCatalog(env.DB);

    expect(await garbage.claimGarbage({ now: lease.source_lease_until - 1, limit: 1 })).toEqual([]);
    expect(await garbage.claimGarbage({ now: lease.source_lease_until, limit: 1 })).toHaveLength(1);
    await expect(
      catalog.markObjectReady(operation.id, storedObject(operation.objectKey, "1")),
    ).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(await catalog.findFile(fixture.repository.id, input.path)).toBeNull();
    expect((await catalog.findOperation(operation.id))?.state).toBe("gc_claimed");
  });
});
