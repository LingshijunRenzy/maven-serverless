import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";

import { D1Audit } from "../../../src/adapters/d1/audit";
import {
  D1Browse,
  D1BrowseCursorCodec,
  HmacAuditCursorCodec,
} from "../../../src/adapters/d1/browse";
import { D1Catalog } from "../../../src/adapters/d1/catalog";
import {
  D1CursorSigningKeyStore,
  encodeSignedDirectoryCursorPayload,
} from "../../../src/adapters/d1/directories";
import { D1TokenRepository } from "../../../src/adapters/d1/tokens";
import { AuditService } from "../../../src/application/audit";
import { BrowseService, type VisibleFileInfo } from "../../../src/application/browse";
import {
  type ApplicationBindings,
  AuthorizationService,
  createTokenMaterial,
  type Principal,
  parseAuthorization,
  type RepositoryAccessRecord,
} from "../../../src/application/tokens";
import { parseDecodedLogicalPath } from "../../../src/domain/path";
import { createAuditApi } from "../../../src/http/api/audit";
import { createBrowseApi } from "../../../src/http/api/browse";
import {
  authorizedUpload,
  cleanupCatalog,
  DEFAULT_NOW,
  seedCatalogFixture,
  storedObject,
} from "../d1/fixtures";

const origin = "http://127.0.0.1:8787";

interface AuthFixture {
  readonly tokenId: string;
  readonly secret: string;
  readonly header: string;
  readonly principal: Principal;
}

interface BrowsePage {
  readonly items: readonly {
    readonly kind: "directory" | "file";
    readonly name: string;
    readonly path: string;
    readonly size?: number;
    readonly etag?: string;
  }[];
  readonly nextCursor: string | null;
}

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

async function insertIdentity(
  repositoryId: string,
  role: "admin" | "service",
  grants: readonly {
    readonly prefix: string;
    readonly capability: "read" | "deploy" | "delete";
  }[] = [],
): Promise<AuthFixture> {
  const material = await createTokenMaterial();
  await env.DB.prepare(`
    INSERT INTO tokens (
      id, label, secret_hash, role, expires_at, revoked_at, created_at
    ) VALUES (?, 'browse fixture', ?, ?, ?, NULL, ?)
  `)
    .bind(
      material.tokenId,
      material.secretHash,
      role,
      DEFAULT_NOW + 86_400_000,
      DEFAULT_NOW - 1_000,
    )
    .run();
  for (const grant of grants) {
    await env.DB.prepare(`
      INSERT INTO grants (token_id, repository_id, prefix, capability, created_at)
      VALUES (?, ?, ?, ?, ?)
    `)
      .bind(material.tokenId, repositoryId, grant.prefix, grant.capability, DEFAULT_NOW - 1_000)
      .run();
  }
  return {
    tokenId: material.tokenId,
    secret: material.secret,
    header: `Bearer ${material.tokenId}.${material.secret}`,
    principal: { kind: role, tokenId: material.tokenId, role },
  };
}

async function repositoryById(repositoryId: string): Promise<RepositoryAccessRecord | null> {
  const row = await env.DB.prepare(`
    SELECT id, slug, visibility, status, version_policy, allow_redeploy, revision
    FROM repositories
    WHERE id = ?
  `)
    .bind(repositoryId)
    .first<{
      id: string;
      slug: string;
      visibility: "public" | "private";
      status: "active" | "disabled" | "archived";
      version_policy: "release" | "snapshot" | "mixed";
      allow_redeploy: number;
      revision: number;
    }>();
  return row === null
    ? null
    : {
        id: row.id,
        slug: row.slug,
        visibility: row.visibility,
        status: row.status,
        versionPolicy: row.version_policy,
        allowRedeploy: row.allow_redeploy === 1,
        revision: row.revision,
      };
}

async function resolveBrowseIdentity(
  context: Parameters<Parameters<typeof createBrowseApi>[0]["resolveIdentity"]>[0],
  repositoryId: string,
) {
  const repository = await repositoryById(repositoryId);
  if (repository === null || repository.status !== "active") {
    return { kind: "not_found" as const };
  }
  const parsed = parseAuthorization(context.req.header("Authorization") ?? null);
  if (parsed.kind === "invalid") {
    return { kind: "unauthenticated" as const };
  }
  if (parsed.kind === "none") {
    return repository.visibility === "public"
      ? {
          kind: "authorized" as const,
          identity: {
            principal: { kind: "anonymous" as const, tokenId: null, role: null },
            repository,
          },
        }
      : { kind: "unauthenticated" as const };
  }

  const prefix = await env.DB.prepare(`
    SELECT prefix
    FROM grants
    WHERE token_id = ? AND repository_id = ? AND capability = 'read'
    ORDER BY length(prefix) DESC, prefix COLLATE BINARY
    LIMIT 1
  `)
    .bind(parsed.credential.tokenId, repositoryId)
    .first<{ prefix: string }>();
  return new AuthorizationService(new D1TokenRepository(env.DB), {
    now: () => DEFAULT_NOW,
  }).authorize(parsed.credential, {
    repositorySlug: repository.slug,
    path: parseDecodedLogicalPath(prefix?.prefix ?? "", { allowRoot: true }),
    capability: "read",
  });
}

function createProtectedBrowseApp(): Hono<{ Bindings: ApplicationBindings }> {
  const app = new Hono<{ Bindings: ApplicationBindings }>();
  app.route(
    "/api/v1",
    createBrowseApi({
      resolveIdentity: resolveBrowseIdentity,
      service: (bindings) => new BrowseService({ repository: new D1Browse(bindings.DB) }),
    }),
  );
  return app;
}

async function browseRequest(path: string, headers: HeadersInit = {}): Promise<Response> {
  return createProtectedBrowseApp().request(`${origin}${path}`, { headers }, env);
}

async function page(response: Response): Promise<BrowsePage> {
  return (await response.json()) as BrowsePage;
}

describe("CP07 browse projection and audit pagination", { concurrent: false }, () => {
  afterEach(async () => {
    await cleanupCatalog();
  });

  it("filters exact grants before pagination, exposes ancestors, and hides sibling names", async () => {
    const fixture = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
    const versionPrefix = "com/acme/demo/1.0";
    const reader = await insertIdentity(fixture.repository.id, "service", [
      { prefix: versionPrefix, capability: "read" },
    ]);
    await publishFile(catalog, fixture, `${versionPrefix}/A.jar`, "a");
    await publishFile(catalog, fixture, `${versionPrefix}/a.jar`, "a");
    await publishFile(catalog, fixture, `${versionPrefix}/b.jar`, "b");
    await publishFile(catalog, fixture, "com/acmecorp/private/1.0/secret.jar", "c");
    await publishFile(catalog, fixture, "org/other/secret/1.0/secret.jar", "d");

    const rootResponse = await browseRequest(
      `/api/v1/repositories/${fixture.repository.id}/entries?prefix=&limit=1`,
      { Authorization: reader.header },
    );
    expect(rootResponse.status).toBe(200);
    expect(rootResponse.headers.get("Cache-Control")).toBe("no-store");
    expect(await page(rootResponse)).toEqual({
      items: [
        {
          kind: "directory",
          name: "com",
          path: "com",
          etag: expect.stringMatching(/^"dir-r[1-9][0-9]*-[0-9]+"$/u),
          updatedAt: expect.any(Number),
        },
      ],
      nextCursor: null,
    });

    const comResponse = await browseRequest(
      `/api/v1/repositories/${fixture.repository.id}/entries?prefix=com&limit=10`,
      { Authorization: reader.header },
    );
    expect((await page(comResponse)).items).toEqual([
      {
        kind: "directory",
        name: "acme",
        path: "com/acme",
        etag: expect.stringMatching(/^"dir-r[1-9][0-9]*-[0-9]+"$/u),
        updatedAt: expect.any(Number),
      },
    ]);

    const first = await browseRequest(
      `/api/v1/repositories/${fixture.repository.id}/entries?prefix=${encodeURIComponent(versionPrefix)}&limit=1`,
      { Authorization: reader.header },
    );
    const firstBody = await first.text();
    expect(first.status, firstBody).toBe(200);
    const firstPage = JSON.parse(firstBody) as BrowsePage;
    expect(firstPage.items.map((item) => item.name)).toEqual(["A.jar"]);
    expect(firstPage.nextCursor).not.toBeNull();
    const firstText = JSON.stringify(firstPage);
    expect(firstText).not.toContain("acmecorp");
    expect(firstText).not.toContain("secret.jar");
    expect(firstText).not.toContain("repositories/");

    const second = await browseRequest(
      `/api/v1/repositories/${fixture.repository.id}/entries?prefix=${encodeURIComponent(versionPrefix)}&limit=1&cursor=${encodeURIComponent(firstPage.nextCursor ?? "")}`,
      { Authorization: reader.header },
    );
    const secondPage = await page(second);
    expect(secondPage.items.map((item) => item.name)).toEqual(["a.jar"]);
    expect(secondPage.nextCursor).not.toBeNull();

    const third = await browseRequest(
      `/api/v1/repositories/${fixture.repository.id}/entries?prefix=${encodeURIComponent(versionPrefix)}&limit=1&cursor=${encodeURIComponent(secondPage.nextCursor ?? "")}`,
      { Authorization: reader.header },
    );
    const thirdPage = await page(third);
    expect(thirdPage.items.map((item) => item.name)).toEqual(["b.jar"]);
    expect(thirdPage.nextCursor).toBeNull();
  });

  it("never projects a descendant grant through an ancestor file", async () => {
    const fixture = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
    const parentPrefix = "com/secret/private/1.0";
    const filePath = `${parentPrefix}/private-1.0.jar`;
    const futureChildPrefix = `${filePath}/future-child`;
    const reader = await insertIdentity(fixture.repository.id, "service", [
      { prefix: futureChildPrefix, capability: "read" },
    ]);
    await publishFile(catalog, fixture, filePath, "a");

    const parent = await browseRequest(
      `/api/v1/repositories/${fixture.repository.id}/entries?prefix=${encodeURIComponent(parentPrefix)}&limit=50`,
      { Authorization: reader.header },
    );
    const parentBody = await parent.text();
    expect(parent.status, parentBody).toBe(200);
    expect(JSON.parse(parentBody) as BrowsePage).toEqual({
      items: [],
      nextCursor: null,
    });
    expect(parentBody).not.toContain("private-1.0.jar");
    expect(parentBody).not.toContain("a".repeat(64));

    const ancestor = await browseRequest(
      `/api/v1/repositories/${fixture.repository.id}/entries?prefix=com%2Fsecret%2Fprivate&limit=50`,
      { Authorization: reader.header },
    );
    expect(await page(ancestor)).toEqual({
      items: [
        {
          kind: "directory",
          name: "1.0",
          path: parentPrefix,
          etag: expect.stringMatching(/^"dir-r[1-9][0-9]*-[0-9]+"$/u),
          updatedAt: expect.any(Number),
        },
      ],
      nextCursor: null,
    });

    const file = await browseRequest(
      `/api/v1/repositories/${fixture.repository.id}/files?path=${encodeURIComponent(filePath)}`,
      { Authorization: reader.header },
    );
    const fileBody = await file.text();
    expect(file.status, fileBody).toBe(404);
    expect(fileBody).not.toContain("private-1.0.jar");
    expect(fileBody).not.toContain("a".repeat(64));
  });

  it("preserves exact and multiple grants across pagination and repository boundaries", async () => {
    const fixture = await seedCatalogFixture();
    const other = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
    const otherCatalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
    const versionPrefix = "com/acme/demo/1.0";
    const firstPath = `${versionPrefix}/a.jar`;
    const secondPath = `${versionPrefix}/b.jar`;
    const secretPath = `${versionPrefix}/secret.jar`;
    const caseVariantPath = "com/acme/DEMO/1.0/case.jar";
    const siblingPrefixPath = "com/acmecorp/private/1.0/sibling.jar";
    const parentGrantPath = "org/acme/demo/1.0/other.jar";
    const foreignPath = `${versionPrefix}/foreign.jar`;
    const reader = await insertIdentity(fixture.repository.id, "service", [
      { prefix: firstPath, capability: "read" },
      { prefix: secondPath, capability: "read" },
      { prefix: "org/acme/demo", capability: "read" },
    ]);
    await publishFile(catalog, fixture, firstPath, "a");
    await publishFile(catalog, fixture, secondPath, "b");
    await publishFile(catalog, fixture, secretPath, "c");
    await publishFile(catalog, fixture, caseVariantPath, "d");
    await publishFile(catalog, fixture, siblingPrefixPath, "e");
    await publishFile(catalog, fixture, parentGrantPath, "f");
    await publishFile(otherCatalog, other, foreignPath, "1");

    const directFirstPage = await new D1Browse(env.DB).listVisibleEntries({
      actorTokenId: reader.tokenId,
      actorRole: "service",
      repositoryId: fixture.repository.id,
      prefix: parseDecodedLogicalPath(versionPrefix),
      cursor: null,
      limit: 1,
    });
    expect(directFirstPage.items.map(({ name }) => name)).toEqual(["a.jar"]);

    const first = await browseRequest(
      `/api/v1/repositories/${fixture.repository.id}/entries?prefix=${encodeURIComponent(versionPrefix)}&limit=1`,
      { Authorization: reader.header },
    );
    const firstBody = await first.text();
    expect(first.status, firstBody).toBe(200);
    const firstPage = JSON.parse(firstBody) as BrowsePage;
    expect(firstPage.items).toEqual([
      {
        kind: "file",
        name: "a.jar",
        path: firstPath,
        size: 128,
        etag: `"${"a".repeat(64)}"`,
        updatedAt: expect.any(Number),
      },
    ]);
    if (firstPage.nextCursor === null) {
      throw new Error("Expected an exact-grant cursor");
    }

    const directSecondPage = await new D1Browse(env.DB).listVisibleEntries({
      actorTokenId: reader.tokenId,
      actorRole: "service",
      repositoryId: fixture.repository.id,
      prefix: parseDecodedLogicalPath(versionPrefix),
      cursor: firstPage.nextCursor,
      limit: 1,
    });
    expect(directSecondPage.items.map(({ name }) => name)).toEqual(["b.jar"]);

    const second = await browseRequest(
      `/api/v1/repositories/${fixture.repository.id}/entries?prefix=${encodeURIComponent(versionPrefix)}&limit=1&cursor=${encodeURIComponent(firstPage.nextCursor)}`,
      { Authorization: reader.header },
    );
    const secondBody = await second.text();
    expect(second.status, secondBody).toBe(200);
    const secondPage = JSON.parse(secondBody) as BrowsePage;
    expect(secondPage.items.map(({ name }) => name)).toEqual(["b.jar"]);
    expect(secondPage.nextCursor).toBeNull();

    const boundary = await browseRequest(
      `/api/v1/repositories/${fixture.repository.id}/entries?prefix=com&limit=10`,
      { Authorization: reader.header },
    );
    const boundaryBody = await boundary.text();
    expect(boundary.status, boundaryBody).toBe(200);
    expect(JSON.parse(boundaryBody) as BrowsePage).toEqual({
      items: [
        {
          kind: "directory",
          name: "acme",
          path: "com/acme",
          etag: expect.stringMatching(/^"dir-r[1-9][0-9]*-[0-9]+"$/u),
          updatedAt: expect.any(Number),
        },
      ],
      nextCursor: null,
    });
    expect(boundaryBody).not.toContain("acmecorp");
    expect(boundaryBody).not.toContain("DEMO");

    const caseAndSegmentBoundary = await browseRequest(
      `/api/v1/repositories/${fixture.repository.id}/entries?prefix=com%2Facme&limit=10`,
      { Authorization: reader.header },
    );
    expect(await page(caseAndSegmentBoundary)).toEqual({
      items: [
        {
          kind: "directory",
          name: "demo",
          path: "com/acme/demo",
          etag: expect.stringMatching(/^"dir-r[1-9][0-9]*-[0-9]+"$/u),
          updatedAt: expect.any(Number),
        },
      ],
      nextCursor: null,
    });

    const parentGrant = await browseRequest(
      `/api/v1/repositories/${fixture.repository.id}/entries?prefix=org%2Facme%2Fdemo&limit=10`,
      { Authorization: reader.header },
    );
    expect((await page(parentGrant)).items.map(({ name }) => name)).toEqual(["1.0"]);

    const deniedExact = await browseRequest(
      `/api/v1/repositories/${fixture.repository.id}/files?path=${encodeURIComponent(secretPath)}`,
      { Authorization: reader.header },
    );
    expect(deniedExact.status).toBe(404);

    const crossRepository = await browseRequest(
      `/api/v1/repositories/${other.repository.id}/entries?prefix=${encodeURIComponent(versionPrefix)}&limit=10`,
      { Authorization: reader.header },
    );
    const crossRepositoryBody = await crossRepository.text();
    expect(crossRepository.status, crossRepositoryBody).toBe(403);
    expect(crossRepositoryBody).not.toContain("foreign.jar");
    expect(crossRepositoryBody).not.toContain("1".repeat(64));
  });

  it("rejects malformed, cross-prefix, cross-repository, and re-signed wrong-order cursors", async () => {
    const fixture = await seedCatalogFixture();
    const other = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
    const versionPrefix = "com/acme/demo/1.0";
    const reader = await insertIdentity(fixture.repository.id, "service", [
      { prefix: versionPrefix, capability: "read" },
    ]);
    const otherReader = await insertIdentity(other.repository.id, "service", [
      { prefix: versionPrefix, capability: "read" },
    ]);
    await publishFile(catalog, fixture, `${versionPrefix}/a.jar`, "a");
    await publishFile(catalog, fixture, `${versionPrefix}/b.jar`, "b");
    await publishFile(catalog, other, `${versionPrefix}/a.jar`, "c");

    const first = await browseRequest(
      `/api/v1/repositories/${fixture.repository.id}/entries?prefix=${encodeURIComponent(versionPrefix)}&limit=1`,
      { Authorization: reader.header },
    );
    const cursor = (await page(first)).nextCursor;
    if (cursor === null) {
      throw new Error("Expected a next cursor");
    }

    const cases = [
      browseRequest(
        `/api/v1/repositories/${fixture.repository.id}/entries?prefix=${encodeURIComponent(versionPrefix)}&limit=1&cursor=${encodeURIComponent(`${cursor}x`)}`,
        { Authorization: reader.header },
      ),
      browseRequest(
        `/api/v1/repositories/${fixture.repository.id}/entries?prefix=com&limit=1&cursor=${encodeURIComponent(cursor)}`,
        { Authorization: reader.header },
      ),
      browseRequest(
        `/api/v1/repositories/${other.repository.id}/entries?prefix=${encodeURIComponent(versionPrefix)}&limit=1&cursor=${encodeURIComponent(cursor)}`,
        { Authorization: otherReader.header },
      ),
      browseRequest(
        `/api/v1/repositories/${fixture.repository.id}/entries?prefix=${encodeURIComponent(versionPrefix)}&limit=101`,
        { Authorization: reader.header },
      ),
      browseRequest(
        `/api/v1/repositories/${fixture.repository.id}/entries?prefix=${encodeURIComponent(versionPrefix)}&limit=1&limit=2`,
        { Authorization: reader.header },
      ),
      browseRequest(`/api/v1/repositories/${fixture.repository.id}/entries?prefix=com%252Facme`, {
        Authorization: reader.header,
      }),
      browseRequest(
        `/api/v1/repositories/${fixture.repository.id}/entries?prefix=${encodeURIComponent(versionPrefix)}&unexpected=1`,
        { Authorization: reader.header },
      ),
    ];
    for (const response of await Promise.all(cases)) {
      expect(response.status).toBe(400);
    }

    const keyStore = new D1CursorSigningKeyStore(env.DB);
    const codec = new D1BrowseCursorCodec(keyStore);
    const state = await codec.decode(cursor);
    const wrongOrder = await encodeSignedDirectoryCursorPayload(
      new TextEncoder().encode(JSON.stringify({ ...state, order: "file-first-v1" })),
      await keyStore.ensure(),
    );
    const wrongOrderResponse = await browseRequest(
      `/api/v1/repositories/${fixture.repository.id}/entries?prefix=${encodeURIComponent(versionPrefix)}&limit=1&cursor=${encodeURIComponent(wrongOrder)}`,
      { Authorization: reader.header },
    );
    expect(wrongOrderResponse.status).toBe(400);
  });

  it("binds entry cursors and row access to the exact viewer identity", async () => {
    const fixture = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
    const versionPrefix = "com/acme/demo/1.0";
    const firstService = await insertIdentity(fixture.repository.id, "service", [
      { prefix: versionPrefix, capability: "read" },
    ]);
    const secondService = await insertIdentity(fixture.repository.id, "service", [
      { prefix: versionPrefix, capability: "read" },
    ]);
    const firstAdmin = await insertIdentity(fixture.repository.id, "admin");
    const secondAdmin = await insertIdentity(fixture.repository.id, "admin");
    await publishFile(catalog, fixture, `${versionPrefix}/a.jar`, "a");
    await publishFile(catalog, fixture, `${versionPrefix}/b.jar`, "b");

    const first = await browseRequest(
      `/api/v1/repositories/${fixture.repository.id}/entries?prefix=${encodeURIComponent(versionPrefix)}&limit=1`,
      { Authorization: firstService.header },
    );
    const serviceCursor = (await page(first)).nextCursor;
    if (serviceCursor === null) {
      throw new Error("Expected a service cursor");
    }
    const serviceState = await new D1BrowseCursorCodec(new D1CursorSigningKeyStore(env.DB)).decode(
      serviceCursor,
    );
    expect(serviceState.viewer).toBe(`service:${firstService.tokenId}`);

    const serviceReplays = await Promise.all([
      browseRequest(
        `/api/v1/repositories/${fixture.repository.id}/entries?prefix=${encodeURIComponent(versionPrefix)}&limit=1&cursor=${encodeURIComponent(serviceCursor)}`,
        { Authorization: secondService.header },
      ),
      browseRequest(
        `/api/v1/repositories/${fixture.repository.id}/entries?prefix=${encodeURIComponent(versionPrefix)}&limit=1&cursor=${encodeURIComponent(serviceCursor)}`,
        { Authorization: firstAdmin.header },
      ),
    ]);
    expect(serviceReplays.map((response) => response.status)).toEqual([400, 400]);

    await env.DB.prepare("UPDATE repositories SET visibility = 'public' WHERE id = ?")
      .bind(fixture.repository.id)
      .run();
    const anonymous = await browseRequest(
      `/api/v1/repositories/${fixture.repository.id}/entries?prefix=${encodeURIComponent(versionPrefix)}&limit=1`,
    );
    const anonymousCursor = (await page(anonymous)).nextCursor;
    if (anonymousCursor === null) {
      throw new Error("Expected an anonymous cursor");
    }
    const anonymousState = await new D1BrowseCursorCodec(
      new D1CursorSigningKeyStore(env.DB),
    ).decode(anonymousCursor);
    expect(anonymousState.viewer).toBe("anonymous");

    const admin = await browseRequest(
      `/api/v1/repositories/${fixture.repository.id}/entries?prefix=${encodeURIComponent(versionPrefix)}&limit=1`,
      { Authorization: firstAdmin.header },
    );
    const adminCursor = (await page(admin)).nextCursor;
    if (adminCursor === null) {
      throw new Error("Expected an admin cursor");
    }
    const adminState = await new D1BrowseCursorCodec(new D1CursorSigningKeyStore(env.DB)).decode(
      adminCursor,
    );
    expect(adminState.viewer).toBe(`admin:${firstAdmin.tokenId}`);

    const mixedReplays = await Promise.all([
      browseRequest(
        `/api/v1/repositories/${fixture.repository.id}/entries?prefix=${encodeURIComponent(versionPrefix)}&limit=1&cursor=${encodeURIComponent(anonymousCursor)}`,
        { Authorization: firstService.header },
      ),
      browseRequest(
        `/api/v1/repositories/${fixture.repository.id}/entries?prefix=${encodeURIComponent(versionPrefix)}&limit=1&cursor=${encodeURIComponent(adminCursor)}`,
        { Authorization: secondAdmin.header },
      ),
      browseRequest(
        `/api/v1/repositories/${fixture.repository.id}/entries?prefix=${encodeURIComponent(versionPrefix)}&limit=1&cursor=${encodeURIComponent(adminCursor)}`,
      ),
    ]);
    expect(mixedReplays.map((response) => response.status)).toEqual([400, 400, 400]);

    await env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE id = ?")
      .bind(DEFAULT_NOW, firstService.tokenId)
      .run();
    const direct = new D1Browse(env.DB);
    const revokedPage = await direct.listVisibleEntries({
      actorTokenId: firstService.tokenId,
      actorRole: "service",
      repositoryId: fixture.repository.id,
      prefix: parseDecodedLogicalPath(versionPrefix),
      cursor: null,
      limit: 50,
    });
    expect(revokedPage.items).toEqual([]);
    expect(
      await direct.findVisibleFile({
        actorTokenId: firstService.tokenId,
        actorRole: "service",
        repositoryId: fixture.repository.id,
        path: parseDecodedLogicalPath(`${versionPrefix}/a.jar`),
      }),
    ).toBeNull();
  });

  it("returns file digests without storage keys only after exact path authorization", async () => {
    const fixture = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
    const reader = await insertIdentity(fixture.repository.id, "service", [
      { prefix: "com/acme/demo", capability: "read" },
    ]);
    await publishFile(catalog, fixture, "com/acme/demo/1.0/demo.jar", "a");
    await publishFile(catalog, fixture, "com/acmecorp/private/1.0/secret.jar", "b");

    const allowed = await browseRequest(
      `/api/v1/repositories/${fixture.repository.id}/files?path=${encodeURIComponent("com/acme/demo/1.0/demo.jar")}`,
      { Authorization: reader.header },
    );
    const allowedText = await allowed.text();
    expect(allowed.status, allowedText).toBe(200);
    expect(JSON.parse(allowedText) as VisibleFileInfo).toMatchObject({
      kind: "file",
      name: "demo.jar",
      path: "com/acme/demo/1.0/demo.jar",
      digests: {
        md5: "a".repeat(32),
        sha1: "a".repeat(40),
        sha256: "a".repeat(64),
        sha512: "a".repeat(128),
      },
    });
    expect(allowedText).not.toContain("objectKey");
    expect(allowedText).not.toContain("uploadId");
    expect(allowedText).not.toContain("repositories/");

    const denied = await browseRequest(
      `/api/v1/repositories/${fixture.repository.id}/files?path=${encodeURIComponent("com/acmecorp/private/1.0/secret.jar")}`,
      { Authorization: reader.header },
    );
    const deniedText = await denied.text();
    expect(denied.status).toBe(404);
    expect(deniedText).not.toContain("b".repeat(64));
    expect(deniedText).not.toContain("secret.jar");
  });

  it("applies public to private and archive changes on the next request", async () => {
    const fixture = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
    const reader = await insertIdentity(fixture.repository.id, "service", [
      { prefix: "com/acme/demo", capability: "read" },
    ]);
    await publishFile(catalog, fixture, "com/acme/demo/1.0/demo.jar", "a");

    await env.DB.prepare("UPDATE repositories SET visibility = 'public' WHERE id = ?")
      .bind(fixture.repository.id)
      .run();
    expect(
      (
        await browseRequest(
          `/api/v1/repositories/${fixture.repository.id}/entries?prefix=com%2Facme`,
        )
      ).status,
    ).toBe(200);

    await env.DB.prepare("UPDATE repositories SET visibility = 'private' WHERE id = ?")
      .bind(fixture.repository.id)
      .run();
    expect(
      (
        await browseRequest(
          `/api/v1/repositories/${fixture.repository.id}/entries?prefix=com%2Facme`,
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await browseRequest(
          `/api/v1/repositories/${fixture.repository.id}/entries?prefix=com%2Facme`,
          { Authorization: reader.header },
        )
      ).status,
    ).toBe(200);

    await env.DB.prepare("UPDATE repositories SET status = 'archived' WHERE id = ?")
      .bind(fixture.repository.id)
      .run();
    expect(
      (
        await browseRequest(
          `/api/v1/repositories/${fixture.repository.id}/entries?prefix=com%2Facme`,
          { Authorization: reader.header },
        )
      ).status,
    ).toBe(404);
  });

  it("supports a near-maximum prefix with a signed cursor larger than the old payload limit", async () => {
    const fixture = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
    const segment = "p".repeat(249);
    const prefix = [segment, segment, segment, segment].join("/");
    const reader = await insertIdentity(fixture.repository.id, "service", [
      { prefix, capability: "read" },
    ]);
    await publishFile(catalog, fixture, `${prefix}/a.jar`, "a");
    await publishFile(catalog, fixture, `${prefix}/b.jar`, "b");

    const encodedPrefix = encodeURIComponent(prefix);
    const first = await browseRequest(
      `/api/v1/repositories/${fixture.repository.id}/entries?prefix=${encodedPrefix}&limit=1`,
      { Authorization: reader.header },
    );
    const firstPage = await page(first);
    expect(firstPage.items.map((item) => item.name)).toEqual(["a.jar"]);
    if (firstPage.nextCursor === null) {
      throw new Error("Expected a long-prefix cursor");
    }
    expect(firstPage.nextCursor.length).toBeGreaterThan(2_700);

    const second = await browseRequest(
      `/api/v1/repositories/${fixture.repository.id}/entries?prefix=${encodedPrefix}&limit=1&cursor=${encodeURIComponent(firstPage.nextCursor)}`,
      { Authorization: reader.header },
    );
    expect((await page(second)).items.map((item) => item.name)).toEqual(["b.jar"]);
  });

  it("paginates audit with a signed cursor and redacts credential-like fields and object keys", async () => {
    const fixture = await seedCatalogFixture();
    const admin = await insertIdentity(fixture.repository.id, "admin");
    const service = await insertIdentity(fixture.repository.id, "service", [
      { prefix: "com/acme", capability: "read" },
    ]);
    const audit = new D1Audit(env.DB);
    await audit.append({
      actorId: fixture.tokenId,
      repositoryId: fixture.repository.id,
      path: null,
      action: "publish",
      outcome: "created",
      requestId: "req_safe",
      createdAt: DEFAULT_NOW - 2,
    });
    await audit.append({
      actorId: fixture.tokenId,
      repositoryId: fixture.repository.id,
      path: parseDecodedLogicalPath("repositories/repo/objects/upload"),
      action: `Bearer ${service.tokenId}.${service.secret}`,
      outcome: "repositories/repo/objects/upload",
      requestId: service.secret,
      createdAt: DEFAULT_NOW - 1,
    });
    await audit.append({
      actorId: fixture.tokenId,
      repositoryId: fixture.repository.id,
      path: null,
      action: "publish",
      outcome: "replaced",
      requestId: "req_latest",
      createdAt: DEFAULT_NOW,
    });

    const app = new Hono<{ Bindings: ApplicationBindings }>();
    app.route(
      "/api/v1",
      createAuditApi({
        adminGuard: async (context) =>
          context.req.header("Authorization") === admin.header ? { tokenId: admin.tokenId } : null,
        service: (bindings) =>
          new AuditService({
            store: new D1Audit(bindings.DB),
            cursorCodec: new HmacAuditCursorCodec(new D1CursorSigningKeyStore(bindings.DB)),
          }),
      }),
    );
    const request = (path: string) =>
      app.request(`${origin}${path}`, { headers: { Authorization: admin.header } }, env);

    const first = await request("/api/v1/audit?limit=1");
    const firstBody = await first.text();
    expect(first.status, firstBody).toBe(200);
    expect(firstBody).toContain("req_latest");
    expect(firstBody).not.toContain("repositories/repo/objects/upload");
    const firstPage = JSON.parse(firstBody) as {
      items: readonly { id: number }[];
      nextCursor: string | null;
    };
    expect(firstPage.nextCursor).not.toBeNull();

    const second = await request(
      `/api/v1/audit?limit=1&cursor=${encodeURIComponent(firstPage.nextCursor ?? "")}`,
    );
    const secondBody = await second.text();
    expect(second.status, secondBody).toBe(200);
    expect(secondBody).not.toContain(service.secret);
    expect(secondBody).not.toContain("repositories/repo/objects/upload");
    expect(secondBody).toContain('"action":"redacted"');
    expect(secondBody).toContain('"outcome":"redacted"');
    expect(secondBody).toContain('"path":null');

    const tampered = await request(
      `/api/v1/audit?limit=1&cursor=${encodeURIComponent(`${firstPage.nextCursor ?? ""}x`)}`,
    );
    expect(tampered.status).toBe(400);

    const forbidden = await app.request(
      `${origin}/api/v1/audit`,
      {
        headers: { Authorization: service.header },
      },
      env,
    );
    expect(forbidden.status).toBe(403);
    expect(await forbidden.text()).not.toContain(service.secret);
  });
});
