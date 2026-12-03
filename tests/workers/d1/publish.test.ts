import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";

import { D1Catalog } from "../../../src/adapters/d1/catalog";
import {
  authorizedUpload,
  catalogCounts,
  cleanupCatalog,
  DEFAULT_NOW,
  quotedSha256,
  seedCatalogFixture,
  storedObject,
} from "./fixtures";

async function readyOperation(
  catalog: D1Catalog,
  input: ReturnType<typeof authorizedUpload>,
  variant: string,
) {
  const operation = await catalog.reserve(input);
  await catalog.markUploading(operation.id, null);
  await catalog.markObjectReady(operation.id, storedObject(operation.objectKey, variant));
  return operation;
}

async function operationRow(id: string) {
  return env.DB.prepare(`
    SELECT state, retired_at, outcome, outcome_path, outcome_upload_id,
      outcome_sha256, outcome_committed_at
    FROM upload_operations
    WHERE id = ?
  `)
    .bind(id)
    .first<{
      state: string;
      retired_at: number | null;
      outcome: string | null;
      outcome_path: string | null;
      outcome_upload_id: string | null;
      outcome_sha256: string | null;
      outcome_committed_at: number | null;
    }>();
}

describe("CP02 guarded publication", { concurrent: false }, () => {
  afterEach(async () => {
    await cleanupCatalog();
  });

  it("commits pointer, digests, ancestors, outcome snapshot, audit, and guard cleanup atomically", async () => {
    const fixture = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
    const input = authorizedUpload(fixture, "com/acme/demo/1.0/demo-1.0.jar");
    const operation = await readyOperation(catalog, input, "a");

    const outcome = await catalog.publish(operation.id, input.conditions);
    expect(outcome.kind).toBe("created");
    expect(outcome.file.committedAt).toBe(DEFAULT_NOW);
    expect(outcome.file.revision).toBe(1);

    const pointer = await catalog.findFile(fixture.repository.id, input.path);
    expect(pointer).toEqual(outcome.file);
    expect(await operationRow(operation.id)).toEqual({
      state: "published",
      retired_at: null,
      outcome: "created",
      outcome_path: input.path,
      outcome_upload_id: operation.id,
      outcome_sha256: "a".repeat(64),
      outcome_committed_at: DEFAULT_NOW,
    });

    const directories = await env.DB.prepare(`
      SELECT path FROM directories WHERE repository_id = ? ORDER BY path COLLATE BINARY
    `)
      .bind(fixture.repository.id)
      .all<{ path: string }>();
    expect(directories.results.map((row) => row.path)).toEqual([
      "",
      "com",
      "com/acme",
      "com/acme/demo",
      "com/acme/demo/1.0",
    ]);
    const audit = await env.DB.prepare(`
      SELECT actor_id, repository_id, path, action, outcome
      FROM audit_events WHERE repository_id = ?
    `)
      .bind(fixture.repository.id)
      .all<{
        actor_id: string;
        repository_id: string;
        path: string;
        action: string;
        outcome: string;
      }>();
    expect(audit.results).toEqual([
      {
        actor_id: fixture.tokenId,
        repository_id: fixture.repository.id,
        path: input.path,
        action: "publish",
        outcome: "created",
      },
    ]);
    expect(await catalogCounts()).toMatchObject({
      files: 1,
      auditEvents: 1,
      guards: 0,
    });
  });

  it("rejects an ordinary shallow artifact before reserving an operation", async () => {
    const fixture = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
    const input = authorizedUpload(fixture, "demo.jar");
    await expect(catalog.reserve(input)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(await catalogCounts()).toMatchObject({
      files: 0,
      auditEvents: 0,
      guards: 0,
      operations: 0,
    });
  });

  it("keeps unknown XML artifacts on the generic MIME mapping", async () => {
    const fixture = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
    const input = authorizedUpload(fixture, "com/acme/demo/1.0/not-metadata.xml");
    const operation = await readyOperation(catalog, input, "0");

    const outcome = await catalog.publish(operation.id, input.conditions);
    expect(outcome.file.contentType).toBe("application/octet-stream");
  });

  it("preserves the original pointer for an identical retry and retires the redundant operation", async () => {
    const fixture = await seedCatalogFixture();
    let now = DEFAULT_NOW;
    const catalog = new D1Catalog(env.DB, { now: () => now });
    const input = authorizedUpload(fixture, "com/acme/demo/1.0/demo-1.0.jar");
    const first = await readyOperation(catalog, input, "b");
    const created = await catalog.publish(first.id, input.conditions);

    now += 5_000;
    const retryInput = authorizedUpload(fixture, input.path, {
      ifMatch: quotedSha256(storedObject(first.objectKey, "b")),
      createOnly: false,
    });
    const retry = await readyOperation(catalog, retryInput, "b");
    const identical = await catalog.publish(retry.id, retryInput.conditions);

    expect(identical.kind).toBe("identical");
    expect(identical.file).toEqual(created.file);
    expect(identical.file.committedAt).toBe(DEFAULT_NOW);
    expect((await operationRow(first.id))?.state).toBe("published");
    expect(await operationRow(retry.id)).toEqual({
      state: "retired",
      retired_at: now,
      outcome: "identical",
      outcome_path: input.path,
      outcome_upload_id: first.id,
      outcome_sha256: "b".repeat(64),
      outcome_committed_at: DEFAULT_NOW,
    });
    expect(await catalog.findFile(fixture.repository.id, input.path)).toEqual(created.file);
    expect((await catalogCounts()).guards).toBe(0);
  });

  it("retires the prior operation on an allowed replacement with a fresh outcome snapshot", async () => {
    const fixture = await seedCatalogFixture({ allowRedeploy: true });
    let now = DEFAULT_NOW;
    const catalog = new D1Catalog(env.DB, { now: () => now });
    const input = authorizedUpload(fixture, "com/acme/demo/1.0/demo-1.0.jar");
    const first = await readyOperation(catalog, input, "c");
    await catalog.publish(first.id, input.conditions);

    now += 7_000;
    const secondInput = authorizedUpload(fixture, input.path, {
      ifMatch: quotedSha256(storedObject(first.objectKey, "c")),
      createOnly: false,
    });
    const second = await readyOperation(catalog, secondInput, "d");
    const replaced = await catalog.publish(second.id, secondInput.conditions);

    expect(replaced.kind).toBe("replaced");
    expect(replaced.file.uploadId).toBe(second.id);
    expect(replaced.file.committedAt).toBe(now);
    expect(replaced.file.revision).toBe(2);
    expect(await operationRow(first.id)).toMatchObject({
      state: "retired",
      retired_at: now,
      outcome: "created",
    });
    expect(await operationRow(second.id)).toMatchObject({
      state: "published",
      retired_at: null,
      outcome: "replaced",
      outcome_upload_id: second.id,
      outcome_sha256: "d".repeat(64),
      outcome_committed_at: now,
    });
    expect((await catalog.findOperation(first.id))?.outcome).toMatchObject({
      kind: "created",
      file: {
        uploadId: first.id,
        committedAt: DEFAULT_NOW,
      },
    });
    expect((await catalog.findOperation(second.id))?.outcome).toMatchObject({
      kind: "replaced",
      file: {
        uploadId: second.id,
        committedAt: now,
      },
    });
  });

  it("allows at most one concurrent different-digest immutable publication", async () => {
    const fixture = await seedCatalogFixture({ allowRedeploy: false });
    const catalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
    const input = authorizedUpload(fixture, "com/acme/demo/1.0/demo-1.0.jar");
    const first = await readyOperation(catalog, input, "e");
    const second = await readyOperation(catalog, input, "f");

    const results = await Promise.allSettled([
      catalog.publish(first.id, input.conditions),
      catalog.publish(second.id, input.conditions),
    ]);
    const fulfilled = results.filter(
      (result): result is PromiseFulfilledResult<Awaited<ReturnType<D1Catalog["publish"]>>> =>
        result.status === "fulfilled",
    );
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toMatchObject({ code: "WRITE_CONFLICT" });

    const winner = fulfilled[0]?.value;
    if (winner === undefined) {
      throw new Error("Concurrent publish had no winner");
    }
    const pointer = await catalog.findFile(fixture.repository.id, input.path);
    expect(pointer).toEqual(winner.file);
    expect(pointer?.digests.sha256).toBe(
      winner.file.uploadId === first.id ? "e".repeat(64) : "f".repeat(64),
    );
    expect(await catalogCounts()).toMatchObject({
      files: 1,
      auditEvents: 1,
      guards: 0,
    });
  });

  it("allows exact metadata replacement under immutable policy and honors If-Match star", async () => {
    const fixture = await seedCatalogFixture({ allowRedeploy: false });
    let now = DEFAULT_NOW;
    const catalog = new D1Catalog(env.DB, { now: () => now });
    const path = "com/acme/demo/maven-metadata.xml";
    const first = authorizedUpload(fixture, path);
    const firstOperation = await readyOperation(catalog, first, "a");
    await catalog.publish(firstOperation.id, first.conditions);

    now += 1_000;
    const second = authorizedUpload(fixture, path, {
      ifMatch: "*",
      createOnly: false,
    });
    const secondOperation = await readyOperation(catalog, second, "b");
    const outcome = await catalog.publish(secondOperation.id, second.conditions);

    expect(outcome.kind).toBe("replaced");
    expect(outcome.file.contentType).toBe("application/xml");
    expect(outcome.file.digests.sha256).toBe("b".repeat(64));
  });

  it("allows metadata signature replacement under immutable policy", async () => {
    const fixture = await seedCatalogFixture({ allowRedeploy: false });
    let now = DEFAULT_NOW;
    const catalog = new D1Catalog(env.DB, { now: () => now });
    const path = "com/acme/demo/maven-metadata.xml.asc";
    const first = authorizedUpload(fixture, path);
    const firstOperation = await readyOperation(catalog, first, "c");
    await catalog.publish(firstOperation.id, first.conditions);

    now += 1_000;
    const second = authorizedUpload(fixture, path, {
      ifMatch: "*",
      createOnly: false,
    });
    const secondOperation = await readyOperation(catalog, second, "d");
    const outcome = await catalog.publish(secondOperation.id, second.conditions);

    expect(outcome.kind).toBe("replaced");
    expect(outcome.file.digests.sha256).toBe("d".repeat(64));
  });

  it("rolls back every modification for non-expired kind, state, and write-policy failures", async () => {
    const fixture = await seedCatalogFixture({
      versionPolicy: "release",
      allowRedeploy: false,
    });
    const now = DEFAULT_NOW;
    const catalog = new D1Catalog(env.DB, { now: () => now });

    const snapshotInput = authorizedUpload(
      fixture,
      "com/acme/demo/1.1-SNAPSHOT/demo-1.1-20261201.120000-1.jar",
    );
    const snapshot = await readyOperation(catalog, snapshotInput, "1");
    await expect(catalog.publish(snapshot.id, snapshotInput.conditions)).rejects.toMatchObject({
      code: "VERSION_POLICY_VIOLATION",
    });
    expect(await catalogCounts()).toMatchObject({
      files: 0,
      auditEvents: 0,
      guards: 0,
    });

    const collidingInput = authorizedUpload(fixture, "com/acme/collision/1.0/collision-1.0.jar");
    const colliding = await readyOperation(catalog, collidingInput, "2");
    await env.DB.prepare(`
      INSERT INTO directories (repository_id, path, parent_path, name, created_at)
      VALUES (?, ?, ?, ?, ?)
    `)
      .bind(
        fixture.repository.id,
        collidingInput.path,
        collidingInput.path.slice(0, collidingInput.path.lastIndexOf("/")),
        collidingInput.path.slice(collidingInput.path.lastIndexOf("/") + 1),
        now,
      )
      .run();
    await expect(catalog.publish(colliding.id, collidingInput.conditions)).rejects.toMatchObject({
      code: "PATH_KIND_CONFLICT",
    });
    expect((await catalogCounts()).files).toBe(0);
    expect((await catalogCounts()).guards).toBe(0);

    const expiringInput = authorizedUpload(fixture, "com/acme/expiry/1.0/expiry-1.0.jar");
    const expiring = await readyOperation(catalog, expiringInput, "3");
    await env.DB.prepare(`
      UPDATE upload_operations
      SET created_at = CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER) - 1,
        expires_at = CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER) - 1,
        gc_due_at = CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER) - 1
      WHERE id = ?
    `)
      .bind(expiring.id)
      .run();
    await expect(catalog.publish(expiring.id, expiringInput.conditions)).rejects.toMatchObject({
      code: "OPERATION_EXPIRED",
    });

    const malformedInput = authorizedUpload(fixture, "com/acme/malformed/1.0/malformed-1.0.jar");
    const malformed = await readyOperation(catalog, malformedInput, "4");
    await env.DB.prepare("UPDATE upload_operations SET state = 'failed' WHERE id = ?")
      .bind(malformed.id)
      .run();
    await expect(catalog.publish(malformed.id, malformedInput.conditions)).rejects.toMatchObject({
      code: "INVALID_STATE",
    });
    expect(await catalogCounts()).toMatchObject({
      files: 0,
      auditEvents: 0,
      guards: 0,
    });
  });

  it("does not let If-Match grant redeploy for immutable artifacts", async () => {
    const fixture = await seedCatalogFixture({ allowRedeploy: false });
    let now = DEFAULT_NOW;
    const catalog = new D1Catalog(env.DB, { now: () => now });
    const path = "com/acme/demo/1.0/demo-1.0.jar";
    const base = authorizedUpload(fixture, path);
    const first = await readyOperation(catalog, base, "5");
    const firstObject = storedObject(first.objectKey, "5");
    const created = await catalog.publish(first.id, base.conditions);

    now += 1_000;
    for (const [label, ifMatch, variant] of [
      ["wildcard", "*", "6"],
      ["current ETag", quotedSha256(firstObject), "7"],
    ] as const) {
      const conditionalInput = authorizedUpload(fixture, path, {
        ifMatch,
        createOnly: false,
      });
      const conditional = await readyOperation(catalog, conditionalInput, variant);
      await expect(
        catalog.publish(conditional.id, conditionalInput.conditions),
        label,
      ).rejects.toMatchObject({
        code: "WRITE_CONFLICT",
      });
      expect(await catalog.findFile(fixture.repository.id, base.path), label).toEqual(created.file);
    }

    const staleInput = authorizedUpload(fixture, path, {
      ifMatch: `"${"0".repeat(64)}"`,
      createOnly: false,
    });
    const stale = await readyOperation(catalog, staleInput, "6");
    await expect(catalog.publish(stale.id, staleInput.conditions)).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    expect(await catalog.findFile(fixture.repository.id, base.path)).toEqual(created.file);

    const identicalInput = authorizedUpload(fixture, path, {
      ifMatch: quotedSha256(firstObject),
      createOnly: false,
    });
    const identical = await readyOperation(catalog, identicalInput, "5");
    const retried = await catalog.publish(identical.id, identicalInput.conditions);
    expect(retried.kind).toBe("identical");
    expect(retried.file).toEqual(created.file);
    expect((await catalogCounts()).guards).toBe(0);
  });
});
