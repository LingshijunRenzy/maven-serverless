import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";

import { cleanupCatalog, DEFAULT_NOW, seedCatalogFixture, storedObject } from "./fixtures";

const EXPECTED_TABLES = [
  "install_state",
  "repositories",
  "tokens",
  "grants",
  "sessions",
  "upload_operations",
  "files",
  "directories",
  "audit_events",
  "auth_failure_buckets",
  "cursor_signing_keys",
  "transaction_guards",
] as const;

async function insertReadyOperation(
  repositoryId: string,
  tokenId: string,
  objectKey: string,
  path = `schema/${crypto.randomUUID()}.jar`,
): Promise<string> {
  const operationId = crypto.randomUUID();
  const object = storedObject(objectKey, "b");
  await env.DB.prepare(`
    INSERT INTO upload_operations (
      id, repository_id, path, object_key, actor_token_id, repository_revision,
      state, multipart_id, created_at, expires_at, retired_at,
      stored_size, stored_r2_etag, stored_md5, stored_sha1, stored_sha256, stored_sha512
    ) VALUES (?, ?, ?, ?, ?, 1, 'object_ready', NULL, ?, ?, NULL, ?, ?, ?, ?, ?, ?)
  `)
    .bind(
      operationId,
      repositoryId,
      path,
      objectKey,
      tokenId,
      DEFAULT_NOW,
      DEFAULT_NOW + 60_000,
      object.size,
      object.r2Etag,
      object.digests.md5,
      object.digests.sha1,
      object.digests.sha256,
      object.digests.sha512,
    )
    .run();
  return operationId;
}

async function insertFile(
  repositoryId: string,
  path: string,
  uploadId: string,
  objectKey: string,
): Promise<void> {
  const operation = await env.DB.prepare(`
    SELECT path, object_key, stored_size, stored_md5, stored_sha1,
      stored_sha256, stored_sha512
    FROM upload_operations
    WHERE id = ?
  `)
    .bind(uploadId)
    .first<{
      path: string;
      object_key: string;
      stored_size: number;
      stored_md5: string;
      stored_sha1: string;
      stored_sha256: string;
      stored_sha512: string;
    }>();
  if (operation === null) {
    throw new Error("Missing ready operation fixture");
  }
  const separator = path.lastIndexOf("/");
  const parentPath = separator < 0 ? "" : path.slice(0, separator);
  const name = separator < 0 ? path : path.slice(separator + 1);
  await env.DB.prepare(`
    INSERT INTO files (
      repository_id, path, upload_id, object_key, parent_path, name, size,
      md5, sha1, sha256, sha512, content_type, committed_at, revision
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'application/octet-stream', ?, 1)
  `)
    .bind(
      repositoryId,
      path,
      uploadId,
      objectKey,
      parentPath,
      name,
      operation.stored_size,
      operation.stored_md5,
      operation.stored_sha1,
      operation.stored_sha256,
      operation.stored_sha512,
      DEFAULT_NOW,
    )
    .run();
}

describe("CP02 D1 schema", { concurrent: false }, () => {
  afterEach(async () => {
    await cleanupCatalog();
  });

  it("creates every contract table and reapplies migrations idempotently", async () => {
    const before = await env.DB.prepare("SELECT COUNT(*) AS count FROM d1_migrations").first<{
      count: number;
    }>();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    const after = await env.DB.prepare("SELECT COUNT(*) AS count FROM d1_migrations").first<{
      count: number;
    }>();

    expect(before?.count).toBeGreaterThan(0);
    expect(after?.count).toBe(before?.count);
    const rows = await env.DB.prepare(`
      SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
    `).all<{ name: string }>();
    const names = new Set(rows.results.map((row) => row.name));
    for (const table of EXPECTED_TABLES) {
      expect(names.has(table), table).toBe(true);
    }
    const columns = await env.DB.prepare("PRAGMA table_info(upload_operations)").all<{
      name: string;
      notnull: number;
      dflt_value: string | null;
    }>();
    expect(columns.results.find((column) => column.name === "source_lease_until")).toMatchObject({
      dflt_value: "0",
      name: "source_lease_until",
      notnull: 1,
    });
    expect(
      columns.results.find((column) => column.name === "source_lease_closed_at"),
    ).toMatchObject({
      dflt_value: null,
      name: "source_lease_closed_at",
      notnull: 0,
    });
    expect(
      columns.results.find((column) => column.name === "source_lease_handoff_until"),
    ).toMatchObject({
      dflt_value: null,
      name: "source_lease_handoff_until",
      notnull: 0,
    });
  });

  it("accepts custom token IDs from t_ through 32 characters without shortening budget claims", async () => {
    const fixture = await seedCatalogFixture();
    const shortId = "t_x";
    const maximumId = `t_${"a".repeat(30)}`;
    const insertToken = (id: string, secretHash: string) =>
      env.DB.prepare(`
        INSERT INTO tokens (
          id, label, secret_hash, role, expires_at, revoked_at, created_at
        ) VALUES (?, ?, ?, 'service', ?, NULL, ?)
      `).bind(id, `Token ${id}`, secretHash, DEFAULT_NOW + 1_000, DEFAULT_NOW);

    await insertToken(shortId, "a".repeat(64)).run();
    await insertToken(maximumId, "b".repeat(64)).run();
    await expect(insertToken(`t_${"a".repeat(31)}`, "c".repeat(64)).run()).rejects.toThrow();
    await expect(insertToken("missing-prefix", "d".repeat(64)).run()).rejects.toThrow();
    await expect(insertToken("t_bad space", "e".repeat(64)).run()).rejects.toThrow();

    await env.DB.prepare(`
      INSERT INTO upload_budget_claims (
        claim_id, operation_id, repository_id, token_id, window_start, window_end,
        reserved_bytes, created_at, expires_at, settled_at, cleanup_claim_id
      ) VALUES (?, NULL, ?, ?, ?, ?, 0, ?, ?, NULL, NULL)
    `)
      .bind(
        "claim-short-token-01",
        fixture.repository.id,
        shortId,
        DEFAULT_NOW,
        DEFAULT_NOW + 1_000,
        DEFAULT_NOW,
        DEFAULT_NOW + 2_000,
      )
      .run();
    const claim = await env.DB.prepare(
      "SELECT token_id FROM upload_budget_claims WHERE claim_id = ?",
    )
      .bind("claim-short-token-01")
      .first<{ token_id: string }>();
    expect(claim?.token_id).toBe(shortId);
  });

  it("rejects invalid checks, timestamps, foreign keys, and uniqueness collisions", async () => {
    const fixture = await seedCatalogFixture();

    await expect(
      env.DB.prepare(`
        INSERT INTO repositories (
          id, slug, display_name, visibility, version_policy, allow_redeploy,
          status, revision, created_at, updated_at
        ) VALUES (?, ?, 'bad', 'internal', 'release', 0, 'active', 1, ?, ?)
      `)
        .bind(crypto.randomUUID(), `slug-${crypto.randomUUID()}`, DEFAULT_NOW, DEFAULT_NOW)
        .run(),
    ).rejects.toThrow();

    await expect(
      env.DB.prepare(`
        INSERT INTO repositories (
          id, slug, display_name, visibility, version_policy, allow_redeploy,
          status, revision, created_at, updated_at
        ) VALUES (?, ?, 'duplicate', 'private', 'release', 0, 'active', 1, ?, ?)
      `)
        .bind(crypto.randomUUID(), fixture.repository.slug, DEFAULT_NOW, DEFAULT_NOW)
        .run(),
    ).rejects.toThrow();

    await expect(
      env.DB.prepare(`
        INSERT INTO repositories (
          id, slug, display_name, visibility, version_policy, allow_redeploy,
          status, revision, created_at, updated_at
        ) VALUES (?, ?, 'negative time', 'private', 'release', 0, 'active', 1, -1, ?)
      `)
        .bind(crypto.randomUUID(), `slug-${crypto.randomUUID()}`, DEFAULT_NOW)
        .run(),
    ).rejects.toThrow();

    await expect(
      env.DB.prepare(`
        INSERT INTO grants (token_id, repository_id, prefix, capability, created_at)
        VALUES (?, ?, '', 'read', ?)
      `)
        .bind(fixture.tokenId, crypto.randomUUID(), DEFAULT_NOW)
        .run(),
    ).rejects.toThrow();

    await expect(
      env.DB.prepare(`
        INSERT INTO transaction_guards (transaction_id, name, ok) VALUES (?, 'false', 0)
      `)
        .bind(crypto.randomUUID())
        .run(),
    ).rejects.toThrow();
  });

  it("rejects nullable text primary keys and enforces UTF-8 byte limits", async () => {
    await expect(
      env.DB.prepare(`
        INSERT INTO repositories (
          id, slug, display_name, visibility, version_policy, allow_redeploy,
          status, revision, created_at, updated_at
        ) VALUES (NULL, 'null-repository', 'bad', 'private', 'release', 0,
          'active', 1, ?, ?)
      `)
        .bind(DEFAULT_NOW, DEFAULT_NOW)
        .run(),
    ).rejects.toThrow();

    const fixture = await seedCatalogFixture();
    await expect(
      env.DB.prepare(`
        INSERT INTO tokens (
          id, label, secret_hash, role, expires_at, revoked_at, created_at
        ) VALUES (NULL, 'bad', ?, 'service', ?, NULL, ?)
      `)
        .bind("a".repeat(64), DEFAULT_NOW + 1_000, DEFAULT_NOW)
        .run(),
    ).rejects.toThrow();
    await expect(
      env.DB.prepare(`
        INSERT INTO sessions (session_hash, token_id, csrf_hash, created_at, expires_at)
        VALUES (NULL, ?, ?, ?, ?)
      `)
        .bind(fixture.tokenId, "b".repeat(64), DEFAULT_NOW, DEFAULT_NOW + 1_000)
        .run(),
    ).rejects.toThrow();
    await expect(
      env.DB.prepare(`
        INSERT INTO upload_operations (
          id, repository_id, path, object_key, actor_token_id,
          repository_revision, state, multipart_id, created_at, expires_at,
          retired_at, stored_size, stored_r2_etag, stored_md5, stored_sha1,
          stored_sha256, stored_sha512
        ) VALUES (NULL, ?, 'com/acme/null/1.0/null-1.0.jar', ?, ?, 1,
          'reserved', NULL, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL)
      `)
        .bind(
          fixture.repository.id,
          `repositories/${fixture.repository.id}/objects/null-id`,
          fixture.tokenId,
          DEFAULT_NOW,
          DEFAULT_NOW + 1_000,
        )
        .run(),
    ).rejects.toThrow();

    const tooManyUtf8Bytes = "é".repeat(513);
    expect(new TextEncoder().encode(tooManyUtf8Bytes).byteLength).toBe(1_026);
    await expect(
      env.DB.prepare(`
        INSERT INTO grants (token_id, repository_id, prefix, capability, created_at)
        VALUES (?, ?, ?, 'read', ?)
      `)
        .bind(fixture.tokenId, fixture.repository.id, tooManyUtf8Bytes, DEFAULT_NOW)
        .run(),
    ).rejects.toThrow();
  });

  it("rejects duplicate upload keys, duplicate file paths, and duplicate upload IDs", async () => {
    const fixture = await seedCatalogFixture();
    const sharedObjectKey = `repositories/${fixture.repository.id}/objects/shared`;
    const firstOperation = await insertReadyOperation(
      fixture.repository.id,
      fixture.tokenId,
      sharedObjectKey,
      "a/first.jar",
    );

    await expect(
      insertReadyOperation(fixture.repository.id, fixture.tokenId, sharedObjectKey),
    ).rejects.toThrow();

    await insertFile(fixture.repository.id, "a/first.jar", firstOperation, sharedObjectKey);

    const secondObjectKey = `repositories/${fixture.repository.id}/objects/second`;
    const secondOperation = await insertReadyOperation(
      fixture.repository.id,
      fixture.tokenId,
      secondObjectKey,
      "a/first.jar",
    );
    await expect(
      insertFile(fixture.repository.id, "a/first.jar", secondOperation, secondObjectKey),
    ).rejects.toThrow();

    const thirdObjectKey = `repositories/${fixture.repository.id}/objects/third`;
    await insertReadyOperation(
      fixture.repository.id,
      fixture.tokenId,
      thirdObjectKey,
      "a/second.jar",
    );
    await expect(
      insertFile(fixture.repository.id, "a/second.jar", firstOperation, thirdObjectKey),
    ).rejects.toThrow();
  });

  it("requires upload and object key identity to come from the same operation", async () => {
    const fixture = await seedCatalogFixture();
    const firstKey = `repositories/${fixture.repository.id}/objects/first`;
    const secondKey = `repositories/${fixture.repository.id}/objects/second`;
    const firstOperation = await insertReadyOperation(
      fixture.repository.id,
      fixture.tokenId,
      firstKey,
      "identity/mismatch.jar",
    );
    await insertReadyOperation(fixture.repository.id, fixture.tokenId, secondKey);

    await expect(
      insertFile(fixture.repository.id, "identity/mismatch.jar", firstOperation, secondKey),
    ).rejects.toThrow();
  });

  it("binds files to the complete operation path, size, and digest snapshot", async () => {
    const fixture = await seedCatalogFixture();
    const objectKey = `repositories/${fixture.repository.id}/objects/fidelity`;
    const operationId = await insertReadyOperation(
      fixture.repository.id,
      fixture.tokenId,
      objectKey,
      "fidelity/artifact.jar",
    );

    await expect(
      insertFile(fixture.repository.id, "fidelity/changed.jar", operationId, objectKey),
    ).rejects.toThrow();

    const object = storedObject(objectKey, "b");
    await expect(
      env.DB.prepare(`
        INSERT INTO files (
          repository_id, path, upload_id, object_key, parent_path, name, size,
          md5, sha1, sha256, sha512, content_type, committed_at, revision
        ) VALUES (?, 'fidelity/artifact.jar', ?, ?, 'fidelity', 'artifact.jar', ?,
          ?, ?, ?, ?, 'application/octet-stream', ?, 1)
      `)
        .bind(
          fixture.repository.id,
          operationId,
          objectKey,
          object.size,
          object.digests.md5,
          object.digests.sha1,
          "c".repeat(64),
          object.digests.sha512,
          DEFAULT_NOW,
        )
        .run(),
    ).rejects.toThrow();
  });

  it("requires stored size and every digest for object-bearing states", async () => {
    const fixture = await seedCatalogFixture();
    const objectKey = `repositories/${fixture.repository.id}/objects/missing-size`;
    const object = storedObject(objectKey, "d");
    await expect(
      env.DB.prepare(`
        INSERT INTO upload_operations (
          id, repository_id, path, object_key, actor_token_id, repository_revision,
          state, multipart_id, created_at, expires_at, retired_at,
          stored_size, stored_r2_etag, stored_md5, stored_sha1,
          stored_sha256, stored_sha512
        ) VALUES (?, ?, 'com/acme/missing/1.0/missing-1.0.jar', ?, ?, 1,
          'object_ready', NULL, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)
      `)
        .bind(
          crypto.randomUUID(),
          fixture.repository.id,
          objectKey,
          fixture.tokenId,
          DEFAULT_NOW,
          DEFAULT_NOW + 1_000,
          object.r2Etag,
          object.digests.md5,
          object.digests.sha1,
          object.digests.sha256,
          object.digests.sha512,
        )
        .run(),
    ).rejects.toThrow();

    const noObjectOperation = crypto.randomUUID();
    await env.DB.prepare(`
      INSERT INTO upload_operations (
        id, repository_id, path, object_key, actor_token_id, repository_revision,
        state, multipart_id, created_at, expires_at, retired_at,
        stored_size, stored_r2_etag, stored_md5, stored_sha1,
        stored_sha256, stored_sha512
      ) VALUES (?, ?, 'com/acme/expired/1.0/expired-1.0.jar', ?, ?, 1,
        'gc_claimed', NULL, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL)
    `)
      .bind(
        noObjectOperation,
        fixture.repository.id,
        `repositories/${fixture.repository.id}/objects/no-object`,
        fixture.tokenId,
        DEFAULT_NOW,
        DEFAULT_NOW + 1_000,
      )
      .run();
    expect(
      await env.DB.prepare("SELECT state, stored_size FROM upload_operations WHERE id = ?")
        .bind(noObjectOperation)
        .first<{ state: string; stored_size: number | null }>(),
    ).toEqual({ state: "gc_claimed", stored_size: null });
  });

  it("rejects malformed digest and path-derived file metadata", async () => {
    const fixture = await seedCatalogFixture();
    const objectKey = `repositories/${fixture.repository.id}/objects/digest`;
    const operationId = await insertReadyOperation(
      fixture.repository.id,
      fixture.tokenId,
      objectKey,
      "a/b.jar",
    );

    await expect(
      env.DB.prepare(`
        INSERT INTO files (
          repository_id, path, upload_id, object_key, parent_path, name, size,
          md5, sha1, sha256, sha512, content_type, committed_at, revision
        ) VALUES (?, 'a/b.jar', ?, ?, 'a', 'different.jar', 1, ?, ?, ?, ?,
          'application/octet-stream', ?, 1)
      `)
        .bind(
          fixture.repository.id,
          operationId,
          objectKey,
          "a".repeat(32),
          "b".repeat(40),
          "C".repeat(64),
          "d".repeat(128),
          DEFAULT_NOW,
        )
        .run(),
    ).rejects.toThrow();
  });

  it("rejects file-directory kind conflicts in both directions", async () => {
    const fixture = await seedCatalogFixture();
    const objectKey = `repositories/${fixture.repository.id}/objects/kind`;
    const operationId = await insertReadyOperation(
      fixture.repository.id,
      fixture.tokenId,
      objectKey,
      "com/acme",
    );
    await insertFile(fixture.repository.id, "com/acme", operationId, objectKey);

    await expect(
      env.DB.prepare(`
        INSERT INTO directories (repository_id, path, parent_path, name, created_at)
        VALUES (?, 'com/acme', 'com', 'acme', ?)
      `)
        .bind(fixture.repository.id, DEFAULT_NOW)
        .run(),
    ).rejects.toThrow();

    await expect(
      env.DB.prepare(`
        INSERT INTO directories (repository_id, path, parent_path, name, created_at)
        VALUES (?, 'com/acme/child', 'com/acme', 'child', ?)
      `)
        .bind(fixture.repository.id, DEFAULT_NOW)
        .run(),
    ).rejects.toThrow();

    await env.DB.prepare(`
      INSERT INTO directories (repository_id, path, parent_path, name, created_at)
      VALUES (?, 'com', '', 'com', ?)
    `)
      .bind(fixture.repository.id, DEFAULT_NOW)
      .run();

    await env.DB.prepare("DELETE FROM files WHERE repository_id = ? AND path = 'com/acme'")
      .bind(fixture.repository.id)
      .run();
    await env.DB.prepare(`
      INSERT INTO directories (repository_id, path, parent_path, name, created_at)
      VALUES (?, 'com/acme', 'com', 'acme', ?)
    `)
      .bind(fixture.repository.id, DEFAULT_NOW)
      .run();

    const conflictingObjectKey = `repositories/${fixture.repository.id}/objects/file-at-directory`;
    const conflictingOperation = await insertReadyOperation(
      fixture.repository.id,
      fixture.tokenId,
      conflictingObjectKey,
      "com/acme",
    );
    await expect(
      insertFile(fixture.repository.id, "com/acme", conflictingOperation, conflictingObjectKey),
    ).rejects.toThrow();
  });
});
