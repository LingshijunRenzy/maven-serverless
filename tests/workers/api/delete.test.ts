import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { D1Delete } from "../../../src/adapters/d1/delete";
import { type DeleteCatalogPort, DeleteService } from "../../../src/application/delete";
import type { ApplicationBindings, TokenMaterial } from "../../../src/application/tokens";
import { parseDecodedLogicalPath } from "../../../src/domain/path";
import { directoryEtag } from "../../../src/domain/publication";
import { createFileDeleteApi } from "../../../src/http/api/delete";
import { createMavenDeleteRouter } from "../../../src/http/maven-delete";
import {
  type ApiAuthVariables,
  createApiAuthMiddleware,
} from "../../../src/http/middleware/api-auth";
import { createApplication } from "../../../src/index";
import {
  addMavenToken,
  authorization,
  cleanupMaven,
  type MavenFixture,
  mavenRequest,
  seedMaven,
  uploadBytes,
} from "../maven/helpers";

const DELETE_ORIGIN = "https://maven.test";

function bearer(token: TokenMaterial): string {
  return `Bearer ${token.tokenId}.${token.secret}`;
}

function fixtureWithToken(fixture: MavenFixture, token: TokenMaterial): MavenFixture {
  return { ...fixture, token };
}

function deleteOnlyMavenApp(): Hono<{ Bindings: ApplicationBindings }> {
  const app = new Hono<{ Bindings: ApplicationBindings }>();
  app.route("/maven", createMavenDeleteRouter());
  return app;
}

type ApiDeleteApp = {
  Bindings: ApplicationBindings;
  Variables: ApiAuthVariables;
};

function deleteApiApp(): Hono<ApiDeleteApp> {
  return deleteApiAppWithService();
}

function deleteApiAppWithService(
  service?: (bindings: ApplicationBindings) => DeleteService,
): Hono<ApiDeleteApp> {
  const app = new Hono<ApiDeleteApp>();
  app.use("/api/v1/*", createApiAuthMiddleware());
  app.route(
    "/api/v1",
    createFileDeleteApi({
      resolvePrincipal: (context) => context.get("apiPrincipal"),
      ...(service === undefined ? {} : { service }),
    }),
  );
  return app;
}

async function apiDelete(
  application: Hono<ApiDeleteApp>,
  repositoryId: string,
  path: string,
  token: TokenMaterial,
  ifMatch: string | null,
): Promise<Response> {
  const headers = new Headers({ Authorization: bearer(token) });
  if (ifMatch !== null) {
    headers.set("If-Match", ifMatch);
  }
  return application.request(
    `${DELETE_ORIGIN}/api/v1/repositories/${repositoryId}/files?path=${encodeURIComponent(path)}`,
    {
      method: "DELETE",
      headers,
    },
    env,
  );
}

async function apiDeleteDirectory(
  application: Hono<{ Bindings: ApplicationBindings }>,
  repositoryId: string,
  path: string,
  token: TokenMaterial,
  ifMatch: string | null,
  extraQuery = "",
): Promise<Response> {
  const headers = new Headers({ Authorization: bearer(token) });
  if (ifMatch !== null) {
    headers.set("If-Match", ifMatch);
  }
  return application.request(
    `${DELETE_ORIGIN}/api/v1/repositories/${repositoryId}/directories?path=${encodeURIComponent(path)}${extraQuery}`,
    {
      method: "DELETE",
      headers,
    },
    env,
  );
}

async function directoryEtagFromApi(
  application: Hono<{ Bindings: ApplicationBindings }>,
  repositoryId: string,
  directoryPath: string,
  token: TokenMaterial,
): Promise<string> {
  const separator = directoryPath.lastIndexOf("/");
  const parent = separator < 0 ? "" : directoryPath.slice(0, separator);
  const response = await application.request(
    `${DELETE_ORIGIN}/api/v1/repositories/${repositoryId}/entries?prefix=${encodeURIComponent(parent)}&limit=100`,
    { headers: { Authorization: bearer(token) } },
    env,
  );
  expect(response.status, await response.clone().text()).toBe(200);
  const body = (await response.json()) as {
    readonly items: readonly {
      readonly kind: string;
      readonly path: string;
      readonly etag?: string;
    }[];
  };
  const entry = body.items.find((item) => item.kind === "directory" && item.path === directoryPath);
  if (entry?.etag === undefined) {
    throw new Error(`Missing directory entry for ${directoryPath}`);
  }
  return entry.etag;
}

async function directoryRows(repositoryId: string): Promise<readonly string[]> {
  const result = await env.DB.prepare(`
    SELECT path FROM directories WHERE repository_id = ? ORDER BY path COLLATE BINARY
  `)
    .bind(repositoryId)
    .all<{ readonly path: string }>();
  return result.results.map((row) => row.path);
}

async function seedDirectPublishedFiles(
  repositoryId: string,
  actorTokenId: string,
  directoryPath: string,
  count: number,
): Promise<void> {
  const now = Date.now();
  const segments = directoryPath.split("/");
  const directoryStatements = segments.map((name, index) => {
    const path = segments.slice(0, index + 1).join("/");
    const parent = index === 0 ? "" : segments.slice(0, index).join("/");
    return env.DB.prepare(`
      INSERT INTO directories (repository_id, path, parent_path, name, created_at, revision)
      VALUES (?, ?, ?, ?, ?, 1)
      ON CONFLICT(repository_id, path) DO NOTHING
    `).bind(repositoryId, path, parent, name, now);
  });
  await env.DB.batch(directoryStatements);

  const md5 = "a".repeat(32);
  const sha1 = "a".repeat(40);
  const sha256 = "a".repeat(64);
  const sha512 = "a".repeat(128);
  const size = 1;
  for (let start = 0; start < count; start += 25) {
    const statements: D1PreparedStatement[] = [];
    const end = Math.min(count, start + 25);
    for (let index = start; index < end; index += 1) {
      const id = crypto.randomUUID();
      const name = `file-${String(index).padStart(3, "0")}.jar`;
      const path = `${directoryPath}/${name}`;
      const objectKey = `budget/${id}`;
      statements.push(
        env.DB.prepare(`
          INSERT INTO upload_operations (
            id, repository_id, path, object_key, actor_token_id, repository_revision,
            state, created_at, expires_at, retired_at,
            stored_size, stored_r2_etag, stored_md5, stored_sha1, stored_sha256, stored_sha512,
            outcome, outcome_path, outcome_upload_id, outcome_object_key, outcome_size,
            outcome_md5, outcome_sha1, outcome_sha256, outcome_sha512,
            outcome_content_type, outcome_committed_at, outcome_revision
          ) VALUES (
            ?, ?, ?, ?, ?, 1,
            'published', ?, ?, NULL,
            ?, 'r2-budget', ?, ?, ?, ?,
            'created', ?, ?, ?, ?,
            ?, ?, ?, ?,
            'application/octet-stream', ?, 1
          )
        `).bind(
          id,
          repositoryId,
          path,
          objectKey,
          actorTokenId,
          now,
          now + 3_600_000,
          size,
          md5,
          sha1,
          sha256,
          sha512,
          path,
          id,
          objectKey,
          size,
          md5,
          sha1,
          sha256,
          sha512,
          now,
        ),
        env.DB.prepare(`
          INSERT INTO files (
            repository_id, path, upload_id, object_key, parent_path, name, size,
            md5, sha1, sha256, sha512, content_type, committed_at, revision
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'application/octet-stream', ?, 1)
        `).bind(
          repositoryId,
          path,
          id,
          objectKey,
          directoryPath,
          name,
          size,
          md5,
          sha1,
          sha256,
          sha512,
          now,
        ),
      );
    }
    await env.DB.batch(statements);
  }
}

async function publishedFilesUnder(repositoryId: string, directoryPath: string): Promise<number> {
  const row = await env.DB.prepare(`
    SELECT COUNT(*) AS count FROM files
    WHERE repository_id = ? AND path >= ? AND path < ?
  `)
    .bind(repositoryId, `${directoryPath}/`, `${directoryPath}0`)
    .first<{ readonly count: number }>();
  return row?.count ?? -1;
}

async function pointer(repositoryId: string, path: string) {
  return env.DB.prepare(`
    SELECT f.upload_id, f.object_key, f.revision, f.sha256, o.state
    FROM files f
    JOIN upload_operations o ON o.id = f.upload_id
    WHERE f.repository_id = ? AND f.path = ?
  `)
    .bind(repositoryId, path)
    .first<{
      upload_id: string;
      object_key: string;
      revision: number;
      sha256: string;
      state: string;
    }>();
}

async function counts(repositoryId: string) {
  const [files, audits, guards, operations] = await Promise.all([
    env.DB.prepare("SELECT COUNT(*) AS count FROM files WHERE repository_id = ?")
      .bind(repositoryId)
      .first<{ count: number }>(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM audit_events WHERE repository_id = ?")
      .bind(repositoryId)
      .first<{ count: number }>(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM transaction_guards").first<{ count: number }>(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM upload_operations WHERE repository_id = ?")
      .bind(repositoryId)
      .first<{ count: number }>(),
  ]);
  return {
    files: files?.count ?? -1,
    audits: audits?.count ?? -1,
    guards: guards?.count ?? -1,
    operations: operations?.count ?? -1,
  };
}

async function seedPublished(
  path: string,
  bytes = new TextEncoder().encode(`artifact:${path}`),
): Promise<{
  readonly fixture: MavenFixture;
  readonly application: ReturnType<typeof createApplication>;
}> {
  const fixture = await seedMaven({ versionPolicy: "mixed", allowRedeploy: true });
  const application = createApplication();
  const uploaded = await uploadBytes(application, fixture, path, bytes);
  expect(uploaded.status, await uploaded.text()).toBe(201);
  return { fixture, application };
}

describe("CP08 explicit file deletion", { concurrent: false }, () => {
  beforeEach(cleanupMaven);
  afterEach(cleanupMaven);

  it("lets Maven delete-only credentials remove the exact pointer while retaining the R2 object", async () => {
    const path = "com/acme/maven/1.0/maven-1.0.jar";
    const { fixture, application } = await seedPublished(path);
    const before = await pointer(fixture.repositoryId, path);
    expect(before).not.toBeNull();
    const deleteToken = await addMavenToken(fixture.repositoryId, {
      capabilities: ["delete"],
    });

    const response = await mavenRequest(
      deleteOnlyMavenApp(),
      fixtureWithToken(fixture, deleteToken),
      path,
      {
        method: "DELETE",
        headers: { Authorization: bearer(deleteToken) },
      },
    );
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    expect(await pointer(fixture.repositoryId, path)).toBeNull();
    expect(await env.R2_ARTIFACTS.head(before?.object_key ?? "")).not.toBeNull();

    const operation = await env.DB.prepare(`
      SELECT state, retired_at FROM upload_operations WHERE id = ?
    `)
      .bind(before?.upload_id ?? "")
      .first<{ state: string; retired_at: number | null }>();
    expect(operation?.state).toBe("retired");
    expect(operation?.retired_at).toEqual(expect.any(Number));
    expect(
      await env.DB.prepare(`
        SELECT actor_id, path, action, outcome
        FROM audit_events
        WHERE repository_id = ? AND action = 'delete'
      `)
        .bind(fixture.repositoryId)
        .all(),
    ).toMatchObject({
      results: [
        {
          actor_id: deleteToken.tokenId,
          path,
          action: "delete",
          outcome: "deleted",
        },
      ],
    });

    const checksum = await mavenRequest(application, fixture, `${path}.sha256`, {
      headers: { Authorization: authorization(fixture) },
    });
    expect(checksum.status).toBe(404);
  });

  it("requires delete capability and treats Maven deletion of a missing file as an idempotent no-op", async () => {
    const path = "com/acme/auth/1.0/auth-1.0.jar";
    const fixture = await seedMaven({
      visibility: "public",
      tokenRole: "service",
      capabilities: ["read", "deploy"],
    });
    const application = createApplication();
    expect(
      (await uploadBytes(application, fixture, path, new TextEncoder().encode("auth"))).status,
    ).toBe(201);
    const deletion = deleteOnlyMavenApp();

    const anonymous = await mavenRequest(deletion, fixture, path, { method: "DELETE" });
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("WWW-Authenticate")).toContain('Basic realm="maven-serverless"');

    const invalid = await mavenRequest(deletion, fixture, path, {
      method: "DELETE",
      headers: { Authorization: "Bearer invalid" },
    });
    expect(invalid.status).toBe(401);

    const readOnly = await mavenRequest(deletion, fixture, path, {
      method: "DELETE",
      headers: { Authorization: authorization(fixture) },
    });
    expect(readOnly.status).toBe(403);
    expect(await pointer(fixture.repositoryId, path)).not.toBeNull();

    const deleteToken = await addMavenToken(fixture.repositoryId, {
      capabilities: ["delete"],
    });
    const current = await pointer(fixture.repositoryId, path);
    const missing = await mavenRequest(
      deletion,
      fixtureWithToken(fixture, deleteToken),
      "com/acme/auth/1.0/missing-1.0.jar",
      {
        method: "DELETE",
        headers: { Authorization: bearer(deleteToken) },
      },
    );
    expect(missing.status).toBe(204);
    expect(await pointer(fixture.repositoryId, path)).not.toBeNull();

    const stale = await mavenRequest(deletion, fixtureWithToken(fixture, deleteToken), path, {
      method: "DELETE",
      headers: {
        Authorization: bearer(deleteToken),
        "If-Match": `"${"f".repeat(64)}"`,
      },
    });
    expect(stale.status).toBe(412);
    expect(await pointer(fixture.repositoryId, path)).not.toBeNull();

    const matching = await mavenRequest(deletion, fixtureWithToken(fixture, deleteToken), path, {
      method: "DELETE",
      headers: {
        Authorization: bearer(deleteToken),
        "If-Match": `"${current?.sha256 ?? ""}"`,
      },
    });
    expect(matching.status).toBe(204);
    expect(await pointer(fixture.repositoryId, path)).toBeNull();
  });

  it("gives invalid Authorization the documented 401 precedence for Maven DELETE", async () => {
    const path = "com/acme/origin/1.0/origin-1.0.jar";
    const { fixture } = await seedPublished(path);
    const token = await addMavenToken(fixture.repositoryId, {
      capabilities: ["delete"],
    });
    const application = deleteOnlyMavenApp();
    const wrongSecret = `${token.secret.slice(0, -1)}${token.secret.endsWith("A") ? "B" : "A"}`;

    const invalid = await mavenRequest(application, fixtureWithToken(fixture, token), path, {
      method: "DELETE",
      headers: {
        Authorization: "Bearer malformed",
        Cookie: "maven_session_dev=invalid",
        Origin: "https://evil.example",
        "Sec-Fetch-Site": "cross-site",
      },
    });
    const wrongCredential = await mavenRequest(
      application,
      fixtureWithToken(fixture, token),
      path,
      {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${token.tokenId}.${wrongSecret}`,
          Origin: "https://evil.example",
        },
      },
    );
    expect([invalid.status, wrongCredential.status]).toEqual([401, 401]);
    expect(invalid.headers.get("Set-Cookie")).toBeNull();
    expect(wrongCredential.headers.get("Set-Cookie")).toBeNull();

    const noCredentials = await mavenRequest(application, fixtureWithToken(fixture, token), path, {
      method: "DELETE",
      headers: {
        Origin: "https://maven.test",
        "Sec-Fetch-Site": "cross-site",
      },
    });
    const validWrongOrigin = await mavenRequest(
      application,
      fixtureWithToken(fixture, token),
      path,
      {
        method: "DELETE",
        headers: {
          Authorization: bearer(token),
          Origin: "https://evil.example",
        },
      },
    );
    const validCrossSite = await mavenRequest(application, fixtureWithToken(fixture, token), path, {
      method: "DELETE",
      headers: {
        Authorization: bearer(token),
        Origin: "https://maven.test",
        "Sec-Fetch-Site": "cross-site",
      },
    });
    expect([noCredentials.status, validWrongOrigin.status, validCrossSite.status]).toEqual([
      403, 403, 403,
    ]);
    expect(await pointer(fixture.repositoryId, path)).not.toBeNull();
  });

  it("enforces Maven If-Match boundaries before treating a missing path as absent", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const token = await addMavenToken(fixture.repositoryId, {
      capabilities: ["delete"],
    });
    const application = deleteOnlyMavenApp();
    const cases = [
      { ifMatch: null, status: 204 },
      { ifMatch: `"${"f".repeat(64)}"`, status: 412 },
      { ifMatch: "*", status: 412 },
      { ifMatch: `W/"${"f".repeat(64)}"`, status: 400 },
      { ifMatch: `"${"a".repeat(64)}", "${"b".repeat(64)}"`, status: 400 },
    ] as const;

    for (const { ifMatch, status } of cases) {
      const headers: Record<string, string> = { Authorization: bearer(token) };
      if (ifMatch !== null) {
        headers["If-Match"] = ifMatch;
      }
      const response = await mavenRequest(
        application,
        fixtureWithToken(fixture, token),
        "com/acme/missing/1.0/missing-1.0.jar",
        { method: "DELETE", headers },
      );
      expect(response.status, String(ifMatch)).toBe(status);
    }

    expect(await pointer(fixture.repositoryId, "com/acme/missing/1.0/missing-1.0.jar")).toBeNull();
  });

  it("allows wildcard If-Match to delete a current Maven file", async () => {
    const path = "com/acme/wildcard/1.0/wildcard-1.0.jar";
    const { fixture } = await seedPublished(path);
    const token = await addMavenToken(fixture.repositoryId, {
      capabilities: ["delete"],
    });

    const response = await mavenRequest(
      deleteOnlyMavenApp(),
      fixtureWithToken(fixture, token),
      path,
      {
        method: "DELETE",
        headers: {
          Authorization: bearer(token),
          "If-Match": "*",
        },
      },
    );

    expect(response.status).toBe(204);
    expect(await pointer(fixture.repositoryId, path)).toBeNull();
  });

  it("removes virtual checksums with the parent without changing metadata or attachments", async () => {
    const parentPath = "com/acme/demo/1.0/demo-1.0.jar";
    const sourcePath = "com/acme/demo/1.0/demo-1.0-sources.jar";
    const metadataPath = "com/acme/demo/maven-metadata.xml";
    const { fixture, application } = await seedPublished(parentPath);
    expect(
      (await uploadBytes(application, fixture, sourcePath, new TextEncoder().encode("sources")))
        .status,
    ).toBe(201);
    expect(
      (
        await uploadBytes(
          application,
          fixture,
          metadataPath,
          new TextEncoder().encode(
            "<metadata><groupId>com.acme</groupId><artifactId>demo</artifactId></metadata>",
          ),
        )
      ).status,
    ).toBe(201);
    const parent = await pointer(fixture.repositoryId, parentPath);

    const deleted = await mavenRequest(deleteOnlyMavenApp(), fixture, parentPath, {
      method: "DELETE",
      headers: { Authorization: authorization(fixture) },
    });
    expect(deleted.status).toBe(204);
    expect(await pointer(fixture.repositoryId, parentPath)).toBeNull();
    expect(await pointer(fixture.repositoryId, sourcePath)).not.toBeNull();
    expect(await pointer(fixture.repositoryId, metadataPath)).not.toBeNull();
    expect(await env.R2_ARTIFACTS.head(parent?.object_key ?? "")).not.toBeNull();

    expect(
      (
        await mavenRequest(application, fixture, `${parentPath}.sha256`, {
          headers: { Authorization: authorization(fixture) },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await mavenRequest(application, fixture, sourcePath, {
          headers: { Authorization: authorization(fixture) },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await mavenRequest(application, fixture, metadataPath, {
          headers: { Authorization: authorization(fixture) },
        })
      ).status,
    ).toBe(200);
  });

  it("requires If-Match on the API, rejects stale tags, and accepts read plus delete", async () => {
    const path = "com/acme/api/1.0/api-1.0.jar";
    const { fixture } = await seedPublished(path);
    const current = await pointer(fixture.repositoryId, path);
    const etag = `"${current?.sha256 ?? ""}"`;
    const readDelete = await addMavenToken(fixture.repositoryId, {
      capabilities: ["read", "delete"],
    });
    const application = deleteApiApp();

    const missing = await apiDelete(application, fixture.repositoryId, path, readDelete, null);
    expect(missing.status).toBe(428);
    expect(await pointer(fixture.repositoryId, path)).not.toBeNull();

    const stale = await apiDelete(
      application,
      fixture.repositoryId,
      path,
      readDelete,
      `"${"f".repeat(64)}"`,
    );
    expect(stale.status).toBe(412);
    expect(await pointer(fixture.repositoryId, path)).not.toBeNull();

    const deleted = await apiDelete(application, fixture.repositoryId, path, readDelete, etag);
    expect(deleted.status).toBe(204);
    expect(await pointer(fixture.repositoryId, path)).toBeNull();
  });

  it("allows an admin to delete an API file without repository grants", async () => {
    const path = "com/acme/api-admin/1.0/api-admin-1.0.jar";
    const { fixture } = await seedPublished(path);
    const current = await pointer(fixture.repositoryId, path);
    const application = deleteApiApp();

    const deleted = await apiDelete(
      application,
      fixture.repositoryId,
      path,
      fixture.token,
      `"${current?.sha256 ?? ""}"`,
    );
    expect(deleted.status).toBe(204);
    expect(await pointer(fixture.repositoryId, path)).toBeNull();
  });

  it("returns 404 for a never-published API path even with a strong If-Match", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const token = await addMavenToken(fixture.repositoryId, {
      capabilities: ["read", "delete"],
    });
    const application = deleteApiApp();
    const path = "com/acme/api-missing/1.0/api-missing-1.0.jar";

    const response = await apiDelete(
      application,
      fixture.repositoryId,
      path,
      token,
      `"${"f".repeat(64)}"`,
    );
    expect(response.status).toBe(404);
    expect(await pointer(fixture.repositoryId, path)).toBeNull();
  });

  it("reconciles a committed delete after the response is lost and does not recreate the pointer", async () => {
    const path = "com/acme/api-retry/1.0/api-retry-1.0.jar";
    const { fixture } = await seedPublished(path);
    const current = await pointer(fixture.repositoryId, path);
    const etag = `"${current?.sha256 ?? ""}"`;
    const token = await addMavenToken(fixture.repositoryId, {
      capabilities: ["read", "delete"],
    });
    const adapter = new D1Delete(env.DB, { now: () => Date.now() });
    const catalog: DeleteCatalogPort = {
      authorize: (input) => adapter.authorize(input),
      findFile: (repositoryId, targetPath) => adapter.findFile(repositoryId, targetPath),
      findRetiredFile: (repositoryId, targetPath, sha256) =>
        adapter.findRetiredFile(repositoryId, targetPath, sha256),
      deleteFile: async (input) => {
        await adapter.deleteFile(input);
        throw new Error("simulated lost delete response");
      },
      findDirectory: (repositoryId, targetPath) => adapter.findDirectory(repositoryId, targetPath),
      deleteDirectory: (input) => adapter.deleteDirectory(input),
    };
    const application = deleteApiAppWithService(() => new DeleteService({ catalog }));

    const lost = await apiDelete(application, fixture.repositoryId, path, token, etag);
    expect(lost.status).toBe(503);
    expect(await pointer(fixture.repositoryId, path)).toBeNull();
    expect(await env.R2_ARTIFACTS.head(current?.object_key ?? "")).not.toBeNull();

    const retried = await apiDelete(application, fixture.repositoryId, path, token, etag);
    expect(retried.status).toBe(204);
    expect(await pointer(fixture.repositoryId, path)).toBeNull();
    expect(await env.R2_ARTIFACTS.head(current?.object_key ?? "")).not.toBeNull();

    const wrongTag = await apiDelete(
      application,
      fixture.repositoryId,
      path,
      token,
      `"${"f".repeat(64)}"`,
    );
    expect(wrongTag.status).toBe(404);
    expect(await pointer(fixture.repositoryId, path)).toBeNull();

    await env.DB.prepare(`
      DELETE FROM grants WHERE token_id = ? AND capability IN ('read', 'delete')
    `)
      .bind(token.tokenId)
      .run();
    const revoked = await apiDelete(application, fixture.repositoryId, path, token, etag);
    expect(revoked.status).toBe(403);
    expect(await pointer(fixture.repositoryId, path)).toBeNull();
    expect(
      await env.DB.prepare(`
        SELECT COUNT(*) AS count FROM audit_events
        WHERE repository_id = ? AND path = ? AND action = 'delete'
      `)
        .bind(fixture.repositoryId, path)
        .first<{ count: number }>(),
    ).toEqual({ count: 1 });
  });

  it("requires independent read and delete grants and exposes no repository or prefix route", async () => {
    const path = "com/acme/api-scope/1.0/api-scope-1.0.jar";
    const { fixture } = await seedPublished(path);
    const current = await pointer(fixture.repositoryId, path);
    const etag = `"${current?.sha256 ?? ""}"`;
    const readOnly = await addMavenToken(fixture.repositoryId, {
      capabilities: ["read"],
    });
    const deleteOnly = await addMavenToken(fixture.repositoryId, {
      capabilities: ["delete"],
    });
    const application = deleteApiApp();

    expect((await apiDelete(application, fixture.repositoryId, path, readOnly, etag)).status).toBe(
      403,
    );
    expect(
      (await apiDelete(application, fixture.repositoryId, path, deleteOnly, etag)).status,
    ).toBe(403);

    const repositoryRoute = await application.request(
      `${DELETE_ORIGIN}/api/v1/repositories/${fixture.repositoryId}`,
      {
        method: "DELETE",
        headers: { Authorization: bearer(readOnly) },
      },
      env,
    );
    expect(repositoryRoute.status).toBe(404);
    const prefixQuery = await application.request(
      `${DELETE_ORIGIN}/api/v1/repositories/${fixture.repositoryId}/files?path=com%2Facme%2Fapi-scope%2F1.0&prefix=true`,
      {
        method: "DELETE",
        headers: {
          Authorization: bearer(readOnly),
          "If-Match": etag,
        },
      },
      env,
    );
    expect(prefixQuery.status).toBe(400);
    expect(await pointer(fixture.repositoryId, path)).not.toBeNull();
  });

  it("rolls back the pointer and journal when a late batch statement fails", async () => {
    const path = "com/acme/rollback/1.0/rollback-1.0.jar";
    const { fixture } = await seedPublished(path);
    const before = await pointer(fixture.repositoryId, path);
    const beforeCounts = await counts(fixture.repositoryId);
    const catalog = new D1Delete(env.DB, { now: () => Date.now() });

    await expect(
      catalog.deleteFile({
        actorTokenId: fixture.token.tokenId,
        actorRole: "admin",
        repository: {
          id: fixture.repositoryId,
          slug: fixture.slug,
          visibility: "private",
          versionPolicy: "mixed",
          allowRedeploy: true,
          status: "active",
          revision: 1,
        },
        expectedFile: {
          repositoryId: fixture.repositoryId,
          path: parseDecodedLogicalPath(path),
          parentPath: parseDecodedLogicalPath("com/acme/rollback/1.0"),
          name: "rollback-1.0.jar",
          uploadId: before?.upload_id ?? "",
          objectKey: before?.object_key ?? "",
          size: `artifact:${path}`.length,
          digests: {
            md5: "a".repeat(32),
            sha1: "a".repeat(40),
            sha256: before?.sha256 ?? "",
            sha512: "a".repeat(128),
          },
          contentType: "application/java-archive",
          committedAt: 0,
          revision: before?.revision ?? 0,
        },
        ifMatch: `"${before?.sha256 ?? ""}"`,
        requiredCapabilities: ["read", "delete"],
        requestId: "x".repeat(201),
      }),
    ).rejects.toMatchObject({ code: "DATABASE_ERROR" });

    expect(await pointer(fixture.repositoryId, path)).toEqual(before);
    expect(await counts(fixture.repositoryId)).toEqual(beforeCounts);
  });

  it("rechecks token, repository revision, and current file identity inside the delete batch", async () => {
    const cases = [
      {
        path: "com/acme/guard-token/1.0/guard-token-1.0.jar",
        mutate: async (tokenId: string) => {
          await env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE id = ?")
            .bind(Date.now(), tokenId)
            .run();
        },
        expected: "TOKEN_INVALID",
      },
      {
        path: "com/acme/guard-revision/1.0/guard-revision-1.0.jar",
        mutate: async (tokenId: string, repositoryId: string) => {
          await env.DB.prepare("UPDATE repositories SET revision = revision + 1 WHERE id = ?")
            .bind(repositoryId)
            .run();
          void tokenId;
        },
        expected: "REPOSITORY_REVISION_MISMATCH",
      },
      {
        path: "com/acme/guard-file/1.0/guard-file-1.0.jar",
        mutate: async (tokenId: string, repositoryId: string, targetPath: string) => {
          await env.DB.prepare(`
            UPDATE files SET revision = revision + 1
            WHERE repository_id = ? AND path = ?
          `)
            .bind(repositoryId, targetPath)
            .run();
          void tokenId;
        },
        expected: "PRECONDITION_FAILED",
      },
      {
        path: "com/acme/guard-grant/1.0/guard-grant-1.0.jar",
        mutate: async (tokenId: string) => {
          await env.DB.prepare(`
            DELETE FROM grants
            WHERE token_id = ? AND capability = 'delete'
          `)
            .bind(tokenId)
            .run();
        },
        expected: "FORBIDDEN",
      },
    ] as const;

    for (const scenario of cases) {
      const fixture = await seedMaven({ versionPolicy: "mixed", allowRedeploy: true });
      const application = createApplication();
      expect(
        (
          await uploadBytes(
            application,
            fixture,
            scenario.path,
            new TextEncoder().encode(scenario.path),
          )
        ).status,
      ).toBe(201);
      const actor = await addMavenToken(fixture.repositoryId, {
        capabilities: ["read", "delete"],
      });
      const current = await pointer(fixture.repositoryId, scenario.path);
      const beforeCounts = await counts(fixture.repositoryId);
      const adapter = new D1Delete(env.DB, { now: () => Date.now() });
      const guardedCatalog: DeleteCatalogPort = {
        authorize: (input) => adapter.authorize(input),
        findFile: (repositoryId, path) => adapter.findFile(repositoryId, path),
        findRetiredFile: (repositoryId, path, sha256) =>
          adapter.findRetiredFile(repositoryId, path, sha256),
        deleteFile: async (input) => {
          await scenario.mutate(actor.tokenId, fixture.repositoryId, scenario.path);
          return adapter.deleteFile(input);
        },
        findDirectory: (repositoryId, path) => adapter.findDirectory(repositoryId, path),
        deleteDirectory: (input) => adapter.deleteDirectory(input),
      };
      const service = new DeleteService({ catalog: guardedCatalog });

      await expect(
        service.delete({
          actorTokenId: actor.tokenId,
          actorRole: "service",
          repositoryId: fixture.repositoryId,
          path: parseDecodedLogicalPath(scenario.path),
          ifMatch: `"${current?.sha256 ?? ""}"`,
          requiredCapabilities: ["read", "delete"],
          requirePrecondition: true,
          requestId: `req_${scenario.expected}`,
        }),
      ).rejects.toMatchObject({ code: scenario.expected });

      expect(await pointer(fixture.repositoryId, scenario.path)).not.toBeNull();
      const afterCounts = await counts(fixture.repositoryId);
      expect(afterCounts).toMatchObject({
        files: beforeCounts.files,
        audits: beforeCounts.audits,
        guards: 0,
        operations: beforeCounts.operations,
      });
      await cleanupMaven();
    }
  });
});

describe("Recursive directory deletion", { concurrent: false }, () => {
  beforeEach(cleanupMaven);
  afterEach(cleanupMaven);

  it("recursively deletes a directory tree atomically while retaining sibling prefixes and R2 objects", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed", allowRedeploy: true });
    const application = createApplication();
    const targetPaths = [
      "com/acme/tree/1.0/a.jar",
      "com/acme/tree/1.0/sub/b.jar",
      "com/acme/tree/maven-metadata.xml",
    ] as const;
    const siblingPath = "com/acme/tree-sibling/1.0/sibling.jar";
    for (const path of [...targetPaths, siblingPath]) {
      const body = path.endsWith("maven-metadata.xml")
        ? "<metadata><groupId>com.acme</groupId><artifactId>tree</artifactId></metadata>"
        : `tree:${path}`;
      const uploaded = await uploadBytes(
        application,
        fixture,
        path,
        new TextEncoder().encode(body),
      );
      expect(uploaded.status, await uploaded.text()).toBe(201);
    }
    const targetPointers = await Promise.all(
      targetPaths.map((path) => pointer(fixture.repositoryId, path)),
    );
    const siblingPointer = await pointer(fixture.repositoryId, siblingPath);
    const etag = await directoryEtagFromApi(
      application,
      fixture.repositoryId,
      "com/acme/tree",
      fixture.token,
    );
    const readDelete = await addMavenToken(fixture.repositoryId, {
      capabilities: ["read", "delete"],
      grantPrefix: "com/acme/tree",
    });

    const response = await apiDeleteDirectory(
      application,
      fixture.repositoryId,
      "com/acme/tree",
      readDelete,
      etag,
    );
    const responseClone = response.clone();
    expect(response.status, await response.text()).toBe(204);
    expect(await responseClone.text()).toBe("");

    for (const path of targetPaths) {
      expect(await pointer(fixture.repositoryId, path)).toBeNull();
    }
    expect(await pointer(fixture.repositoryId, siblingPath)).toEqual(siblingPointer);
    for (const target of targetPointers) {
      const operation = await env.DB.prepare(`
        SELECT state, retired_at FROM upload_operations WHERE id = ?
      `)
        .bind(target?.upload_id ?? "")
        .first<{ readonly state: string; readonly retired_at: number | null }>();
      expect(operation).toMatchObject({ state: "retired" });
      expect(operation?.retired_at).toEqual(expect.any(Number));
      expect(await env.R2_ARTIFACTS.head(target?.object_key ?? "")).not.toBeNull();
    }

    const remainingDirectories = await directoryRows(fixture.repositoryId);
    expect(remainingDirectories).toContain("com/acme");
    expect(remainingDirectories).toContain("com/acme/tree-sibling");
    expect(remainingDirectories).toContain("com/acme/tree-sibling/1.0");
    expect(
      remainingDirectories.some(
        (path) => path === "com/acme/tree" || path.startsWith("com/acme/tree/"),
      ),
    ).toBe(false);

    const audits = await env.DB.prepare(`
      SELECT path, action, outcome FROM audit_events
      WHERE repository_id = ? AND action IN ('delete', 'delete.directory')
      ORDER BY id
    `)
      .bind(fixture.repositoryId)
      .all<{ readonly path: string; readonly action: string; readonly outcome: string }>();
    expect(audits.results).toEqual([
      ...targetPaths.map((path) => ({ path, action: "delete", outcome: "deleted" })),
      { path: "com/acme/tree", action: "delete.directory", outcome: "deleted" },
    ]);

    const checksum = await application.request(
      `${DELETE_ORIGIN}/maven/${fixture.slug}/com/acme/tree/1.0/a.jar.sha256`,
      { headers: { Authorization: bearer(fixture.token) } },
      env,
    );
    expect(checksum.status).toBe(404);
    const sibling = await application.request(
      `${DELETE_ORIGIN}/maven/${fixture.slug}/${siblingPath}`,
      { headers: { Authorization: bearer(fixture.token) } },
      env,
    );
    expect(sibling.status).toBe(200);

    const retried = await apiDeleteDirectory(
      application,
      fixture.repositoryId,
      "com/acme/tree",
      readDelete,
      etag,
    );
    expect(retried.status).toBe(404);
  });

  it("enforces read and delete coverage for the directory and rejects prefix bypasses", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const application = createApplication();
    const paths = {
      example: "com/example/1.0/a.jar",
      example2: "com/example2/1.0/b.jar",
      nested: "com/example/tree/1.0/c.jar",
    } as const;
    for (const path of Object.values(paths)) {
      expect(
        (await uploadBytes(application, fixture, path, new TextEncoder().encode(path))).status,
      ).toBe(201);
    }
    const exampleEtag = await directoryEtagFromApi(
      application,
      fixture.repositoryId,
      "com/example",
      fixture.token,
    );
    const example2Etag = await directoryEtagFromApi(
      application,
      fixture.repositoryId,
      "com/example2",
      fixture.token,
    );
    const readOnly = await addMavenToken(fixture.repositoryId, {
      capabilities: ["read"],
      grantPrefix: "com/example",
    });
    const deleteOnly = await addMavenToken(fixture.repositoryId, {
      capabilities: ["delete"],
      grantPrefix: "com/example",
    });
    const nestedOnly = await addMavenToken(fixture.repositoryId, {
      capabilities: ["read", "delete"],
      grantPrefix: "com/example/tree",
    });
    const scoped = await addMavenToken(fixture.repositoryId, {
      capabilities: ["read", "delete"],
      grantPrefix: "com/example",
    });

    expect(
      (
        await apiDeleteDirectory(
          application,
          fixture.repositoryId,
          "com/example",
          readOnly,
          exampleEtag,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await apiDeleteDirectory(
          application,
          fixture.repositoryId,
          "com/example",
          deleteOnly,
          exampleEtag,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await apiDeleteDirectory(
          application,
          fixture.repositoryId,
          "com/example",
          nestedOnly,
          exampleEtag,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await apiDeleteDirectory(
          application,
          fixture.repositoryId,
          "com/example2",
          scoped,
          example2Etag,
        )
      ).status,
    ).toBe(403);
    const anonymous = await application.request(
      `${DELETE_ORIGIN}/api/v1/repositories/${fixture.repositoryId}/directories?path=${encodeURIComponent("com/example")}`,
      { method: "DELETE", headers: { "If-Match": exampleEtag } },
      env,
    );
    expect(anonymous.status).toBe(401);
    for (const path of Object.values(paths)) {
      expect(await pointer(fixture.repositoryId, path)).not.toBeNull();
    }

    const deleted = await apiDeleteDirectory(
      application,
      fixture.repositoryId,
      "com/example",
      scoped,
      exampleEtag,
    );
    expect(deleted.status, await deleted.text()).toBe(204);
    expect(await pointer(fixture.repositoryId, paths.example)).toBeNull();
    expect(await pointer(fixture.repositoryId, paths.nested)).toBeNull();
    expect(await pointer(fixture.repositoryId, paths.example2)).not.toBeNull();

    const adminDeleted = await apiDeleteDirectory(
      application,
      fixture.repositoryId,
      "com/example2",
      fixture.token,
      example2Etag,
    );
    expect(adminDeleted.status, await adminDeleted.text()).toBe(204);
    expect(await pointer(fixture.repositoryId, paths.example2)).toBeNull();
  });

  it("rejects invalid directory paths, checksum paths, and file targets without mutation", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const application = createApplication();
    const filePath = "com/acme/tree/1.0/a.jar";
    expect(
      (await uploadBytes(application, fixture, filePath, new TextEncoder().encode("a"))).status,
    ).toBe(201);
    const placeholderTag = '"dir-r1-0"';

    const noPath = await application.request(
      `${DELETE_ORIGIN}/api/v1/repositories/${fixture.repositoryId}/directories`,
      {
        method: "DELETE",
        headers: { Authorization: bearer(fixture.token), "If-Match": placeholderTag },
      },
      env,
    );
    expect(noPath.status).toBe(400);
    expect(
      (
        await apiDeleteDirectory(
          application,
          fixture.repositoryId,
          "com/acme/tree",
          fixture.token,
          placeholderTag,
          "&recursive=true",
        )
      ).status,
    ).toBe(400);
    const invalidPaths = [
      "",
      ".",
      "..",
      "com/acme/",
      "/com/acme/tree",
      "com/acme/../tree",
      "com/acme/*",
      "com/acme/tree/1.0/a.jar.sha1",
      "com/acme/tree/1.0/a.jar.md5",
    ] as const;
    for (const path of invalidPaths) {
      const response = await apiDeleteDirectory(
        application,
        fixture.repositoryId,
        path,
        fixture.token,
        placeholderTag,
      );
      expect(response.status, path).toBe(400);
    }
    expect(
      (
        await apiDeleteDirectory(
          application,
          "not-a-repository-id",
          "com/acme/tree",
          fixture.token,
          placeholderTag,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await apiDeleteDirectory(
          application,
          fixture.repositoryId,
          filePath,
          fixture.token,
          placeholderTag,
        )
      ).status,
    ).toBe(404);
    for (const invalidTag of [
      `W/"${"a".repeat(64)}"`,
      `"${"a".repeat(64)}", "${"b".repeat(64)}"`,
    ]) {
      expect(
        (
          await apiDeleteDirectory(
            application,
            fixture.repositoryId,
            "com/acme/tree",
            fixture.token,
            invalidTag,
          )
        ).status,
      ).toBe(400);
    }
    expect(await pointer(fixture.repositoryId, filePath)).not.toBeNull();
  });

  it("distinguishes missing and existing empty directories and requires a matching precondition", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const application = createApplication();
    const filePath = "com/acme/empty/1.0/a.jar";
    expect(
      (await uploadBytes(application, fixture, filePath, new TextEncoder().encode("a"))).status,
    ).toBe(201);
    const current = await pointer(fixture.repositoryId, filePath);
    const single = await application.request(
      `${DELETE_ORIGIN}/api/v1/repositories/${fixture.repositoryId}/files?path=${encodeURIComponent(filePath)}`,
      {
        method: "DELETE",
        headers: {
          Authorization: bearer(fixture.token),
          "If-Match": `"${current?.sha256 ?? ""}"`,
        },
      },
      env,
    );
    expect(single.status, await single.text()).toBe(204);
    const emptyDirectory = "com/acme/empty/1.0";
    const etag = await directoryEtagFromApi(
      application,
      fixture.repositoryId,
      emptyDirectory,
      fixture.token,
    );

    expect(
      (
        await apiDeleteDirectory(
          application,
          fixture.repositoryId,
          "com/acme/missing",
          fixture.token,
          '"dir-r1-0"',
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await apiDeleteDirectory(
          application,
          fixture.repositoryId,
          emptyDirectory,
          fixture.token,
          null,
        )
      ).status,
    ).toBe(428);
    expect(
      (
        await apiDeleteDirectory(
          application,
          fixture.repositoryId,
          emptyDirectory,
          fixture.token,
          '"dir-r1-0"',
        )
      ).status,
    ).toBe(412);
    const deleted = await apiDeleteDirectory(
      application,
      fixture.repositoryId,
      emptyDirectory,
      fixture.token,
      etag,
    );
    expect(deleted.status, await deleted.text()).toBe(204);
    expect(await directoryRows(fixture.repositoryId)).not.toContain(emptyDirectory);
    expect(await directoryRows(fixture.repositoryId)).toContain("com/acme/empty");
    expect(
      (
        await apiDeleteDirectory(
          application,
          fixture.repositoryId,
          emptyDirectory,
          fixture.token,
          etag,
        )
      ).status,
    ).toBe(404);
  });

  it("returns 412 when a directory changes after its ETag snapshot", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed", allowRedeploy: true });
    const application = createApplication();
    const firstPath = "com/acme/stable/1.0/a.jar";
    const secondPath = "com/acme/stable/1.0/b.jar";
    expect(
      (await uploadBytes(application, fixture, firstPath, new TextEncoder().encode("a"))).status,
    ).toBe(201);
    const staleEtag = await directoryEtagFromApi(
      application,
      fixture.repositoryId,
      "com/acme/stable",
      fixture.token,
    );
    expect(
      (await uploadBytes(application, fixture, secondPath, new TextEncoder().encode("b"))).status,
    ).toBe(201);
    const freshEtag = await directoryEtagFromApi(
      application,
      fixture.repositoryId,
      "com/acme/stable",
      fixture.token,
    );
    expect(freshEtag).not.toBe(staleEtag);

    const stale = await apiDeleteDirectory(
      application,
      fixture.repositoryId,
      "com/acme/stable",
      fixture.token,
      staleEtag,
    );
    expect(stale.status).toBe(412);
    expect(await pointer(fixture.repositoryId, firstPath)).not.toBeNull();
    expect(await pointer(fixture.repositoryId, secondPath)).not.toBeNull();
    expect(
      await env.DB.prepare(`
        SELECT COUNT(*) AS count FROM audit_events
        WHERE repository_id = ? AND action IN ('delete', 'delete.directory')
      `)
        .bind(fixture.repositoryId)
        .first<{ readonly count: number }>(),
    ).toEqual({ count: 0 });

    const deleted = await apiDeleteDirectory(
      application,
      fixture.repositoryId,
      "com/acme/stable",
      fixture.token,
      freshEtag,
    );
    expect(deleted.status, await deleted.text()).toBe(204);
    expect(await pointer(fixture.repositoryId, firstPath)).toBeNull();
    expect(await pointer(fixture.repositoryId, secondPath)).toBeNull();
  });

  it("returns 412 when the directory changes between snapshot and commit", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const application = createApplication();
    const filePath = "com/acme/race/1.0/a.jar";
    expect(
      (await uploadBytes(application, fixture, filePath, new TextEncoder().encode("a"))).status,
    ).toBe(201);
    const actor = await addMavenToken(fixture.repositoryId, {
      capabilities: ["read", "delete"],
      grantPrefix: "",
    });
    const adapter = new D1Delete(env.DB, { now: () => Date.now() });
    let mutated = false;
    const catalog: DeleteCatalogPort = {
      authorize: (input) => adapter.authorize(input),
      findFile: (repositoryId, path) => adapter.findFile(repositoryId, path),
      findRetiredFile: (repositoryId, path, sha256) =>
        adapter.findRetiredFile(repositoryId, path, sha256),
      deleteFile: (input) => adapter.deleteFile(input),
      findDirectory: (repositoryId, path) => adapter.findDirectory(repositoryId, path),
      deleteDirectory: async (input) => {
        if (!mutated) {
          mutated = true;
          await env.DB.prepare(`
            UPDATE directories SET revision = revision + 1
            WHERE repository_id = ? AND path = ?
          `)
            .bind(fixture.repositoryId, "com/acme/race")
            .run();
        }
        return adapter.deleteDirectory(input);
      },
    };
    const service = new DeleteService({ catalog });
    const snapshot = await adapter.findDirectory(
      fixture.repositoryId,
      parseDecodedLogicalPath("com/acme/race"),
    );
    expect(snapshot).not.toBeNull();
    if (snapshot === null) {
      throw new Error("Missing directory snapshot");
    }

    await expect(
      service.deleteDirectory({
        actorTokenId: actor.tokenId,
        actorRole: "service",
        repositoryId: fixture.repositoryId,
        path: parseDecodedLogicalPath("com/acme/race"),
        ifMatch: directoryEtag(snapshot.revision, snapshot.createdAt),
        requiredCapabilities: ["read", "delete"],
        requirePrecondition: true,
        requestId: "req_directory_race",
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(await pointer(fixture.repositoryId, filePath)).not.toBeNull();
    expect(await directoryRows(fixture.repositoryId)).toContain("com/acme/race");
  });

  it("rolls back files, directories, operations, and audit when a late batch statement fails", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed", allowRedeploy: true });
    const application = createApplication();
    const paths = ["com/acme/rollback-dir/1.0/a.jar", "com/acme/rollback-dir/1.0/sub/b.jar"];
    for (const path of paths) {
      expect(
        (await uploadBytes(application, fixture, path, new TextEncoder().encode(path))).status,
      ).toBe(201);
    }
    const beforeCounts = await counts(fixture.repositoryId);
    const beforeDirectories = await directoryRows(fixture.repositoryId);
    const adapter = new D1Delete(env.DB, { now: () => Date.now() });
    const snapshot = await adapter.findDirectory(
      fixture.repositoryId,
      parseDecodedLogicalPath("com/acme/rollback-dir"),
    );
    if (snapshot === null) {
      throw new Error("Missing directory snapshot");
    }

    await expect(
      adapter.deleteDirectory({
        actorTokenId: fixture.token.tokenId,
        actorRole: "admin",
        repository: {
          id: fixture.repositoryId,
          slug: fixture.slug,
          visibility: "private",
          versionPolicy: "mixed",
          allowRedeploy: true,
          status: "active",
          revision: 1,
        },
        expectedDirectory: snapshot,
        ifMatch: directoryEtag(snapshot.revision, snapshot.createdAt),
        requiredCapabilities: ["read", "delete"],
        requestId: "x".repeat(201),
      }),
    ).rejects.toMatchObject({ code: "DATABASE_ERROR" });

    expect(await pointer(fixture.repositoryId, paths[0] ?? "")).not.toBeNull();
    expect(await pointer(fixture.repositoryId, paths[1] ?? "")).not.toBeNull();
    expect(await counts(fixture.repositoryId)).toEqual(beforeCounts);
    expect(await directoryRows(fixture.repositoryId)).toEqual(beforeDirectories);
    expect(
      await env.DB.prepare(`
        SELECT COUNT(*) AS count FROM upload_operations
        WHERE repository_id = ? AND state = 'published'
      `)
        .bind(fixture.repositoryId)
        .first<{ readonly count: number }>(),
    ).toEqual({ count: 2 });
  });

  it("rejects more than 100 files before mutation and allows exactly 100 files", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const application = createApplication();
    await seedDirectPublishedFiles(
      fixture.repositoryId,
      fixture.token.tokenId,
      "com/acme/budget/many",
      101,
    );
    const tooLargeEtag = await directoryEtagFromApi(
      application,
      fixture.repositoryId,
      "com/acme/budget/many",
      fixture.token,
    );
    const tooLarge = await apiDeleteDirectory(
      application,
      fixture.repositoryId,
      "com/acme/budget/many",
      fixture.token,
      tooLargeEtag,
    );
    expect(tooLarge.status).toBe(409);
    expect(await tooLarge.json()).toMatchObject({
      error: { code: "DIRECTORY_TOO_LARGE" },
    });
    expect(await publishedFilesUnder(fixture.repositoryId, "com/acme/budget/many")).toBe(101);
    expect(await directoryRows(fixture.repositoryId)).toContain("com/acme/budget/many");

    await seedDirectPublishedFiles(
      fixture.repositoryId,
      fixture.token.tokenId,
      "com/acme/budget/exact",
      100,
    );
    const exactEtag = await directoryEtagFromApi(
      application,
      fixture.repositoryId,
      "com/acme/budget/exact",
      fixture.token,
    );
    const deleted = await apiDeleteDirectory(
      application,
      fixture.repositoryId,
      "com/acme/budget/exact",
      fixture.token,
      exactEtag,
    );
    expect(deleted.status, await deleted.text()).toBe(204);
    expect(await publishedFilesUnder(fixture.repositoryId, "com/acme/budget/exact")).toBe(0);
    expect(await directoryRows(fixture.repositoryId)).not.toContain("com/acme/budget/exact");
    expect(await publishedFilesUnder(fixture.repositoryId, "com/acme/budget/many")).toBe(101);
    expect(
      await env.DB.prepare(`
        SELECT
          SUM(CASE WHEN action = 'delete' THEN 1 ELSE 0 END) AS file_deletes,
          SUM(CASE WHEN action = 'delete.directory' THEN 1 ELSE 0 END) AS directory_deletes
        FROM audit_events
        WHERE repository_id = ? AND path LIKE 'com/acme/budget/exact%'
      `)
        .bind(fixture.repositoryId)
        .first<{ readonly file_deletes: number; readonly directory_deletes: number }>(),
    ).toEqual({ file_deletes: 100, directory_deletes: 1 });
  });
});
