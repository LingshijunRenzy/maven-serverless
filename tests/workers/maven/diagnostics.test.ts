import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { D1Catalog } from "../../../src/adapters/d1/catalog";
import { CatalogError } from "../../../src/adapters/d1/errors";
import { D1TokenRepository } from "../../../src/adapters/d1/tokens";
import { ArtifactStoreError } from "../../../src/adapters/r2/errors";
import { R2ArtifactStore } from "../../../src/adapters/r2/store";
import type { AuditService } from "../../../src/application/audit";
import { BootstrapService } from "../../../src/application/bootstrap";
import type { BrowseService } from "../../../src/application/browse";
import { type DeleteService, DeleteServiceError } from "../../../src/application/delete";
import {
  type RepositoryManagementService,
  RepositoryServiceError,
} from "../../../src/application/repositories";
import { SessionService } from "../../../src/application/session";
import { type ApplicationBindings, AuthorizationService } from "../../../src/application/tokens";
import type { ArtifactStore as ArtifactStorePort } from "../../../src/domain/publication";
import { createAuditApi } from "../../../src/http/api/audit";
import { createBootstrapHandler } from "../../../src/http/api/bootstrap";
import { createBrowseApi } from "../../../src/http/api/browse";
import { createFileDeleteApi } from "../../../src/http/api/delete";
import { createRepositoryApi } from "../../../src/http/api/repositories";
import { createApiRouter } from "../../../src/http/api/router";
import { createSessionApiRouter } from "../../../src/http/api/session";
import { createTokensRouter, type TokenManagementVariables } from "../../../src/http/api/tokens";
import { createMavenRouter } from "../../../src/http/maven";
import { createMavenDeleteRouter } from "../../../src/http/maven-delete";
import type { ApiAuthVariables } from "../../../src/http/middleware/api-auth";
import { createApplication, scheduled } from "../../../src/index";
import { authorizedUpload, DEFAULT_NOW, seedCatalogFixture, storedObject } from "../d1/fixtures";
import {
  addMavenToken,
  authorization,
  cleanupMaven,
  mavenRequest,
  seedMaven,
  uploadBytes,
} from "./helpers";

type Diagnostic = Record<string, unknown>;

function parseDiagnostic(call: readonly unknown[]): Diagnostic | null {
  const [line] = call;
  if (typeof line !== "string") {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(line);
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function applicationDiagnostics(spy: {
  readonly mock: { readonly calls: readonly (readonly unknown[])[] };
}): Diagnostic[] {
  expect(spy.mock.calls).toHaveLength(1);
  return spy.mock.calls
    .map((call) => parseDiagnostic(call))
    .filter(
      (event): event is Diagnostic => event !== null && event.type === "application.diagnostic",
    );
}

function expectRedacted(diagnostic: Diagnostic | undefined, forbidden: readonly string[]): void {
  const serialized = JSON.stringify(diagnostic);
  for (const value of forbidden) {
    expect(serialized).not.toContain(value);
  }
}

function diagnosticStore(overrides: Partial<ArtifactStorePort>): ArtifactStorePort {
  const store = new R2ArtifactStore(env.R2_ARTIFACTS);
  return {
    write: overrides.write ?? ((input) => store.write(input)),
    head: overrides.head ?? ((key) => store.head(key)),
    read: overrides.read ?? ((key, range) => store.read(key, range)),
    delete: overrides.delete ?? ((key) => store.delete(key)),
    abortMultipart:
      overrides.abortMultipart ?? ((key, multipartId) => store.abortMultipart(key, multipartId)),
  };
}

describe("structured application diagnostics", { concurrent: false }, () => {
  beforeEach(cleanupMaven);
  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanupMaven();
  });

  it("reports a deleted published R2 object with repository context and redacts the request", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const path = "com/acme/diagnostics/missing/1.0/missing-1.0.jar";
    const app = createApplication();
    expect(
      (await uploadBytes(app, fixture, path, new TextEncoder().encode("published"))).status,
    ).toBe(201);
    const pointer = await env.DB.prepare(`
      SELECT object_key FROM files WHERE repository_id = ? AND path = ?
    `)
      .bind(fixture.repositoryId, path)
      .first<{ object_key: string }>();
    const objectKey = pointer?.object_key ?? "";
    expect(objectKey).not.toBe("");
    await env.R2_ARTIFACTS.delete(objectKey);

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const querySecret = "QUERY_SECRET_MUST_NOT_APPEAR";
    const cookieSecret = "COOKIE_SECRET_MUST_NOT_APPEAR";
    const sqlSecret = "SELECT_SECRET_MUST_NOT_APPEAR";
    const response = await mavenRequest(app, fixture, `${path}?debug=${querySecret}`, {
      headers: {
        Authorization: authorization(fixture),
        Cookie: `maven_session_dev=${cookieSecret}`,
        "X-Debug-SQL": sqlSecret,
      },
    });

    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const requestId = response.headers.get("X-Request-ID") ?? "";
    expect(await response.text()).toContain(
      `R2_OBJECT_MISSING: Published R2 object is missing request=${requestId}`,
    );
    const diagnostics = applicationDiagnostics(errorSpy);
    expect(diagnostics).toHaveLength(1);
    const [diagnostic] = diagnostics;
    expect(diagnostic).toMatchObject({
      event: "maven.published_object.missing",
      level: "error",
      errorCode: "R2_OBJECT_MISSING",
      requestId,
      repositoryId: fixture.repositoryId,
      repositorySlug: fixture.slug,
      canonicalPath: path,
      operationId: null,
    });
    const serialized = JSON.stringify(diagnostic);
    for (const forbidden of [
      fixture.token.tokenId,
      fixture.token.secret,
      "Bearer ",
      cookieSecret,
      querySecret,
      sqlSecret,
      objectKey,
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("reports an inconsistent published object", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const path = "com/acme/diagnostics/inconsistent/1.0/inconsistent-1.0.jar";
    const app = createApplication();
    expect(
      (await uploadBytes(app, fixture, path, new TextEncoder().encode("published"))).status,
    ).toBe(201);
    const pointer = await env.DB.prepare(`
      SELECT object_key FROM files WHERE repository_id = ? AND path = ?
    `)
      .bind(fixture.repositoryId, path)
      .first<{ object_key: string }>();
    await env.R2_ARTIFACTS.put(pointer?.object_key ?? "", new TextEncoder().encode("wrong-size"));

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = await mavenRequest(app, fixture, path, {
      method: "HEAD",
      headers: { Authorization: authorization(fixture) },
    });
    expect(response.status).toBe(503);
    const diagnostics = applicationDiagnostics(errorSpy);
    expect(diagnostics).toHaveLength(1);
    const [diagnostic] = diagnostics;
    expect(diagnostic).toMatchObject({
      event: "maven.published_object.inconsistent",
      errorCode: "R2_OBJECT_INCONSISTENT",
      requestId: response.headers.get("X-Request-ID"),
      repositoryId: fixture.repositoryId,
      canonicalPath: path,
    });
    expect(JSON.stringify(diagnostic)).not.toContain(pointer?.object_key ?? "");
  });

  it("reports unknown Maven failures without logging credentials, SQL, or request bodies", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const path = "com/acme/diagnostics/unknown/1.0/unknown-1.0.jar";
    const sqlSecret = "SELECT secret FROM credentials";
    const cookieSecret = "COOKIE_SECRET_MUST_NOT_APPEAR";
    const bodySecret = "RAW_BODY_SECRET_MUST_NOT_APPEAR";
    const store = diagnosticStore({
      write: async () => {
        throw new Error(sqlSecret);
      },
    });
    const app = createApplication({
      mavenRouter: createMavenRouter({ store: () => store }),
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = await mavenRequest(app, fixture, path, {
      method: "PUT",
      headers: {
        Authorization: authorization(fixture),
        Cookie: `maven_session_dev=${cookieSecret}`,
        "X-Debug-SQL": sqlSecret,
      },
      body: bodySecret,
    });

    expect(response.status).toBe(500);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const requestId = response.headers.get("X-Request-ID") ?? "";
    expect(await response.text()).toBe(
      `INTERNAL_ERROR: Internal server error request=${requestId}\n`,
    );
    const diagnostics = applicationDiagnostics(errorSpy);
    expect(diagnostics).toHaveLength(1);
    const [diagnostic] = diagnostics;
    expect(diagnostic).toMatchObject({
      event: "maven.unknown.failure",
      errorCode: "INTERNAL_ERROR",
      requestId,
      repositoryId: fixture.repositoryId,
      repositorySlug: fixture.slug,
      canonicalPath: path,
      operationId: null,
    });
    const serialized = JSON.stringify(diagnostic);
    for (const forbidden of [
      fixture.token.tokenId,
      fixture.token.secret,
      "Bearer ",
      cookieSecret,
      sqlSecret,
      bodySecret,
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("reports a non-Maven unknown 500 with a safe request ID", async () => {
    const app = createApplication();
    const querySecret = "QUERY_SECRET_MUST_NOT_APPEAR";
    const cookieSecret = "COOKIE_SECRET_MUST_NOT_APPEAR";
    const bearerSecret = "BEARER_SECRET_MUST_NOT_APPEAR";
    const errorSecret = "UNKNOWN_ERROR_SECRET_MUST_NOT_APPEAR";
    app.get("/diagnostic-test", () => {
      throw new Error(errorSecret);
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = await app.request(
      `http://127.0.0.1:8787/diagnostic-test?secret=${querySecret}`,
      {
        headers: {
          Authorization: `Bearer ${bearerSecret}`,
          Cookie: `maven_session_dev=${cookieSecret}`,
        },
      },
      env,
    );

    expect(response.status).toBe(500);
    const requestId = response.headers.get("X-Request-ID") ?? "";
    expect(requestId).toMatch(/^req_[0-9a-f-]{36}$/u);
    const body = (await response.json()) as { error: { requestId: string } };
    expect(body.error.requestId).toBe(requestId);
    const [diagnostic] = applicationDiagnostics(errorSpy);
    expect(diagnostic).toMatchObject({
      event: "http.unknown.failure",
      errorCode: "INTERNAL_ERROR",
      requestId,
      repositoryId: null,
      canonicalPath: null,
    });
    const serialized = JSON.stringify(diagnostic);
    for (const forbidden of [querySecret, cookieSecret, bearerSecret, errorSecret, "Bearer "]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("reports storage failures with a safe error code", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const path = "com/acme/diagnostics/storage/1.0/storage-1.0.jar";
    expect(
      (await uploadBytes(createApplication(), fixture, path, new TextEncoder().encode("published")))
        .status,
    ).toBe(201);
    const pointer = await env.DB.prepare(`
      SELECT object_key FROM files WHERE repository_id = ? AND path = ?
    `)
      .bind(fixture.repositoryId, path)
      .first<{ object_key: string }>();
    const store = diagnosticStore({
      head: async () => {
        throw new ArtifactStoreError(
          "R2_READ_ERROR",
          `failed DELETE FROM secrets WHERE key='${pointer?.object_key ?? ""}'`,
        );
      },
    });
    const app = createApplication({
      mavenRouter: createMavenRouter({ store: () => store }),
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = await mavenRequest(app, fixture, path, {
      headers: { Authorization: authorization(fixture) },
    });

    expect(response.status).toBe(503);
    const diagnostics = applicationDiagnostics(errorSpy);
    expect(diagnostics).toHaveLength(1);
    const [diagnostic] = diagnostics;
    expect(diagnostic).toMatchObject({
      event: "maven.storage.failure",
      errorCode: "R2_READ_ERROR",
      requestId: response.headers.get("X-Request-ID"),
      repositoryId: fixture.repositoryId,
      canonicalPath: path,
    });
    const serialized = JSON.stringify(diagnostic);
    expect(serialized).not.toContain(pointer?.object_key ?? "");
    expect(serialized).not.toContain("DELETE FROM secrets");
  });

  it("reports Maven authorization storage failures with the available request context", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const path = "com/acme/diagnostics/auth-storage/1.0/auth-storage-1.0.jar";
    const authorizationService = new AuthorizationService(new D1TokenRepository(env.DB));
    const failingAuthorization = new Proxy(authorizationService, {
      get(target, property, receiver) {
        if (property === "authorize") {
          return async () => ({ kind: "unavailable" });
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const app = createApplication({
      mavenRouter: createMavenRouter({ authorization: () => failingAuthorization }),
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = await mavenRequest(app, fixture, path, {
      headers: { Authorization: authorization(fixture) },
    });

    expect(response.status).toBe(503);
    const diagnostics = applicationDiagnostics(errorSpy);
    expect(diagnostics).toHaveLength(1);
    const [diagnostic] = diagnostics;
    expect(diagnostic).toMatchObject({
      event: "maven.storage.failure",
      errorCode: "AUTHORIZATION_UNAVAILABLE",
      requestId: response.headers.get("X-Request-ID"),
      repositoryId: null,
      repositorySlug: fixture.slug,
      canonicalPath: path,
    });
  });

  it("classifies Maven and Maven DELETE configuration failures consistently", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed", allowRedeploy: true });
    const path = "com/acme/diagnostics/configuration/1.0/configuration-1.0.jar";
    const configurationSecret = "CONFIGURATION_SECRET_MUST_NOT_APPEAR";
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const app = createApplication({
      mavenRouter: createMavenRouter({
        authFailure: () => {
          throw new Error(configurationSecret);
        },
      }),
    });

    for (const method of ["GET", "PUT"] as const) {
      const response = await mavenRequest(app, fixture, path, {
        method,
        headers: { Authorization: authorization(fixture) },
      });
      expect(response.status, method).toBe(503);
      expect(await response.text(), method).toContain("CONFIGURATION_UNAVAILABLE");
      const [diagnostic] = applicationDiagnostics(errorSpy);
      expect(diagnostic).toMatchObject({
        event: "http.configuration.failure",
        errorCode: "CONFIGURATION_UNAVAILABLE",
        requestId: response.headers.get("X-Request-ID"),
        repositoryId: null,
        repositorySlug: fixture.slug,
        canonicalPath: path,
      });
      expectRedacted(diagnostic, [configurationSecret]);
      errorSpy.mockClear();
    }

    const deleteApp = new Hono<{ Bindings: ApplicationBindings }>();
    deleteApp.route(
      "/maven",
      createMavenDeleteRouter({
        authFailure: () => {
          throw new Error(configurationSecret);
        },
      }),
    );
    const deleted = await mavenRequest(deleteApp, fixture, path, {
      method: "DELETE",
      headers: { Authorization: authorization(fixture) },
    });
    expect(deleted.status).toBe(503);
    expect(await deleted.text()).toContain("CONFIGURATION_UNAVAILABLE");
    const [deleteDiagnostic] = applicationDiagnostics(errorSpy);
    expect(deleteDiagnostic).toMatchObject({
      event: "http.configuration.failure",
      errorCode: "CONFIGURATION_UNAVAILABLE",
      requestId: deleted.headers.get("X-Request-ID"),
      repositoryId: null,
      repositorySlug: fixture.slug,
      canonicalPath: path,
    });
    expectRedacted(deleteDiagnostic, [configurationSecret]);
  });

  it("reports Maven DELETE storage and authorization failures with delete context", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed", allowRedeploy: true });
    const path = "com/acme/diagnostics/delete/1.0/delete-1.0.jar";
    const deleteToken = await addMavenToken(fixture.repositoryId, {
      capabilities: ["delete"],
    });
    const failingService = {
      delete: async () => {
        throw new DeleteServiceError("DATABASE_ERROR");
      },
    } as unknown as DeleteService;
    const app = new Hono<{ Bindings: ApplicationBindings }>();
    app.route(
      "/maven",
      createMavenDeleteRouter({
        service: () => failingService,
      }),
    );
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const response = await mavenRequest(app, fixture, path, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${deleteToken.tokenId}.${deleteToken.secret}`,
      },
    });
    expect(response.status).toBe(503);
    const [diagnostic] = applicationDiagnostics(errorSpy);
    expect(diagnostic).toMatchObject({
      event: "delete.storage.failure",
      errorCode: "DATABASE_ERROR",
      requestId: response.headers.get("X-Request-ID"),
      repositoryId: fixture.repositoryId,
      repositorySlug: fixture.slug,
      canonicalPath: path,
      operationId: null,
    });

    errorSpy.mockClear();
    const unavailableAuthorization = {
      authorize: async () => ({ kind: "unavailable" }),
    } as unknown as AuthorizationService;
    const unavailableApp = new Hono<{ Bindings: ApplicationBindings }>();
    unavailableApp.route(
      "/maven",
      createMavenDeleteRouter({ authorization: () => unavailableAuthorization }),
    );
    const unavailable = await mavenRequest(unavailableApp, fixture, path, {
      method: "DELETE",
      headers: { Authorization: authorization(fixture) },
    });
    expect(unavailable.status).toBe(503);
    const [authorizationDiagnostic] = applicationDiagnostics(errorSpy);
    expect(authorizationDiagnostic).toMatchObject({
      event: "authentication.storage.failure",
      errorCode: "AUTHORIZATION_UNAVAILABLE",
      requestId: unavailable.headers.get("X-Request-ID"),
      repositoryId: null,
      repositorySlug: fixture.slug,
      canonicalPath: path,
    });
  });

  it("reports API delete failures with repository and path context", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed", allowRedeploy: true });
    const path = "com/acme/diagnostics/api-delete/1.0/delete-1.0.jar";
    const failingService = {
      delete: async () => {
        throw new DeleteServiceError("DATABASE_ERROR");
      },
    } as unknown as DeleteService;
    const app = new Hono<{
      Bindings: ApplicationBindings;
      Variables: ApiAuthVariables;
    }>();
    app.use("*", async (context, next) => {
      context.set("apiPrincipal", {
        kind: "admin",
        tokenId: "t_0000000000000000",
        role: "admin",
      });
      context.set("apiAuthentication", {
        mechanism: "authorization",
        identity: { tokenId: "t_0000000000000000", role: "admin" },
        csrfToken: null,
        sessionHash: null,
        expiresAt: null,
      });
      await next();
    });
    app.route(
      "/api/v1",
      createFileDeleteApi({
        resolvePrincipal: (context) => context.get("apiPrincipal"),
        service: () => failingService,
      }),
    );
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = await app.request(
      `http://127.0.0.1:8787/api/v1/repositories/${fixture.repositoryId}/files?path=${encodeURIComponent(path)}`,
      {
        method: "DELETE",
        headers: { "If-Match": `"${"a".repeat(64)}"` },
      },
      env,
    );

    expect(response.status).toBe(503);
    const [diagnostic] = applicationDiagnostics(errorSpy);
    expect(diagnostic).toMatchObject({
      event: "delete.storage.failure",
      errorCode: "DATABASE_ERROR",
      requestId: response.headers.get("X-Request-ID"),
      repositoryId: fixture.repositoryId,
      canonicalPath: path,
    });
  });

  it("reports API authentication storage failures without request secrets", async () => {
    const sqlSecret = "SELECT secret FROM sessions";
    const app = new Hono<{
      Bindings: ApplicationBindings;
      Variables: ApiAuthVariables;
    }>();
    app.route(
      "/api/v1",
      createApiRouter({
        auth: {
          rateStore: () => ({
            async recordFailure() {
              throw new Error(sqlSecret);
            },
          }),
        },
      }),
    );
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = await app.request(
      "http://127.0.0.1:8787/api/v1/tokens",
      {
        headers: {
          Authorization: "Bearer malformed",
          Cookie: "maven_session_dev=COOKIE_SECRET_MUST_NOT_APPEAR",
        },
      },
      env,
    );

    expect(response.status).toBe(503);
    const [diagnostic] = applicationDiagnostics(errorSpy);
    expect(diagnostic).toMatchObject({
      event: "authentication.storage.failure",
      errorCode: "AUTHENTICATION_UNAVAILABLE",
      requestId: response.headers.get("X-Request-ID"),
      repositoryId: null,
      canonicalPath: null,
    });
    expect(JSON.stringify(diagnostic)).not.toContain(sqlSecret);
    expect(JSON.stringify(diagnostic)).not.toContain("COOKIE_SECRET_MUST_NOT_APPEAR");
    expect(JSON.stringify(diagnostic)).not.toContain("Bearer ");
  });

  it("reports token API guard and storage failures without request secrets", async () => {
    const actorTokenId = "t_0000000000000000";
    const sqlSecret = "SELECT secret FROM token_store";
    const cookieSecret = "COOKIE_SECRET_TOKEN_API";
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const guardFailureApp = new Hono<{
      Bindings: ApplicationBindings;
      Variables: TokenManagementVariables;
    }>();
    guardFailureApp.route(
      "/api/v1/tokens",
      createTokensRouter({
        adminGuard: async () => {
          throw new Error(sqlSecret);
        },
      }),
    );
    const guardFailure = await guardFailureApp.request(
      "http://127.0.0.1:8787/api/v1/tokens",
      { headers: { Cookie: `maven_session_dev=${cookieSecret}` } },
      env,
    );
    expect(guardFailure.status).toBe(503);
    expect(await guardFailure.json()).toMatchObject({
      error: { code: "ADMIN_GUARD_UNAVAILABLE" },
    });
    const [guardDiagnostic] = applicationDiagnostics(errorSpy);
    expect(guardDiagnostic).toMatchObject({
      event: "authentication.storage.failure",
      errorCode: "ADMIN_GUARD_UNAVAILABLE",
      requestId: guardFailure.headers.get("X-Request-ID"),
    });
    expectRedacted(guardDiagnostic, [sqlSecret, cookieSecret, "maven_session_dev"]);

    errorSpy.mockClear();
    const failingDb = new Proxy(env.DB, {
      get(target, property, receiver) {
        if (property === "prepare") {
          return () => {
            throw new Error(sqlSecret);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const storageFailureApp = new Hono<{
      Bindings: ApplicationBindings;
      Variables: TokenManagementVariables;
    }>();
    storageFailureApp.route(
      "/api/v1/tokens",
      createTokensRouter({
        adminGuard: async () => ({ tokenId: actorTokenId }),
      }),
    );
    const storageFailure = await storageFailureApp.request(
      "http://127.0.0.1:8787/api/v1/tokens",
      {},
      { ...env, DB: failingDb },
    );
    expect(storageFailure.status).toBe(503);
    expect(await storageFailure.json()).toMatchObject({
      error: { code: "TOKEN_STORAGE_UNAVAILABLE" },
    });
    const [storageDiagnostic] = applicationDiagnostics(errorSpy);
    expect(storageDiagnostic).toMatchObject({
      event: "authentication.storage.failure",
      errorCode: "TOKEN_STORAGE_UNAVAILABLE",
      requestId: storageFailure.headers.get("X-Request-ID"),
    });
    expectRedacted(storageDiagnostic, [sqlSecret]);

    errorSpy.mockClear();
    const unknownFailureApp = new Hono<{
      Bindings: ApplicationBindings;
      Variables: TokenManagementVariables;
    }>();
    unknownFailureApp.route(
      "/api/v1/tokens",
      createTokensRouter({
        adminGuard: async () => ({ tokenId: actorTokenId }),
        now: () => {
          throw new Error(sqlSecret);
        },
      }),
    );
    const unknownFailure = await unknownFailureApp.request(
      "http://127.0.0.1:8787/api/v1/tokens",
      {},
      env,
    );
    expect(unknownFailure.status).toBe(503);
    expect(await unknownFailure.json()).toMatchObject({
      error: { code: "TOKEN_STORAGE_UNAVAILABLE" },
    });
    const [unknownDiagnostic] = applicationDiagnostics(errorSpy);
    expect(unknownDiagnostic).toMatchObject({
      event: "authentication.storage.failure",
      errorCode: "TOKEN_STORAGE_UNAVAILABLE",
      requestId: unknownFailure.headers.get("X-Request-ID"),
    });
    expectRedacted(unknownDiagnostic, [sqlSecret]);
  });

  it("reports repository API database and unknown failures with repository context", async () => {
    const repositoryId = "00000000-0000-4000-8000-000000000001";
    const sqlSecret = "SELECT secret FROM repositories";
    const failingService = {
      list: async () => {
        throw new Error(sqlSecret);
      },
      get: async () => {
        throw new RepositoryServiceError("DATABASE_ERROR");
      },
    } as unknown as RepositoryManagementService;
    const app = new Hono<{ Bindings: ApplicationBindings }>();
    app.route(
      "/api/v1/repositories",
      createRepositoryApi({
        service: failingService,
        resolvePrincipal: () => ({ kind: "admin", tokenId: "t_0000000000000000", role: "admin" }),
      }),
    );
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const databaseFailure = await app.request(
      `http://127.0.0.1:8787/api/v1/repositories/${repositoryId}`,
      {},
      env,
    );
    expect(databaseFailure.status).toBe(503);
    expect(await databaseFailure.json()).toMatchObject({
      error: { code: "DATABASE_ERROR" },
    });
    const [databaseDiagnostic] = applicationDiagnostics(errorSpy);
    expect(databaseDiagnostic).toMatchObject({
      event: "http.unknown.failure",
      errorCode: "DATABASE_ERROR",
      requestId: databaseFailure.headers.get("X-Request-ID"),
      repositoryId,
      canonicalPath: null,
    });

    errorSpy.mockClear();
    const unknownFailure = await app.request("http://127.0.0.1:8787/api/v1/repositories", {}, env);
    expect(unknownFailure.status).toBe(503);
    expect(await unknownFailure.json()).toMatchObject({
      error: { code: "REPOSITORY_UNAVAILABLE" },
    });
    const [unknownDiagnostic] = applicationDiagnostics(errorSpy);
    expect(unknownDiagnostic).toMatchObject({
      event: "http.unknown.failure",
      errorCode: "REPOSITORY_UNAVAILABLE",
      requestId: unknownFailure.headers.get("X-Request-ID"),
      repositoryId: null,
      canonicalPath: null,
    });
    expectRedacted(databaseDiagnostic, [sqlSecret]);
    expectRedacted(unknownDiagnostic, [sqlSecret]);
  });

  it("reports browse API authorization, integrity, and storage failures with context", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const path = "com/acme/browse/1.0/browse-1.0.jar";
    const sqlSecret = "SELECT secret FROM browse";
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const identity = {
      principal: {
        kind: "admin" as const,
        tokenId: fixture.token.tokenId,
        role: "admin" as const,
      },
      repository: {
        id: fixture.repositoryId,
        slug: fixture.slug,
        visibility: "private" as const,
        versionPolicy: "mixed" as const,
        allowRedeploy: false,
        status: "active" as const,
        revision: 1,
      },
    };

    const authorizationFailureApp = new Hono<{ Bindings: ApplicationBindings }>();
    authorizationFailureApp.route(
      "/api/v1",
      createBrowseApi({
        resolveIdentity: async () => {
          throw new Error(sqlSecret);
        },
      }),
    );
    const authorizationFailure = await authorizationFailureApp.request(
      `http://127.0.0.1:8787/api/v1/repositories/${fixture.repositoryId}/entries`,
      {},
      env,
    );
    expect(authorizationFailure.status).toBe(503);
    expect(await authorizationFailure.json()).toMatchObject({
      error: { code: "AUTHORIZATION_UNAVAILABLE" },
    });
    const [authorizationDiagnostic] = applicationDiagnostics(errorSpy);
    expect(authorizationDiagnostic).toMatchObject({
      event: "authentication.storage.failure",
      errorCode: "AUTHORIZATION_UNAVAILABLE",
      requestId: authorizationFailure.headers.get("X-Request-ID"),
      repositoryId: fixture.repositoryId,
    });

    errorSpy.mockClear();
    const integrityFailureApp = new Hono<{ Bindings: ApplicationBindings }>();
    integrityFailureApp.route(
      "/api/v1",
      createBrowseApi({
        resolveIdentity: async () => ({ kind: "integrity_error" }),
      }),
    );
    const integrityFailure = await integrityFailureApp.request(
      `http://127.0.0.1:8787/api/v1/repositories/${fixture.repositoryId}/entries`,
      {},
      env,
    );
    expect(integrityFailure.status).toBe(500);
    expect(await integrityFailure.json()).toMatchObject({
      error: { code: "AUTHORIZATION_INTEGRITY_ERROR" },
    });
    const [integrityDiagnostic] = applicationDiagnostics(errorSpy);
    expect(integrityDiagnostic).toMatchObject({
      event: "http.unknown.failure",
      errorCode: "AUTHORIZATION_INTEGRITY_ERROR",
      requestId: integrityFailure.headers.get("X-Request-ID"),
      repositoryId: fixture.repositoryId,
    });

    errorSpy.mockClear();
    const failingService = {
      getFileInfo: async () => {
        throw new CatalogError("DATABASE_ERROR");
      },
    } as unknown as BrowseService;
    const storageFailureApp = new Hono<{ Bindings: ApplicationBindings }>();
    storageFailureApp.route(
      "/api/v1",
      createBrowseApi({
        resolveIdentity: async () => ({ kind: "authorized", identity }),
        service: () => failingService,
      }),
    );
    const storageFailure = await storageFailureApp.request(
      `http://127.0.0.1:8787/api/v1/repositories/${fixture.repositoryId}/files?path=${encodeURIComponent(path)}`,
      {},
      env,
    );
    expect(storageFailure.status).toBe(503);
    expect(await storageFailure.json()).toMatchObject({
      error: { code: "BROWSE_UNAVAILABLE" },
    });
    const [storageDiagnostic] = applicationDiagnostics(errorSpy);
    expect(storageDiagnostic).toMatchObject({
      event: "http.unknown.failure",
      errorCode: "BROWSE_UNAVAILABLE",
      requestId: storageFailure.headers.get("X-Request-ID"),
      repositoryId: fixture.repositoryId,
      canonicalPath: path,
    });
    expectRedacted(authorizationDiagnostic, [sqlSecret]);
    expectRedacted(integrityDiagnostic, [sqlSecret]);
    expectRedacted(storageDiagnostic, [sqlSecret]);
  });

  it("reports audit API authorization and storage failures", async () => {
    const sqlSecret = "SELECT secret FROM audit";
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const authorizationFailureApp = new Hono<{ Bindings: ApplicationBindings }>();
    authorizationFailureApp.route(
      "/api/v1",
      createAuditApi({
        adminGuard: async () => {
          throw new Error(sqlSecret);
        },
      }),
    );
    const authorizationFailure = await authorizationFailureApp.request(
      "http://127.0.0.1:8787/api/v1/audit",
      {},
      env,
    );
    expect(authorizationFailure.status).toBe(503);
    expect(await authorizationFailure.json()).toMatchObject({
      error: { code: "AUTHORIZATION_UNAVAILABLE" },
    });
    const [authorizationDiagnostic] = applicationDiagnostics(errorSpy);
    expect(authorizationDiagnostic).toMatchObject({
      event: "authentication.storage.failure",
      errorCode: "AUTHORIZATION_UNAVAILABLE",
      requestId: authorizationFailure.headers.get("X-Request-ID"),
    });

    errorSpy.mockClear();
    const failingService = {
      listPage: async () => {
        throw new CatalogError("DATABASE_ERROR");
      },
    } as unknown as AuditService;
    const storageFailureApp = new Hono<{ Bindings: ApplicationBindings }>();
    storageFailureApp.route(
      "/api/v1",
      createAuditApi({
        adminGuard: async () => ({ tokenId: "t_0000000000000000" }),
        service: () => failingService,
      }),
    );
    const storageFailure = await storageFailureApp.request(
      "http://127.0.0.1:8787/api/v1/audit",
      {},
      env,
    );
    expect(storageFailure.status).toBe(503);
    expect(await storageFailure.json()).toMatchObject({
      error: { code: "AUDIT_UNAVAILABLE" },
    });
    const [storageDiagnostic] = applicationDiagnostics(errorSpy);
    expect(storageDiagnostic).toMatchObject({
      event: "http.unknown.failure",
      errorCode: "AUDIT_UNAVAILABLE",
      requestId: storageFailure.headers.get("X-Request-ID"),
    });
    expectRedacted(authorizationDiagnostic, [sqlSecret]);
    expectRedacted(storageDiagnostic, [sqlSecret]);
  });

  it("reports session configuration, authentication storage, and integrity failures", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const sqlSecret = "SELECT secret FROM sessions";
    const cookieSecret = "COOKIE_SECRET_SESSION_API";
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const configurationApp = new Hono<{
      Bindings: ApplicationBindings;
      Variables: ApiAuthVariables;
    }>();
    configurationApp.route("/api/v1", createSessionApiRouter());
    const configurationFailure = await configurationApp.request(
      "http://127.0.0.1:8787/api/v1/session",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tokenId: fixture.token.tokenId, secret: fixture.token.secret }),
      },
      { ...env, APP_ORIGIN: "invalid-origin" },
    );
    expect(configurationFailure.status).toBe(503);
    expect(await configurationFailure.json()).toMatchObject({
      error: { code: "CONFIGURATION_UNAVAILABLE" },
    });
    const [configurationDiagnostic] = applicationDiagnostics(errorSpy);
    expect(configurationDiagnostic).toMatchObject({
      event: "http.configuration.failure",
      errorCode: "CONFIGURATION_UNAVAILABLE",
      requestId: configurationFailure.headers.get("X-Request-ID"),
    });

    errorSpy.mockClear();
    const authenticationApp = new Hono<{
      Bindings: ApplicationBindings;
      Variables: ApiAuthVariables;
    }>();
    authenticationApp.route(
      "/api/v1",
      createSessionApiRouter({
        rateStore: () => ({
          async recordFailure() {
            throw new Error(sqlSecret);
          },
        }),
      }),
    );
    const authenticationFailure = await authenticationApp.request(
      "http://127.0.0.1:8787/api/v1/session",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://127.0.0.1:8787",
          "CF-Connecting-IP": "203.0.113.10",
          Cookie: `maven_session_dev=${cookieSecret}`,
        },
        body: JSON.stringify({
          tokenId: fixture.token.tokenId,
          secret: `${fixture.token.secret.slice(0, -1)}${
            fixture.token.secret.endsWith("A") ? "B" : "A"
          }`,
        }),
      },
      env,
    );
    expect(authenticationFailure.status).toBe(503);
    expect(await authenticationFailure.json()).toMatchObject({
      error: { code: "AUTHENTICATION_UNAVAILABLE" },
    });
    const [authenticationDiagnostic] = applicationDiagnostics(errorSpy);
    expect(authenticationDiagnostic).toMatchObject({
      event: "authentication.storage.failure",
      errorCode: "AUTHENTICATION_UNAVAILABLE",
      requestId: authenticationFailure.headers.get("X-Request-ID"),
    });

    errorSpy.mockClear();
    const unexpectedApp = new Hono<{
      Bindings: ApplicationBindings;
      Variables: ApiAuthVariables;
    }>();
    unexpectedApp.route("/api/v1", createSessionApiRouter());
    vi.spyOn(SessionService.prototype, "login").mockRejectedValueOnce(new Error(sqlSecret));
    const unexpectedFailure = await unexpectedApp.request(
      "http://127.0.0.1:8787/api/v1/session",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://127.0.0.1:8787",
          "CF-Connecting-IP": "203.0.113.12",
        },
        body: JSON.stringify({ tokenId: fixture.token.tokenId, secret: fixture.token.secret }),
      },
      env,
    );
    expect(unexpectedFailure.status).toBe(500);
    expect(await unexpectedFailure.json()).toMatchObject({
      error: { code: "INTERNAL_ERROR" },
    });
    const [unexpectedDiagnostic] = applicationDiagnostics(errorSpy);
    expect(unexpectedDiagnostic).toMatchObject({
      event: "http.unknown.failure",
      errorCode: "INTERNAL_ERROR",
      requestId: unexpectedFailure.headers.get("X-Request-ID"),
    });

    errorSpy.mockClear();
    const integrityApp = new Hono<{
      Bindings: ApplicationBindings;
      Variables: ApiAuthVariables;
    }>();
    integrityApp.route("/api/v1", createSessionApiRouter());
    const login = await integrityApp.request(
      "http://127.0.0.1:8787/api/v1/session",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://127.0.0.1:8787",
          "CF-Connecting-IP": "203.0.113.11",
        },
        body: JSON.stringify({ tokenId: fixture.token.tokenId, secret: fixture.token.secret }),
      },
      env,
    );
    expect(login.status).toBe(200);
    const cookie = login.headers.get("Set-Cookie")?.split(";", 1)[0] ?? "";
    await env.DB.prepare("UPDATE sessions SET csrf_hash = ?").bind("0".repeat(64)).run();
    const integrityFailure = await integrityApp.request(
      "http://127.0.0.1:8787/api/v1/session",
      {
        headers: {
          "CF-Connecting-IP": "203.0.113.11",
          Cookie: cookie,
        },
      },
      env,
    );
    expect(integrityFailure.status).toBe(500);
    expect(await integrityFailure.json()).toMatchObject({
      error: { code: "SESSION_INTEGRITY_ERROR" },
    });
    const [integrityDiagnostic] = applicationDiagnostics(errorSpy);
    expect(integrityDiagnostic).toMatchObject({
      event: "http.unknown.failure",
      errorCode: "SESSION_INTEGRITY_ERROR",
      requestId: integrityFailure.headers.get("X-Request-ID"),
    });

    errorSpy.mockClear();
    const logoutLogin = await integrityApp.request(
      "http://127.0.0.1:8787/api/v1/session",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://127.0.0.1:8787",
          "CF-Connecting-IP": "203.0.113.13",
        },
        body: JSON.stringify({ tokenId: fixture.token.tokenId, secret: fixture.token.secret }),
      },
      env,
    );
    expect(logoutLogin.status).toBe(200);
    const logoutCookie = logoutLogin.headers.get("Set-Cookie")?.split(";", 1)[0] ?? "";
    const logoutPayload = (await logoutLogin.json()) as { readonly csrfToken: string };
    vi.spyOn(SessionService.prototype, "logout").mockRejectedValueOnce(new Error(sqlSecret));
    const logoutFailure = await integrityApp.request(
      "http://127.0.0.1:8787/api/v1/session",
      {
        method: "DELETE",
        headers: {
          "CF-Connecting-IP": "203.0.113.13",
          Origin: "http://127.0.0.1:8787",
          Cookie: logoutCookie,
          "X-CSRF-Token": logoutPayload.csrfToken,
        },
      },
      env,
    );
    expect(logoutFailure.status).toBe(500);
    expect(await logoutFailure.json()).toMatchObject({
      error: { code: "INTERNAL_ERROR" },
    });
    const [logoutDiagnostic] = applicationDiagnostics(errorSpy);
    expect(logoutDiagnostic).toMatchObject({
      event: "http.unknown.failure",
      errorCode: "INTERNAL_ERROR",
      requestId: logoutFailure.headers.get("X-Request-ID"),
    });
    expectRedacted(configurationDiagnostic, [fixture.token.secret, cookieSecret, sqlSecret]);
    expectRedacted(authenticationDiagnostic, [fixture.token.secret, cookieSecret, sqlSecret]);
    expectRedacted(integrityDiagnostic, [fixture.token.secret, cookieSecret, sqlSecret]);
    expectRedacted(unexpectedDiagnostic, [fixture.token.secret, cookieSecret, sqlSecret]);
    expectRedacted(logoutDiagnostic, [fixture.token.secret, cookieSecret, sqlSecret]);
  });

  it("reports bootstrap configuration, storage, and rate-store failures", async () => {
    const bootstrapSecret = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA";
    const wrongSecret = "BQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA";
    const sqlSecret = "SELECT secret FROM bootstrap";
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const app = new Hono<{ Bindings: ApplicationBindings }>();
    app.post("/api/v1/bootstrap", createBootstrapHandler());
    const body = JSON.stringify({ secret: bootstrapSecret });

    const configurationFailure = await app.request(
      "http://127.0.0.1:8787/api/v1/bootstrap",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      },
      { ...env, BOOTSTRAP_SECRET: "" },
    );
    expect(configurationFailure.status).toBe(503);
    expect(await configurationFailure.json()).toMatchObject({
      error: { code: "BOOTSTRAP_UNAVAILABLE" },
    });
    const [configurationDiagnostic] = applicationDiagnostics(errorSpy);
    expect(configurationDiagnostic).toMatchObject({
      event: "http.configuration.failure",
      errorCode: "BOOTSTRAP_UNAVAILABLE",
      requestId: configurationFailure.headers.get("X-Request-ID"),
    });

    errorSpy.mockClear();
    const failingDb = new Proxy(env.DB, {
      get(target, property, receiver) {
        if (property === "prepare") {
          return () => {
            throw new Error(sqlSecret);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const storageFailure = await app.request(
      "http://127.0.0.1:8787/api/v1/bootstrap",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      },
      { ...env, BOOTSTRAP_SECRET: bootstrapSecret, DB: failingDb },
    );
    expect(storageFailure.status).toBe(503);
    expect(await storageFailure.json()).toMatchObject({
      error: { code: "BOOTSTRAP_UNAVAILABLE" },
    });
    const [storageDiagnostic] = applicationDiagnostics(errorSpy);
    expect(storageDiagnostic).toMatchObject({
      event: "http.unknown.failure",
      errorCode: "BOOTSTRAP_UNAVAILABLE",
      requestId: storageFailure.headers.get("X-Request-ID"),
    });

    errorSpy.mockClear();
    const authFailureApp = new Hono<{ Bindings: ApplicationBindings }>();
    authFailureApp.post(
      "/api/v1/bootstrap",
      createBootstrapHandler({
        authFailure: () => {
          throw new Error(sqlSecret);
        },
      }),
    );
    const authenticationFailure = await authFailureApp.request(
      "http://127.0.0.1:8787/api/v1/bootstrap",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ secret: wrongSecret }),
      },
      { ...env, BOOTSTRAP_SECRET: bootstrapSecret },
    );
    expect(authenticationFailure.status).toBe(503);
    expect(await authenticationFailure.json()).toMatchObject({
      error: { code: "BOOTSTRAP_UNAVAILABLE" },
    });
    const [authenticationDiagnostic] = applicationDiagnostics(errorSpy);
    expect(authenticationDiagnostic).toMatchObject({
      event: "authentication.storage.failure",
      errorCode: "BOOTSTRAP_UNAVAILABLE",
      requestId: authenticationFailure.headers.get("X-Request-ID"),
    });

    errorSpy.mockClear();
    const unknownApp = new Hono<{ Bindings: ApplicationBindings }>();
    unknownApp.post("/api/v1/bootstrap", createBootstrapHandler());
    vi.spyOn(BootstrapService.prototype, "initialize").mockRejectedValueOnce(new Error(sqlSecret));
    const unknownFailure = await unknownApp.request(
      "http://127.0.0.1:8787/api/v1/bootstrap",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      },
      { ...env, BOOTSTRAP_SECRET: bootstrapSecret },
    );
    expect(unknownFailure.status).toBe(503);
    expect(await unknownFailure.json()).toMatchObject({
      error: { code: "BOOTSTRAP_UNAVAILABLE" },
    });
    const [unknownDiagnostic] = applicationDiagnostics(errorSpy);
    expect(unknownDiagnostic).toMatchObject({
      event: "http.unknown.failure",
      errorCode: "BOOTSTRAP_UNAVAILABLE",
      requestId: unknownFailure.headers.get("X-Request-ID"),
    });
    expectRedacted(configurationDiagnostic, [bootstrapSecret, wrongSecret, sqlSecret]);
    expectRedacted(storageDiagnostic, [bootstrapSecret, wrongSecret, sqlSecret]);
    expectRedacted(authenticationDiagnostic, [bootstrapSecret, wrongSecret, sqlSecret]);
    expectRedacted(unknownDiagnostic, [bootstrapSecret, wrongSecret, sqlSecret]);
  });

  it("reports a scheduled GC failure and preserves the thrown error", async () => {
    const sqlSecret = "SELECT secret FROM upload_operations";
    const failingDb = new Proxy(env.DB, {
      get(target, property, receiver) {
        if (property === "prepare") {
          return () => {
            throw new Error(sqlSecret);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const failingEnv = new Proxy(env, {
      get(target, property, receiver) {
        return property === "DB" ? failingDb : Reflect.get(target, property, receiver);
      },
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await expect(
      scheduled(
        {
          scheduledTime: Date.now(),
          cron: "* * * * *",
          noRetry() {},
        } as ScheduledController,
        failingEnv,
        {
          waitUntil() {},
          passThroughOnException() {},
          props: {},
        } as unknown as ExecutionContext,
      ),
    ).rejects.toBeInstanceOf(Error);
    const diagnostics = applicationDiagnostics(errorSpy);
    expect(diagnostics).toHaveLength(1);
    const [diagnostic] = diagnostics;
    expect(diagnostic).toMatchObject({
      event: "gc.scheduled.failure",
      errorCode: "DATABASE_ERROR",
      repositoryId: null,
      repositorySlug: null,
      canonicalPath: null,
      operationId: null,
    });
    expect(diagnostic?.requestId).toMatch(/^req_[0-9a-f-]{36}$/u);
    expect(JSON.stringify(diagnostic)).not.toContain(sqlSecret);
  });

  it("reports a GC storage failure before the item is scheduled for retry", async () => {
    const fixture = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
    const input = authorizedUpload(fixture, "com/acme/gc/diagnostics/1.0/diagnostics-1.0.jar");
    const operation = await catalog.reserve(input);
    await catalog.markUploading(operation.id, null);
    await catalog.markObjectReady(operation.id, storedObject(operation.objectKey, "a"));
    const sqlSecret = "DELETE FROM secret_objects";
    const failingBucket = new Proxy(env.R2_ARTIFACTS, {
      get(target, property, receiver) {
        if (property === "delete") {
          return async () => {
            throw new Error(sqlSecret);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const failingEnv = new Proxy(env, {
      get(target, property, receiver) {
        return property === "R2_ARTIFACTS"
          ? failingBucket
          : Reflect.get(target, property, receiver);
      },
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await scheduled(
      {
        scheduledTime: operation.expiresAt + 1,
        cron: "* * * * *",
        noRetry() {},
      } as ScheduledController,
      failingEnv,
      {
        waitUntil() {},
        passThroughOnException() {},
        props: {},
      } as unknown as ExecutionContext,
    );

    const diagnostics = applicationDiagnostics(errorSpy);
    expect(diagnostics).toHaveLength(1);
    const [diagnostic] = diagnostics;
    expect(diagnostic).toMatchObject({
      event: "gc.scheduled.failure",
      errorCode: "R2_DELETE_ERROR",
      repositoryId: null,
      repositorySlug: null,
      canonicalPath: null,
      operationId: null,
    });
    const serialized = JSON.stringify(diagnostic);
    expect(serialized).not.toContain(sqlSecret);
    expect(serialized).not.toContain(operation.objectKey);
  });
});
