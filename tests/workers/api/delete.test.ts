import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { D1Delete } from "../../../src/adapters/d1/delete";
import { type DeleteCatalogPort, DeleteService } from "../../../src/application/delete";
import type { ApplicationBindings, TokenMaterial } from "../../../src/application/tokens";
import { parseDecodedLogicalPath } from "../../../src/domain/path";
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
