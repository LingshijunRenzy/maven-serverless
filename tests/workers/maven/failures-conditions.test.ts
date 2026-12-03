import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { D1Catalog } from "../../../src/adapters/d1/catalog";
import { CatalogError } from "../../../src/adapters/d1/errors";
import { D1GcCatalog } from "../../../src/adapters/d1/gc";
import { ArtifactStoreError } from "../../../src/adapters/r2/errors";
import {
  type ArtifactBucketPort,
  type MultipartUploadPort,
  R2ArtifactStore,
  type R2ReadObject,
  type R2StoredObject,
} from "../../../src/adapters/r2/store";
import { GarbageCollectionService } from "../../../src/application/gc";
import {
  type UploadCatalogPort,
  type UploadLeaseScheduler,
  UploadService,
} from "../../../src/application/upload";
import { classifyMavenPath } from "../../../src/domain/maven-path";
import { parseDecodedLogicalPath } from "../../../src/domain/path";
import type {
  ArtifactStore,
  PublishedFile,
  StoredObject,
  UploadOperation,
} from "../../../src/domain/publication";
import type { CanonicalPath } from "../../../src/domain/types";
import { createMavenRouter } from "../../../src/http/maven";
import { createApplication } from "../../../src/index";
import {
  authorization,
  cleanupMaven,
  mavenRequest,
  readResponseBytes,
  seedMaven,
  uploadBytes,
} from "./helpers";

function deferred<T>() {
  return Promise.withResolvers<T>();
}

async function sha1Hex(bytes: Uint8Array): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-1", bytes)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return digestHex("SHA-256", bytes);
}

async function digestHex(
  algorithm: "MD5" | "SHA-1" | "SHA-256" | "SHA-512",
  bytes: Uint8Array,
): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest(algorithm, bytes)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

describe("Maven conditions and deployment failures", { concurrent: false }, () => {
  beforeEach(cleanupMaven);
  afterEach(cleanupMaven);

  it("applies upload If-Match and create-only conditions through D1 guards", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed", allowRedeploy: false });
    const app = createApplication();
    const path = "com/acme/conditional/1.0/conditional-1.0.jar";
    const first = new TextEncoder().encode("first");
    const second = new TextEncoder().encode("second");
    const digest = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", first)),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    const etag = `"${digest}"`;

    const createOnly = await uploadBytes(app, fixture, path, first, {
      "If-None-Match": "*",
    });
    expect(createOnly.status).toBe(201);

    const duplicateCreateOnly = await uploadBytes(app, fixture, path, first, {
      "If-None-Match": "*",
    });
    expect(duplicateCreateOnly.status).toBe(412);
    const duplicateCreateOnlyOws = await uploadBytes(app, fixture, path, first, {
      "If-None-Match": "  *  ",
    });
    expect(duplicateCreateOnlyOws.status).toBe(412);

    for (const opaqueTag of ['"short"', '"opaque,TAG"']) {
      const opaque = await uploadBytes(app, fixture, path, second, {
        "If-Match": opaqueTag,
      });
      expect(opaque.status).toBe(412);
    }

    const stale = await uploadBytes(app, fixture, path, second, {
      "If-Match": `"${"f".repeat(64)}"`,
    });
    expect(stale.status).toBe(412);

    const wildcard = await uploadBytes(app, fixture, path, second, {
      "If-Match": "*",
    });
    expect(wildcard.status).toBe(409);
    expect(await wildcard.text()).toContain("WRITE_CONFLICT");

    const matching = await uploadBytes(app, fixture, path, second, {
      "If-Match": etag,
    });
    expect(matching.status).toBe(409);
    expect(await matching.text()).toContain("WRITE_CONFLICT");

    const fetched = await mavenRequest(app, fixture, path, {
      headers: { Authorization: authorization(fixture) },
    });
    expect(fetched.status).toBe(200);
    expect(await readResponseBytes(fetched)).toEqual(first);

    const identical = await uploadBytes(app, fixture, path, first, {
      "If-Match": etag,
    });
    expect(identical.status).toBe(204);
  });

  it("returns 503 when the catalog pointer exists but the R2 object is missing or inconsistent", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const app = createApplication();
    const path = "com/acme/object/1.0/object-1.0.jar";
    const bytes = new TextEncoder().encode("stored");
    expect((await uploadBytes(app, fixture, path, bytes)).status).toBe(201);
    const pointer = await env.DB.prepare(`
      SELECT object_key FROM files WHERE repository_id = ? AND path = ?
    `)
      .bind(fixture.repositoryId, path)
      .first<{ object_key: string }>();
    expect(pointer).not.toBeNull();
    const objectKey = pointer?.object_key ?? "";

    await env.R2_ARTIFACTS.delete(objectKey);
    const missing = await mavenRequest(app, fixture, path, {
      headers: { Authorization: authorization(fixture) },
    });
    expect(missing.status).toBe(503);
    const etag = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    const conditionalMissing = await mavenRequest(app, fixture, path, {
      headers: {
        Authorization: authorization(fixture),
        "If-None-Match": `"${etag}"`,
      },
    });
    expect(conditionalMissing.status).toBe(503);
    const checksumMissing = await mavenRequest(app, fixture, `${path}.sha256`, {
      headers: {
        Authorization: authorization(fixture),
        "If-None-Match": `"${await sha1Hex(bytes)}"`,
      },
    });
    expect(checksumMissing.status).toBe(503);

    await env.R2_ARTIFACTS.put(objectKey, new TextEncoder().encode("wrong-size"));
    const inconsistent = await mavenRequest(app, fixture, path, {
      method: "HEAD",
      headers: { Authorization: authorization(fixture) },
    });
    expect(inconsistent.status).toBe(503);
  });

  it("fails closed and does not publish when a D1 decorator reports a database error", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const failingRouter = createMavenRouter({
      catalog: () => ({
        reserve: async () => {
          throw new CatalogError("DATABASE_ERROR");
        },
        markUploading: async () => undefined,
        renewUploadLease: async () => undefined,
        recordMultipartId: async () => undefined,
        markObjectReady: async () => undefined,
        markFailed: async () => undefined,
        publish: async () => {
          throw new CatalogError("DATABASE_ERROR");
        },
        findOperation: async () => null,
        findFile: async () => {
          throw new CatalogError("DATABASE_ERROR");
        },
      }),
    });
    const app = createApplication({ mavenRouter: failingRouter });

    const upload = await uploadBytes(
      app,
      fixture,
      "com/acme/d1/1.0/d1-1.0.jar",
      new TextEncoder().encode("d1"),
    );
    expect(upload.status).toBe(503);
    expect(
      await env.DB.prepare(`
        SELECT COUNT(*) AS count FROM files WHERE repository_id = ?
      `)
        .bind(fixture.repositoryId)
        .first<{ count: number }>(),
    ).toEqual({ count: 0 });
  });

  it("maps a native catalog lookup exception to 503", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const router = createMavenRouter({
      catalog: () => ({
        reserve: async () => {
          throw new Error("unexpected reserve");
        },
        markUploading: async () => undefined,
        renewUploadLease: async () => undefined,
        recordMultipartId: async () => undefined,
        markObjectReady: async () => undefined,
        markFailed: async () => undefined,
        publish: async () => {
          throw new Error("unexpected publish");
        },
        findOperation: async () => null,
        findFile: async () => {
          throw new Error("native D1 failure");
        },
      }),
    });
    const app = createApplication({ mavenRouter: router });
    const response = await mavenRequest(app, fixture, "com/acme/native-d1/1.0/native-d1-1.0.jar", {
      headers: { Authorization: authorization(fixture) },
    });
    expect(response.status).toBe(503);
  });

  it("maps R2 write and admission failures to 503 and 429 without a pointer", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const failingBucket = new FailAfterPutBucket(env.R2_ARTIFACTS);
    const failingStore = new R2ArtifactStore(failingBucket);
    const failedApp = createApplication({
      mavenRouter: createMavenRouter({ store: () => failingStore }),
    });
    const failed = await uploadBytes(
      failedApp,
      fixture,
      "com/acme/r2/1.0/r2-1.0.jar",
      new TextEncoder().encode("r2"),
      { "Content-Length": "2" },
    );
    expect(failed.status).toBe(503);
    expect(failingBucket.putCalls).toBe(1);
    const failedOperation = await env.DB.prepare(`
      SELECT object_key FROM upload_operations
      WHERE repository_id = ? AND path = ?
    `)
      .bind(fixture.repositoryId, "com/acme/r2/1.0/r2-1.0.jar")
      .first<{ object_key: string }>();
    expect(failedOperation?.object_key.length).toBeGreaterThan(0);
    expect(await env.R2_ARTIFACTS.head(failedOperation?.object_key ?? "")).not.toBeNull();

    const admissionStore = new DelegatingArtifactStore(env.R2_ARTIFACTS, {
      writeError: new ArtifactStoreError("ADMISSION_EXCEEDED", "too many uploads"),
    });
    const admissionApp = createApplication({
      mavenRouter: createMavenRouter({ store: () => admissionStore }),
    });
    const admission = await uploadBytes(
      admissionApp,
      fixture,
      "com/acme/admission/1.0/admission-1.0.jar",
      new TextEncoder().encode("admission"),
    );
    expect(admission.status).toBe(429);
    expect(admission.headers.get("Retry-After")).toBe("1");
    expect(
      await env.DB.prepare(`
        SELECT COUNT(*) AS count FROM files WHERE repository_id = ?
      `)
        .bind(fixture.repositoryId)
        .first<{ count: number }>(),
    ).toEqual({ count: 0 });
    expect(
      await env.DB.prepare(`
        SELECT COUNT(*) AS count FROM upload_operations
        WHERE repository_id = ? AND state = 'failed'
      `)
        .bind(fixture.repositoryId)
        .first<{ count: number }>(),
    ).toEqual({ count: 2 });
  });

  it("aborts an in-flight known-length upload when its source lease heartbeat fails", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const scheduler = new SteppedLeaseScheduler();
    const readStarted = deferred<void>();
    const bodyCancelled = deferred<void>();
    const body = new ReadableStream<Uint8Array>({
      pull() {
        readStarted.resolve();
        return new Promise<void>(() => undefined);
      },
      cancel() {
        bodyCancelled.resolve();
      },
    });
    const catalog = new LeaseFailingCatalog(
      new D1Catalog(env.DB, {
        sourceLeaseTtlMs: 5_000,
      }),
    );
    const path = parseDecodedLogicalPath("com/acme/source-heartbeat/1.0/source-heartbeat-1.0.jar");
    const classification = classifyMavenPath(path);
    if (classification.kind === "checksum" || classification.kind === "invalid") {
      throw new Error("Source heartbeat fixture must be a stored path");
    }
    const upload = new UploadService({
      catalog,
      store: new R2ArtifactStore(env.R2_ARTIFACTS),
      leaseRenewalMs: 1,
      leaseScheduler: scheduler,
    }).upload({
      actorRole: fixture.tokenRole,
      actorTokenId: fixture.token.tokenId,
      body,
      classification,
      contentLength: 1,
      createOnly: false,
      gcBacklogLimit: 1_000,
      ifMatch: null,
      maxBytes: 1_024,
      path,
      repository: {
        allowRedeploy: false,
        id: fixture.repositoryId,
        revision: 1,
        slug: fixture.slug,
        status: "active",
        versionPolicy: "mixed",
        visibility: "private",
      },
      signal: new AbortController().signal,
    });

    await Promise.all([readStarted.promise, scheduler.firstWait.promise]);
    scheduler.releaseFirst();
    await expect(upload).rejects.toMatchObject({
      code: "STORAGE_UNAVAILABLE",
    });
    await bodyCancelled.promise;
    const operation = await env.DB.prepare(`
      SELECT object_key, state, source_lease_until
      FROM upload_operations WHERE repository_id = ? AND path = ?
    `)
      .bind(fixture.repositoryId, path)
      .first<{ object_key: string; source_lease_until: number; state: string }>();
    expect(operation).toMatchObject({
      source_lease_until: 0,
      state: "failed",
    });
    expect(await env.R2_ARTIFACTS.head(operation?.object_key ?? "")).toBeNull();
  });

  it("keeps a slow known-length put fenced and removes it after its expired release", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    let now = Date.now();
    const scheduler = new SteppedLeaseScheduler();
    const catalog = new D1Catalog(env.DB, {
      now: () => now,
      sourceLeaseTtlMs: 400,
    });
    const bodyState: {
      controller: ReadableStreamDefaultController<Uint8Array> | null;
    } = { controller: null };
    const body = new ReadableStream<Uint8Array>({
      start(value) {
        bodyState.controller = value;
      },
    });
    const path = parseDecodedLogicalPath("com/acme/source-fence/1.0/source-fence-1.0.jar");
    const classification = classifyMavenPath(path);
    if (classification.kind === "checksum" || classification.kind === "invalid") {
      throw new Error("Source fence fixture must be a stored path");
    }
    const upload = new UploadService({
      catalog,
      store: new R2ArtifactStore(env.R2_ARTIFACTS),
      leaseRenewalMs: 1,
      leaseScheduler: scheduler,
    }).upload({
      actorRole: fixture.tokenRole,
      actorTokenId: fixture.token.tokenId,
      body,
      classification,
      contentLength: 4,
      createOnly: false,
      gcBacklogLimit: 1_000,
      ifMatch: null,
      maxBytes: 1_024,
      path,
      repository: {
        allowRedeploy: false,
        id: fixture.repositoryId,
        revision: 1,
        slug: fixture.slug,
        status: "active",
        versionPolicy: "mixed",
        visibility: "private",
      },
      signal: new AbortController().signal,
    });

    await scheduler.firstWait.promise;
    const operation = await env.DB.prepare(`
      SELECT id, object_key, expires_at FROM upload_operations
      WHERE repository_id = ? AND path = ?
    `)
      .bind(fixture.repositoryId, path)
      .first<{ expires_at: number; id: string; object_key: string }>();
    if (operation === null) {
      throw new Error("Missing source-fence operation");
    }
    const clock = await env.DB.prepare(
      "SELECT CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER) AS now_ms",
    ).first<{ now_ms: number }>();
    if (clock === null) {
      throw new Error("Missing database clock");
    }
    const operationExpiresAt = clock.now_ms + 400;
    await env.DB.prepare(`
      UPDATE upload_operations
      SET created_at = ?,
        expires_at = ?,
        gc_due_at = ?
      WHERE id = ?
    `)
      .bind(clock.now_ms - 1_000, operationExpiresAt, operationExpiresAt, operation.id)
      .run();
    now = clock.now_ms + 200;
    scheduler.releaseFirst();
    await scheduler.secondWait.promise;
    const lease = await env.DB.prepare(`
      SELECT source_lease_until FROM upload_operations WHERE id = ?
    `)
      .bind(operation.id)
      .first<{ source_lease_until: number }>();
    if (lease === null) {
      throw new Error("Missing renewed source lease");
    }
    expect(lease.source_lease_until).toBeGreaterThan(operationExpiresAt);

    const gcRun = await new GarbageCollectionService({
      catalog: new D1GcCatalog(env.DB),
      store: new R2ArtifactStore(env.R2_ARTIFACTS),
    }).run(operationExpiresAt + 1);
    expect(gcRun.claimed).toBe(0);

    while (true) {
      const current = await env.DB.prepare(
        "SELECT CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER) AS now_ms",
      ).first<{ now_ms: number }>();
      if (current !== null && current.now_ms >= lease.source_lease_until) {
        break;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    if (bodyState.controller === null) {
      throw new Error("Source fence body controller is missing");
    }
    bodyState.controller.enqueue(new Uint8Array([1, 2, 3, 4]));
    bodyState.controller.close();
    await expect(upload).rejects.toMatchObject({
      code: "STORAGE_UNAVAILABLE",
    });
    expect(
      await env.DB.prepare(`
        SELECT source_lease_until, state FROM upload_operations WHERE id = ?
      `)
        .bind(operation.id)
        .first(),
    ).toEqual({ source_lease_until: 0, state: "failed" });
    expect(await env.R2_ARTIFACTS.head(operation.object_key)).toBeNull();
  });

  it("prevents publication when the token is revoked before final D1 commit", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const reached = deferred<void>();
    const release = deferred<void>();
    const inner = new D1Catalog(env.DB);
    const barrierCatalog = new DelegatingCatalog(inner, {
      publishBarrier: async () => {
        reached.resolve();
        await release.promise;
      },
    });
    const app = createApplication({
      mavenRouter: createMavenRouter({
        catalog: () => barrierCatalog,
        store: () => new R2ArtifactStore(env.R2_ARTIFACTS),
      }),
    });
    const path = "com/acme/revoked/1.0/revoked-1.0.jar";
    const upload = uploadBytes(app, fixture, path, new TextEncoder().encode("revoked upload"));

    await reached.promise;
    await env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE id = ?")
      .bind(Date.now(), fixture.token.tokenId)
      .run();
    release.resolve();

    const response = await upload;
    expect(response.status).toBe(401);
    expect(
      await env.DB.prepare(`
        SELECT COUNT(*) AS count FROM files WHERE repository_id = ? AND path = ?
      `)
        .bind(fixture.repositoryId, path)
        .first<{ count: number }>(),
    ).toEqual({ count: 0 });
    expect(
      await env.DB.prepare(`
        SELECT state FROM upload_operations WHERE repository_id = ? AND path = ?
      `)
        .bind(fixture.repositoryId, path)
        .first<{ state: string }>(),
    ).toEqual({ state: "failed" });
  });

  it("preserves the old pointer and bytes when a replacement is revoked before commit", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed", allowRedeploy: true });
    const defaultApp = createApplication();
    const path = "com/acme/revoked-replace/1.0/revoked-replace-1.0.jar";
    const oldBytes = new TextEncoder().encode("old bytes");
    const newBytes = new TextEncoder().encode("new bytes");
    expect((await uploadBytes(defaultApp, fixture, path, oldBytes)).status).toBe(201);
    const oldPointer = await env.DB.prepare(`
      SELECT upload_id, object_key, sha256, committed_at
      FROM files WHERE repository_id = ? AND path = ?
    `)
      .bind(fixture.repositoryId, path)
      .first<{
        upload_id: string;
        object_key: string;
        sha256: string;
        committed_at: number;
      }>();

    const reached = deferred<void>();
    const release = deferred<void>();
    const inner = new D1Catalog(env.DB);
    const barrierCatalog = new DelegatingCatalog(inner, {
      publishBarrier: async () => {
        reached.resolve();
        await release.promise;
      },
    });
    const app = createApplication({
      mavenRouter: createMavenRouter({
        catalog: () => barrierCatalog,
        store: () => new R2ArtifactStore(env.R2_ARTIFACTS),
      }),
    });
    const replacement = uploadBytes(app, fixture, path, newBytes);

    await reached.promise;
    await env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE id = ?")
      .bind(Date.now(), fixture.token.tokenId)
      .run();
    release.resolve();
    expect((await replacement).status).toBe(401);
    expect(
      await env.DB.prepare(`
        SELECT upload_id, object_key, sha256, committed_at
        FROM files WHERE repository_id = ? AND path = ?
      `)
        .bind(fixture.repositoryId, path)
        .first<{
          upload_id: string;
          object_key: string;
          sha256: string;
          committed_at: number;
        }>(),
    ).toEqual(oldPointer);
    const stored = await env.R2_ARTIFACTS.get(oldPointer?.object_key ?? "");
    if (stored === null || !("body" in stored)) {
      throw new Error("old published object is missing");
    }
    expect(new Uint8Array(await new Response(stored.body).arrayBuffer())).toEqual(oldBytes);
  });

  it("maps repository revision races to 412 without publication", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const reached = deferred<void>();
    const release = deferred<void>();
    const inner = new D1Catalog(env.DB);
    const catalog = new DelegatingCatalog(inner, {
      publishBarrier: async () => {
        reached.resolve();
        await release.promise;
      },
    });
    const app = createApplication({
      mavenRouter: createMavenRouter({
        catalog: () => catalog,
        store: () => new R2ArtifactStore(env.R2_ARTIFACTS),
      }),
    });
    const path = "com/acme/revision/1.0/revision-1.0.jar";
    const upload = uploadBytes(app, fixture, path, new TextEncoder().encode("revision"));

    await reached.promise;
    await env.DB.prepare(`
      UPDATE repositories SET revision = revision + 1, updated_at = updated_at + 1
      WHERE id = ?
    `)
      .bind(fixture.repositoryId)
      .run();
    release.resolve();

    expect((await upload).status).toBe(412);
    expect(
      await env.DB.prepare(`
        SELECT COUNT(*) AS count FROM files WHERE repository_id = ? AND path = ?
      `)
        .bind(fixture.repositoryId, path)
        .first<{ count: number }>(),
    ).toEqual({ count: 0 });
  });

  it("reconciles markObjectReady and publish commits whose responses are lost", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const inner = new D1Catalog(env.DB);
    const readyLost = new DelegatingCatalog(inner, {
      markObjectReadyAfterCommitError: true,
    });
    const readyApp = createApplication({
      mavenRouter: createMavenRouter({
        catalog: () => readyLost,
        store: () => new R2ArtifactStore(env.R2_ARTIFACTS),
      }),
    });
    const readyPath = "com/acme/ready-lost/1.0/ready-lost-1.0.jar";
    expect(
      (await uploadBytes(readyApp, fixture, readyPath, new TextEncoder().encode("ready-lost")))
        .status,
    ).toBe(201);

    const publishLost = new DelegatingCatalog(inner, {
      publishAfterCommitError: true,
    });
    const publishApp = createApplication({
      mavenRouter: createMavenRouter({
        catalog: () => publishLost,
        store: () => new R2ArtifactStore(env.R2_ARTIFACTS),
      }),
    });
    const publishPath = "com/acme/publish-lost/1.0/publish-lost-1.0.jar";
    expect(
      (
        await uploadBytes(
          publishApp,
          fixture,
          publishPath,
          new TextEncoder().encode("publish-lost"),
        )
      ).status,
    ).toBe(201);

    const rows = await env.DB.prepare(`
      SELECT path, state FROM upload_operations
      WHERE repository_id = ? AND path IN (?, ?)
      ORDER BY path
    `)
      .bind(fixture.repositoryId, readyPath, publishPath)
      .all<{ path: string; state: string }>();
    expect(rows.results).toEqual([
      { path: publishPath, state: "published" },
      { path: readyPath, state: "published" },
    ]);
  });

  it("retains explainable journals when markObjectReady and publish fail before commit", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed", allowRedeploy: true });
    const readyPath = "com/acme/ready-fail/1.0/ready-fail-1.0.jar";
    const inner = new D1Catalog(env.DB);
    const readyFail = new DelegatingCatalog(inner, {
      markObjectReadyBeforeCommitError: true,
    });
    const readyApp = createApplication({
      mavenRouter: createMavenRouter({
        catalog: () => readyFail,
        store: () => new R2ArtifactStore(env.R2_ARTIFACTS),
      }),
    });
    expect(
      (await uploadBytes(readyApp, fixture, readyPath, new TextEncoder().encode("ready-fail")))
        .status,
    ).toBe(503);
    expect(
      await env.DB.prepare(`
        SELECT state, stored_sha256 FROM upload_operations
        WHERE repository_id = ? AND path = ?
      `)
        .bind(fixture.repositoryId, readyPath)
        .first<{ state: string; stored_sha256: string | null }>(),
    ).toEqual({ state: "uploading", stored_sha256: null });
    expect(
      await env.DB.prepare(`
        SELECT COUNT(*) AS count FROM files WHERE repository_id = ? AND path = ?
      `)
        .bind(fixture.repositoryId, readyPath)
        .first<{ count: number }>(),
    ).toEqual({ count: 0 });

    const replacePath = "com/acme/publish-fail/1.0/publish-fail-1.0.jar";
    const oldBytes = new TextEncoder().encode("old");
    const requestApp = createApplication({ mavenRouter: createMavenRouter() });
    expect((await uploadBytes(requestApp, fixture, replacePath, oldBytes)).status).toBe(201);
    const oldPointer = await env.DB.prepare(`
      SELECT upload_id, object_key, sha256, committed_at
      FROM files WHERE repository_id = ? AND path = ?
    `)
      .bind(fixture.repositoryId, replacePath)
      .first<{
        upload_id: string;
        object_key: string;
        sha256: string;
        committed_at: number;
      }>();
    const publishFail = new DelegatingCatalog(inner, {
      publishBeforeCommitError: true,
    });
    const publishApp = createApplication({
      mavenRouter: createMavenRouter({
        catalog: () => publishFail,
        store: () => new R2ArtifactStore(env.R2_ARTIFACTS),
      }),
    });
    expect(
      (await uploadBytes(publishApp, fixture, replacePath, new TextEncoder().encode("new"))).status,
    ).toBe(503);
    expect(
      await env.DB.prepare(`
        SELECT upload_id, object_key, sha256, committed_at
        FROM files WHERE repository_id = ? AND path = ?
      `)
        .bind(fixture.repositoryId, replacePath)
        .first<{
          upload_id: string;
          object_key: string;
          sha256: string;
          committed_at: number;
        }>(),
    ).toEqual(oldPointer);
    expect(
      await env.DB.prepare(`
        SELECT state, stored_sha256 FROM upload_operations
        WHERE repository_id = ? AND path = ? AND id <> ?
      `)
        .bind(fixture.repositoryId, replacePath, oldPointer?.upload_id ?? "")
        .first<{ state: string; stored_sha256: string | null }>(),
    ).toEqual({
      state: "object_ready",
      stored_sha256: await sha256Hex(new TextEncoder().encode("new")),
    });
    const oldObject = await env.R2_ARTIFACTS.get(oldPointer?.object_key ?? "");
    if (oldObject === null || !("body" in oldObject)) {
      throw new Error("old replacement object is missing");
    }
    expect(new Uint8Array(await new Response(oldObject.body).arrayBuffer())).toEqual(oldBytes);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS count FROM transaction_guards").first<{
        count: number;
      }>(),
    ).toEqual({ count: 0 });
  });

  it("retains the multipart journal when complete succeeds but its response is lost", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const uncertainStore = new DelegatingArtifactStore(env.R2_ARTIFACTS, {
      writeAfterCommitError: new ArtifactStoreError(
        "MULTIPART_COMPLETE_FAILED",
        "complete response lost",
      ),
    });
    const app = createApplication({
      mavenRouter: createMavenRouter({ store: () => uncertainStore }),
    });
    const path = "com/acme/complete-lost/1.0/complete-lost-1.0.jar";
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("complete-lost"));
        controller.close();
      },
    });
    const response = await mavenRequest(app, fixture, path, {
      method: "PUT",
      headers: { Authorization: authorization(fixture) },
      body,
    });
    expect(response.status).toBe(503);

    const operation = await env.DB.prepare(`
      SELECT state, multipart_id FROM upload_operations
      WHERE repository_id = ? AND path = ?
    `)
      .bind(fixture.repositoryId, path)
      .first<{ state: string; multipart_id: string | null }>();
    expect(operation?.state).toBe("uploading");
    expect(operation?.multipart_id?.length).toBeGreaterThan(0);
    expect(
      await env.DB.prepare(`
        SELECT COUNT(*) AS count FROM files WHERE repository_id = ? AND path = ?
      `)
        .bind(fixture.repositoryId, path)
        .first<{ count: number }>(),
    ).toEqual({ count: 0 });
  });

  it("keeps an uploading source fenced until its late object is cleaned", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const path = "com/acme/gc-late/1.0/gc-late-1.0.jar";
    const bytes = new TextEncoder().encode("late upload");
    const reached = deferred<void>();
    const release = deferred<void>();
    const store = new DelegatingArtifactStore(env.R2_ARTIFACTS, {
      writeBarrier: async () => {
        reached.resolve();
        await release.promise;
      },
    });
    const app = createApplication({
      mavenRouter: createMavenRouter({ store: () => store }),
    });
    const uploading = uploadBytes(app, fixture, path, bytes);

    await reached.promise;
    const operation = await env.DB.prepare(`
      SELECT id, object_key, created_at FROM upload_operations
      WHERE repository_id = ? AND path = ?
    `)
      .bind(fixture.repositoryId, path)
      .first<{ id: string; object_key: string; created_at: number }>();
    expect(operation).not.toBeNull();
    const now = (operation?.created_at ?? Date.now()) + 1;
    await env.DB.prepare("UPDATE upload_operations SET expires_at = created_at WHERE id = ?")
      .bind(operation?.id ?? "")
      .run();
    const claims = await new D1GcCatalog(env.DB, {
      leaseMs: 60_000,
      quarantineMs: 60_000,
    }).claimGarbage({ now, limit: 1 });
    expect(claims).toEqual([]);

    release.resolve();
    const response = await uploading;
    expect(response.status).toBe(503);
    expect(await env.R2_ARTIFACTS.head(operation?.object_key ?? "")).toBeNull();
  });

  it("rejects a stale concurrent metadata checksum after the parent pointer changes", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const defaultApp = createApplication();
    const metadataPath = "com/acme/stale/maven-metadata.xml";
    const oldMetadata = new TextEncoder().encode(
      "<metadata><groupId>com.acme</groupId><artifactId>stale</artifactId><versioning><versions><version>1.0</version></versions></versioning></metadata>",
    );
    const newMetadata = new TextEncoder().encode(
      "<metadata><groupId>com.acme</groupId><artifactId>stale</artifactId><versioning><versions><version>2.0</version></versions></versioning></metadata>",
    );
    expect((await uploadBytes(defaultApp, fixture, metadataPath, oldMetadata)).status).toBe(201);
    const oldSha1 = await sha1Hex(oldMetadata);

    const reached = deferred<void>();
    const release = deferred<void>();
    const inner = new D1Catalog(env.DB);
    const staleCatalog = new DelegatingCatalog(inner, {
      findFileBarrier: async () => {
        reached.resolve();
        await release.promise;
      },
    });
    staleCatalog.armFindBarrier();
    const staleApp = createApplication({
      mavenRouter: createMavenRouter({
        catalog: () => staleCatalog,
        store: () => new R2ArtifactStore(env.R2_ARTIFACTS),
      }),
    });
    const staleVerify = mavenRequest(staleApp, fixture, `${metadataPath}.sha1`, {
      method: "PUT",
      headers: { Authorization: authorization(fixture) },
      body: new TextEncoder().encode(oldSha1),
    });

    await reached.promise;
    expect((await uploadBytes(defaultApp, fixture, metadataPath, newMetadata)).status).toBe(204);
    release.resolve();
    const response = await staleVerify;
    expect(response.status).toBe(409);
  });

  it("serializes concurrent immutable publishes at the final D1 guard", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed", allowRedeploy: false });
    const firstBytes = new TextEncoder().encode("concurrent-first");
    const secondBytes = new TextEncoder().encode("concurrent-second");
    const bothReached = deferred<void>();
    const release = deferred<void>();
    let arrivals = 0;
    const inner = new D1Catalog(env.DB);
    const barrierCatalog = new DelegatingCatalog(inner, {
      publishBarrier: async () => {
        arrivals += 1;
        if (arrivals === 2) {
          bothReached.resolve();
        }
        await release.promise;
      },
    });
    const app = createApplication({
      mavenRouter: createMavenRouter({
        catalog: () => barrierCatalog,
        store: () => new R2ArtifactStore(env.R2_ARTIFACTS),
      }),
    });
    const path = "com/acme/concurrent/1.0/concurrent-1.0.jar";
    const first = uploadBytes(app, fixture, path, firstBytes);
    const second = uploadBytes(app, fixture, path, secondBytes);

    await bothReached.promise;
    release.resolve();
    const responses = await Promise.all([first, second]);
    expect(responses.map((response) => response.status).sort((a, b) => a - b)).toEqual([201, 409]);
    const winnerBytes = responses[0]?.status === 201 ? firstBytes : secondBytes;
    const pointer = await env.DB.prepare(`
      SELECT size, md5, sha1, sha256, sha512
      FROM files WHERE repository_id = ? AND path = ?
    `)
      .bind(fixture.repositoryId, path)
      .first<{
        size: number;
        md5: string;
        sha1: string;
        sha256: string;
        sha512: string;
      }>();
    expect(pointer?.size).toBe(winnerBytes.byteLength);
    expect(pointer).toMatchObject({
      md5: await digestHex("MD5", winnerBytes),
      sha1: await digestHex("SHA-1", winnerBytes),
      sha256: await digestHex("SHA-256", winnerBytes),
      sha512: await digestHex("SHA-512", winnerBytes),
    });

    const operations = await env.DB.prepare(`
      SELECT state, stored_sha256 FROM upload_operations
      WHERE repository_id = ? AND path = ?
      ORDER BY state
    `)
      .bind(fixture.repositoryId, path)
      .all<{ state: string; stored_sha256: string }>();
    expect(operations.results.map((row) => row.state)).toEqual(["failed", "published"]);
    expect(operations.results.find((row) => row.state === "published")?.stored_sha256).toBe(
      await sha256Hex(winnerBytes),
    );
    expect(
      await env.DB.prepare(`
        SELECT COUNT(*) AS count FROM audit_events
        WHERE repository_id = ? AND action = 'publish'
      `)
        .bind(fixture.repositoryId)
        .first<{ count: number }>(),
    ).toEqual({ count: 1 });
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS count FROM transaction_guards").first<{
        count: number;
      }>(),
    ).toEqual({ count: 0 });
    const fetched = await mavenRequest(app, fixture, path, {
      headers: { Authorization: authorization(fixture) },
    });
    expect(await readResponseBytes(fetched)).toEqual(winnerBytes);
  });
});

interface DelegatingArtifactOptions {
  readonly writeError?: ArtifactStoreError;
  readonly writeAfterCommitError?: ArtifactStoreError;
  readonly writeBarrier?: () => Promise<void>;
}

class DelegatingArtifactStore implements ArtifactStore {
  readonly #inner: ArtifactStore;
  readonly #options: DelegatingArtifactOptions;

  constructor(inner: R2Bucket, options: DelegatingArtifactOptions) {
    this.#inner = new R2ArtifactStore(inner);
    this.#options = options;
  }

  async write(input: Parameters<ArtifactStore["write"]>[0]): Promise<StoredObject> {
    await this.#options.writeBarrier?.();
    if (this.#options.writeError !== undefined) {
      throw this.#options.writeError;
    }
    const object = await this.#inner.write(input);
    if (this.#options.writeAfterCommitError !== undefined) {
      throw this.#options.writeAfterCommitError;
    }
    return object;
  }

  head(key: string) {
    return this.#inner.head(key);
  }

  read(key: string, range?: { offset: number; length: number }) {
    return this.#inner.read(key, range);
  }

  delete(key: string) {
    return this.#inner.delete(key);
  }

  abortMultipart(key: string, multipartId: string) {
    return this.#inner.abortMultipart(key, multipartId);
  }
}

class LeaseFailingCatalog implements UploadCatalogPort {
  readonly #inner: D1Catalog;

  constructor(inner: D1Catalog) {
    this.#inner = inner;
  }

  reserve(input: Parameters<UploadCatalogPort["reserve"]>[0]) {
    return this.#inner.reserve(input);
  }

  markUploading(id: string, multipartId: string | null) {
    return this.#inner.markUploading(id, multipartId);
  }

  async renewUploadLease(): Promise<void> {
    throw new CatalogError("DATABASE_ERROR");
  }

  recordMultipartId(id: string, multipartId: string) {
    return this.#inner.recordMultipartId(id, multipartId);
  }

  markObjectReady(id: string, object: StoredObject) {
    return this.#inner.markObjectReady(id, object);
  }

  markFailed(id: string) {
    return this.#inner.markFailed(id);
  }

  publish(id: string, conditions: Parameters<UploadCatalogPort["publish"]>[1]) {
    return this.#inner.publish(id, conditions);
  }

  findOperation(id: string) {
    return this.#inner.findOperation(id);
  }
}

class SteppedLeaseScheduler implements UploadLeaseScheduler {
  readonly firstWait = deferred<void>();
  readonly secondWait = deferred<void>();
  readonly #firstRelease = deferred<void>();
  readonly #secondRelease = deferred<void>();
  #calls = 0;

  wait(_delayMs: number, signal: AbortSignal): Promise<void> {
    this.#calls += 1;
    if (this.#calls === 1) {
      this.firstWait.resolve();
      return this.#abortable(this.#firstRelease.promise, signal);
    }
    this.secondWait.resolve();
    return this.#abortable(this.#secondRelease.promise, signal);
  }

  releaseFirst(): void {
    this.#firstRelease.resolve();
  }

  async #abortable(wait: Promise<void>, signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      throw signal.reason;
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        reject(signal.reason);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      void wait.then(
        () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
        (error: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  }
}

class FailAfterPutBucket implements ArtifactBucketPort {
  readonly #inner: R2Bucket;
  putCalls = 0;

  constructor(inner: R2Bucket) {
    this.#inner = inner;
  }

  async put(key: string, value: ReadableStream<Uint8Array> | Uint8Array): Promise<R2StoredObject> {
    this.putCalls += 1;
    const object = await this.#inner.put(key, value);
    if (object === null) {
      throw new Error("R2 put unexpectedly returned null");
    }
    throw new Error(`injected failure after completed R2 put for ${key}`);
  }

  head(key: string): Promise<R2StoredObject | null> {
    return this.#inner.head(key);
  }

  async get(
    key: string,
    options?: { readonly range?: { readonly offset: number; readonly length: number } },
  ): Promise<R2ReadObject | null> {
    const object = await this.#inner.get(key, options);
    return object !== null && "body" in object ? object : null;
  }

  delete(key: string): Promise<void> {
    return this.#inner.delete(key);
  }

  createMultipartUpload(key: string): Promise<MultipartUploadPort> {
    return this.#inner.createMultipartUpload(key);
  }

  resumeMultipartUpload(key: string, uploadId: string): MultipartUploadPort {
    return this.#inner.resumeMultipartUpload(key, uploadId);
  }
}

interface CatalogBarriers {
  readonly publishBarrier?: () => Promise<void>;
  readonly findFileBarrier?: () => Promise<void>;
  readonly markObjectReadyAfterCommitError?: boolean;
  readonly markObjectReadyBeforeCommitError?: boolean;
  readonly publishAfterCommitError?: boolean;
  readonly publishBeforeCommitError?: boolean;
}

class DelegatingCatalog {
  readonly #inner: D1Catalog;
  readonly #barriers: CatalogBarriers;
  #findBarrierArmed = false;

  constructor(inner: D1Catalog, barriers: CatalogBarriers) {
    this.#inner = inner;
    this.#barriers = barriers;
  }

  armFindBarrier(): void {
    this.#findBarrierArmed = true;
  }

  reserve(input: Parameters<D1Catalog["reserve"]>[0]): Promise<UploadOperation> {
    return this.#inner.reserve(input);
  }

  markUploading(id: string, multipartId: string | null): Promise<void> {
    return this.#inner.markUploading(id, multipartId);
  }

  renewUploadLease(id: string): Promise<void> {
    return this.#inner.renewUploadLease(id);
  }

  recordMultipartId(id: string, multipartId: string): Promise<void> {
    return this.#inner.recordMultipartId(id, multipartId);
  }

  async markObjectReady(id: string, object: StoredObject): Promise<void> {
    if (this.#barriers.markObjectReadyBeforeCommitError === true) {
      throw new CatalogError("DATABASE_ERROR");
    }
    await this.#inner.markObjectReady(id, object);
    if (this.#barriers.markObjectReadyAfterCommitError === true) {
      throw new CatalogError("DATABASE_ERROR");
    }
  }

  markFailed(id: string): Promise<void> {
    return this.#inner.markFailed(id);
  }

  async publish(id: string, conditions: Parameters<D1Catalog["publish"]>[1]) {
    if (this.#barriers.publishBeforeCommitError === true) {
      throw new CatalogError("DATABASE_ERROR");
    }
    await this.#barriers.publishBarrier?.();
    const outcome = await this.#inner.publish(id, conditions);
    if (this.#barriers.publishAfterCommitError === true) {
      throw new CatalogError("DATABASE_ERROR");
    }
    return outcome;
  }

  findOperation(id: string): Promise<UploadOperation | null> {
    return this.#inner.findOperation(id);
  }

  async findFile(repositoryId: string, path: CanonicalPath): Promise<PublishedFile | null> {
    const file = await this.#inner.findFile(repositoryId, path);
    if (this.#findBarrierArmed) {
      this.#findBarrierArmed = false;
      await this.#barriers.findFileBarrier?.();
    }
    return file;
  }
}
