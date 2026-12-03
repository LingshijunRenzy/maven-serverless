import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";

import { D1Audit } from "../../../src/adapters/d1/audit";
import { D1Catalog } from "../../../src/adapters/d1/catalog";
import { parseDecodedLogicalPath } from "../../../src/domain/path";
import {
  advanceRepositoryRevision,
  authorizedUpload,
  catalogCounts,
  cleanupCatalog,
  DEFAULT_NOW,
  removeDeployGrant,
  revokeToken,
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

describe("CP02 typed catalog state and lookup", { concurrent: false }, () => {
  afterEach(async () => {
    await cleanupCatalog();
  });

  it("reserves, transitions, publishes, and finds a case-sensitive pointer", async () => {
    const fixture = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
    const input = authorizedUpload(fixture, "com/acme/demo/1.0/demo-1.0.jar");

    const reserved = await catalog.reserve(input);
    expect(reserved.state).toBe("reserved");
    expect(reserved.objectKey).toBe(`repositories/${fixture.repository.id}/objects/${reserved.id}`);

    await catalog.markUploading(reserved.id, "multipart-fixture");
    const uploading = await env.DB.prepare(`
      SELECT state, multipart_id FROM upload_operations WHERE id = ?
    `)
      .bind(reserved.id)
      .first<{ state: string; multipart_id: string | null }>();
    expect(uploading).toEqual({ state: "uploading", multipart_id: "multipart-fixture" });

    const object = storedObject(reserved.objectKey, "a");
    await catalog.markObjectReady(reserved.id, object);
    const outcome = await catalog.publish(reserved.id, input.conditions);

    expect(outcome.kind).toBe("created");
    expect(outcome.file.uploadId).toBe(reserved.id);
    expect(outcome.file.digests).toEqual(object.digests);
    expect(await catalog.findFile(fixture.repository.id, input.path)).toEqual(outcome.file);
    expect(
      await catalog.findFile(
        fixture.repository.id,
        parseDecodedLogicalPath("com/acme/demo/1.0/DEMO-1.0.jar"),
      ),
    ).toBeNull();
    expect((await catalogCounts()).guards).toBe(0);
  });

  it("rejects malformed transitions and a mismatched stored object without partial writes", async () => {
    const fixture = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
    const operation = await catalog.reserve(
      authorizedUpload(fixture, "com/acme/demo/1.0/demo-1.0.jar"),
    );

    await expect(
      catalog.markObjectReady(operation.id, storedObject(operation.objectKey, "b")),
    ).rejects.toMatchObject({ code: "INVALID_STATE" });
    await catalog.markUploading(operation.id, null);
    await expect(
      catalog.markObjectReady(
        operation.id,
        storedObject(`repositories/${fixture.repository.id}/objects/wrong`, "c"),
      ),
    ).rejects.toMatchObject({ code: "OBJECT_KEY_MISMATCH" });
    await expect(catalog.markUploading(operation.id, "second")).rejects.toMatchObject({
      code: "INVALID_STATE",
    });

    const row = await env.DB.prepare(`
      SELECT state, stored_sha256 FROM upload_operations WHERE id = ?
    `)
      .bind(operation.id)
      .first<{ state: string; stored_sha256: string | null }>();
    expect(row).toEqual({ state: "uploading", stored_sha256: null });
    expect(await catalogCounts()).toMatchObject({
      files: 0,
      auditEvents: 0,
      guards: 0,
    });
  });

  it("records an unknown multipart id only once from uploading+NULL", async () => {
    const fixture = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
    const operation = await catalog.reserve(
      authorizedUpload(fixture, "com/acme/demo/1.0/demo-1.0.jar"),
    );

    await expect(
      catalog.recordMultipartId(operation.id, "multipart-too-early"),
    ).rejects.toMatchObject({ code: "INVALID_STATE" });
    await catalog.markUploading(operation.id, null);
    await catalog.recordMultipartId(operation.id, "multipart-recorded");
    await expect(catalog.recordMultipartId(operation.id, "multipart-second")).rejects.toMatchObject(
      { code: "INVALID_STATE" },
    );

    expect(
      await env.DB.prepare(`
        SELECT state, multipart_id FROM upload_operations WHERE id = ?
      `)
        .bind(operation.id)
        .first<{ state: string; multipart_id: string | null }>(),
    ).toEqual({ state: "uploading", multipart_id: "multipart-recorded" });
    expect((await catalogCounts()).guards).toBe(0);
  });

  it("rejects expired or out-of-bound actor grants before reservation", async () => {
    const expired = await seedCatalogFixture({ tokenExpiresAt: DEFAULT_NOW });
    const expiredCatalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
    await expect(
      expiredCatalog.reserve(authorizedUpload(expired, "com/acme/demo/1.0/demo-1.0.jar")),
    ).rejects.toMatchObject({ code: "TOKEN_INVALID" });

    await cleanupCatalog();

    const scoped = await seedCatalogFixture({
      grantPrefix: "com/acme",
      capabilities: ["deploy", "read"],
    });
    const scopedCatalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
    await expect(
      scopedCatalog.reserve(authorizedUpload(scoped, "com/acmecorp/demo/1.0/demo-1.0.jar")),
    ).rejects.toMatchObject({ code: "GRANT_MISSING" });
  });

  it("rejects virtual checksum paths before creating an operation or guard", async () => {
    const fixture = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });

    await expect(
      catalog.reserve(authorizedUpload(fixture, "com/acme/demo/1.0/demo-1.0.jar.sha256")),
    ).rejects.toMatchObject({ code: "CHECKSUM_IS_VIRTUAL" });
    expect(await catalogCounts()).toMatchObject({
      operations: 0,
      guards: 0,
      files: 0,
      auditEvents: 0,
    });
  });

  it("rechecks token, revision, and grant at final publish without catalog changes", async () => {
    const fixture = await seedCatalogFixture({
      allowRedeploy: true,
      capabilities: ["deploy", "read"],
    });
    const now = DEFAULT_NOW;
    const catalog = new D1Catalog(env.DB, { now: () => now });
    const input = authorizedUpload(fixture, "com/acme/demo/1.0/demo-1.0.jar");
    const operation = await readyOperation(catalog, input, "d");

    await revokeToken(fixture.tokenId, now);
    await expect(catalog.publish(operation.id, input.conditions)).rejects.toMatchObject({
      code: "TOKEN_INVALID",
    });
    expect(await catalogCounts()).toMatchObject({
      files: 0,
      auditEvents: 0,
      guards: 0,
    });

    await env.DB.prepare("UPDATE tokens SET revoked_at = NULL WHERE id = ?")
      .bind(fixture.tokenId)
      .run();
    await advanceRepositoryRevision(fixture.repository.id, 2);
    await expect(catalog.publish(operation.id, input.conditions)).rejects.toMatchObject({
      code: "REPOSITORY_REVISION_MISMATCH",
    });

    await advanceRepositoryRevision(fixture.repository.id, 1);
    await removeDeployGrant(fixture.repository.id, fixture.tokenId, "");
    await expect(catalog.publish(operation.id, input.conditions)).rejects.toMatchObject({
      code: "GRANT_MISSING",
    });
    expect(await catalogCounts()).toMatchObject({
      files: 0,
      auditEvents: 0,
      guards: 0,
    });
  });

  it("rejects final publication when the actor token expires after reservation", async () => {
    const fixture = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
    const input = authorizedUpload(fixture, "com/acme/demo/1.0/demo-1.0.jar");
    const operation = await readyOperation(catalog, input, "f");

    await env.DB.prepare(`
      UPDATE tokens
      SET expires_at = CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER) - 1
      WHERE id = ?
    `)
      .bind(fixture.tokenId)
      .run();
    await expect(catalog.publish(operation.id, input.conditions)).rejects.toMatchObject({
      code: "TOKEN_INVALID",
    });
    expect(await catalogCounts()).toMatchObject({
      files: 0,
      auditEvents: 0,
      guards: 0,
    });
  });

  it("marks only pre-publication operations failed", async () => {
    const fixture = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
    const failed = await catalog.reserve(
      authorizedUpload(fixture, "com/acme/failed/1.0/failed-1.0.jar"),
    );
    await catalog.markFailed(failed.id);
    expect(await catalog.findFile(fixture.repository.id, failed.path)).toBeNull();

    const publishedInput = authorizedUpload(fixture, "com/acme/published/1.0/published-1.0.jar");
    const published = await readyOperation(catalog, publishedInput, "e");
    await catalog.publish(published.id, publishedInput.conditions);
    await expect(catalog.markFailed(published.id)).rejects.toMatchObject({
      code: "INVALID_STATE",
    });
  });

  it("provides bounded typed audit append and paging", async () => {
    const fixture = await seedCatalogFixture();
    const audit = new D1Audit(env.DB);
    const path = parseDecodedLogicalPath("com/acme/demo/1.0/demo-1.0.jar");

    const firstId = await audit.append({
      actorId: fixture.tokenId,
      repositoryId: fixture.repository.id,
      path,
      action: "deploy.requested",
      outcome: "success",
      requestId: "req-cp02-first",
      createdAt: DEFAULT_NOW,
    });
    const secondId = await audit.append({
      actorId: null,
      repositoryId: fixture.repository.id,
      path: null,
      action: "maintenance.started",
      outcome: "success",
      requestId: "req-cp02-second",
      createdAt: DEFAULT_NOW + 1,
    });

    const firstPage = await audit.listPage({ beforeId: null, limit: 1 });
    expect(firstPage.items).toHaveLength(1);
    expect(firstPage.items[0]?.id).toBe(secondId);
    expect(firstPage.nextCursor).not.toBeNull();
    const secondPage = await audit.listPage({
      beforeId: secondId,
      limit: 1,
    });
    expect(secondPage.items[0]?.id).toBe(firstId);

    await expect(audit.listPage({ beforeId: secondId, limit: 0 })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
  });
});
