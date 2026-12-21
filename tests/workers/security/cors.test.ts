import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ApplicationBindings } from "../../../src/application/tokens";
import { createApplication } from "../../../src/index";
import {
  authorization,
  cleanupMaven,
  readResponseBytes,
  seedMaven,
  uploadBytes,
} from "../maven/helpers";

const ALLOWED_ORIGIN = "https://www.kycraft.cn";
const SECOND_ALLOWED_ORIGIN = "https://kycraft.cn";
const LOCAL_DEV_ORIGIN = "http://localhost:5173";
const DISALLOWED_ORIGIN = "https://evil.example";
const APP_ORIGIN = "http://127.0.0.1:8787";
const CORS_SETTING = `${ALLOWED_ORIGIN},${SECOND_ALLOWED_ORIGIN},${LOCAL_DEV_ORIGIN}`;
const ORIGIN = "https://maven.test";
const FILE_PATH = "com/acme/cors/1.0/cors-1.0.jar";
const FILE_BYTES = new TextEncoder().encode("cors artifact bytes");

function bindings(corsSetting: string | undefined): ApplicationBindings {
  const result: Record<string, unknown> = { ...env };
  if (corsSetting === undefined) {
    delete result.CORS_ALLOWED_ORIGINS;
  } else {
    result.CORS_ALLOWED_ORIGINS = corsSetting;
  }
  return result as unknown as ApplicationBindings;
}

function request(
  bindingsOverride: ApplicationBindings,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  return Promise.resolve(createApplication().request(`${ORIGIN}${path}`, init, bindingsOverride));
}

function expectAllowedCors(response: Response, origin = ALLOWED_ORIGIN): void {
  expect(response.headers.get("Access-Control-Allow-Origin")).toBe(origin);
  expect(response.headers.get("Access-Control-Allow-Credentials")).toBeNull();
  expect(response.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin");
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  const vary = (response.headers.get("Vary") ?? "")
    .split(",")
    .map((token) => token.trim().toLowerCase());
  expect(vary).toContain("origin");
}

function expectNoCorsHeaders(response: Response): void {
  expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
  expect(response.headers.get("Access-Control-Allow-Credentials")).toBeNull();
  expect(response.headers.get("Access-Control-Allow-Methods")).toBeNull();
  expect(response.headers.get("Access-Control-Allow-Headers")).toBeNull();
  expect(response.headers.get("Access-Control-Expose-Headers")).toBeNull();
  expect(response.headers.get("Access-Control-Max-Age")).toBeNull();
}

describe("public read-only CORS policy", { concurrent: false }, () => {
  beforeEach(cleanupMaven);
  afterEach(cleanupMaven);

  it("adds CORS headers to Maven GET/HEAD and public read APIs with the allowed Origin", async () => {
    const app = createApplication();
    const fixture = await seedMaven({ visibility: "public", versionPolicy: "mixed" });
    expect((await uploadBytes(app, fixture, FILE_PATH, FILE_BYTES)).status).toBe(201);
    const configured = bindings(CORS_SETTING);
    const headers = { Origin: ALLOWED_ORIGIN };

    const mavenGet = await request(configured, `/maven/${fixture.slug}/${FILE_PATH}`, { headers });
    expect(mavenGet.status).toBe(200);
    expect(await readResponseBytes(mavenGet)).toEqual(FILE_BYTES);
    expectAllowedCors(mavenGet);
    for (const exposed of [
      "Content-Length",
      "Content-Disposition",
      "ETag",
      "Last-Modified",
      "Content-Type",
      "X-Request-ID",
    ]) {
      expect(mavenGet.headers.get("Access-Control-Expose-Headers")).toContain(exposed);
    }

    const mavenHead = await request(configured, `/maven/${fixture.slug}/${FILE_PATH}`, {
      method: "HEAD",
      headers,
    });
    expect(mavenHead.status).toBe(200);
    expect(mavenHead.body).toBeNull();
    expectAllowedCors(mavenHead);

    const etag = mavenGet.headers.get("ETag") ?? "";
    const mavenCached = await request(configured, `/maven/${fixture.slug}/${FILE_PATH}`, {
      headers: { ...headers, "If-None-Match": etag },
    });
    expect(mavenCached.status).toBe(304);
    expectAllowedCors(mavenCached);

    const repositoryList = await request(configured, "/api/v1/repositories", { headers });
    expect(repositoryList.status).toBe(200);
    expectAllowedCors(repositoryList);

    const repository = await request(configured, `/api/v1/repositories/${fixture.repositoryId}`, {
      headers,
    });
    expect(repository.status).toBe(200);
    expectAllowedCors(repository);

    const entries = await request(
      configured,
      `/api/v1/repositories/${fixture.repositoryId}/entries?prefix=${encodeURIComponent("com/acme/cors")}`,
      { headers },
    );
    expect(entries.status).toBe(200);
    expectAllowedCors(entries);

    const files = await request(
      configured,
      `/api/v1/repositories/${fixture.repositoryId}/files?path=${encodeURIComponent(FILE_PATH)}`,
      { headers },
    );
    expect(files.status).toBe(200);
    expectAllowedCors(files);

    const health = await request(configured, "/healthz", { headers });
    expect(health.status).toBe(200);
    expectAllowedCors(health);
  });

  it("omits CORS headers for disallowed origins, missing origins, and empty configuration", async () => {
    const app = createApplication();
    const fixture = await seedMaven({ visibility: "public", versionPolicy: "mixed" });
    expect((await uploadBytes(app, fixture, FILE_PATH, FILE_BYTES)).status).toBe(201);
    const mavenPath = `/maven/${fixture.slug}/${FILE_PATH}`;
    const entriesPath = `/api/v1/repositories/${fixture.repositoryId}/entries`;

    for (const origin of [undefined, DISALLOWED_ORIGIN]) {
      const headers = origin === undefined ? {} : { Origin: origin };
      const maven = await request(bindings(CORS_SETTING), mavenPath, { headers });
      expect(maven.status).toBe(200);
      expectNoCorsHeaders(maven);

      const entries = await request(bindings(CORS_SETTING), entriesPath, { headers });
      expect(entries.status).toBe(200);
      expectNoCorsHeaders(entries);
    }

    for (const emptySetting of ["", undefined, "   "]) {
      const maven = await request(bindings(emptySetting), mavenPath, {
        headers: { Origin: ALLOWED_ORIGIN },
      });
      expect(maven.status).toBe(200);
      expectNoCorsHeaders(maven);

      const entries = await request(bindings(emptySetting), entriesPath, {
        headers: { Origin: ALLOWED_ORIGIN },
      });
      expect(entries.status).toBe(200);
      expectNoCorsHeaders(entries);
    }
  });

  it("answers read-only preflights without authentication and rejects disallowed preflights", async () => {
    const app = createApplication();
    const fixture = await seedMaven({ visibility: "public", versionPolicy: "mixed" });
    expect((await uploadBytes(app, fixture, FILE_PATH, FILE_BYTES)).status).toBe(201);
    const configured = bindings(CORS_SETTING);
    const mavenPath = `/maven/${fixture.slug}/${FILE_PATH}`;
    const entriesPath = `/api/v1/repositories/${fixture.repositoryId}/entries`;
    const filesPath = `/api/v1/repositories/${fixture.repositoryId}/files`;

    for (const path of [
      mavenPath,
      "/api/v1/repositories",
      `/api/v1/repositories/${fixture.repositoryId}`,
      entriesPath,
      filesPath,
      "/healthz",
    ]) {
      const preflight = await request(configured, path, {
        method: "OPTIONS",
        headers: {
          Origin: ALLOWED_ORIGIN,
          "Access-Control-Request-Method": "GET",
          "Access-Control-Request-Headers": "authorization, if-none-match, content-type",
        },
      });
      expect(preflight.status, path).toBe(204);
      expect(preflight.body).toBeNull();
      expectAllowedCors(preflight);
      expect(preflight.headers.get("Access-Control-Allow-Methods")).toBe("GET, HEAD, OPTIONS");
      expect(preflight.headers.get("Access-Control-Allow-Headers")).toContain("Authorization");
      expect(preflight.headers.get("Access-Control-Allow-Headers")).toContain("If-None-Match");
      expect(preflight.headers.get("Access-Control-Allow-Headers")).toContain("Content-Type");
      expect(preflight.headers.get("Access-Control-Max-Age")).toBe("600");
      expect(preflight.headers.get("Vary")).toContain("Access-Control-Request-Method");
      expect(preflight.headers.get("Vary")).toContain("Access-Control-Request-Headers");
    }

    const headPreflight = await request(configured, mavenPath, {
      method: "OPTIONS",
      headers: { Origin: ALLOWED_ORIGIN, "Access-Control-Request-Method": "HEAD" },
    });
    expect(headPreflight.status).toBe(204);
    expectAllowedCors(headPreflight);

    const disallowedOrigin = await request(configured, mavenPath, {
      method: "OPTIONS",
      headers: { Origin: DISALLOWED_ORIGIN, "Access-Control-Request-Method": "GET" },
    });
    expect(disallowedOrigin.status).toBe(403);
    expectNoCorsHeaders(disallowedOrigin);
    expect(disallowedOrigin.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin");

    for (const [path, method] of [
      [mavenPath, "PUT"],
      ["/api/v1/repositories", "POST"],
      [`/api/v1/repositories/${fixture.repositoryId}`, "PATCH"],
    ] as const) {
      const rejected = await request(configured, path, {
        method: "OPTIONS",
        headers: { Origin: ALLOWED_ORIGIN, "Access-Control-Request-Method": method },
      });
      expect(rejected.status, `${method} ${path}`).toBe(403);
      expectNoCorsHeaders(rejected);
    }

    const missingRequestedMethod = await request(configured, mavenPath, {
      method: "OPTIONS",
      headers: { Origin: ALLOWED_ORIGIN },
    });
    expect(missingRequestedMethod.status).toBe(403);
    expectNoCorsHeaders(missingRequestedMethod);

    const managementPreflight = await request(configured, "/api/v1/tokens", {
      method: "OPTIONS",
      headers: { Origin: ALLOWED_ORIGIN, "Access-Control-Request-Method": "GET" },
    });
    expectNoCorsHeaders(managementPreflight);
  });

  it("never adds CORS headers to writes or management endpoints", async () => {
    const fixture = await seedMaven({
      visibility: "public",
      versionPolicy: "mixed",
      tokenRole: "admin",
    });
    const configured = bindings(`${CORS_SETTING},${APP_ORIGIN}`);
    const originHeader = { Origin: APP_ORIGIN };

    const upload = await request(
      configured,
      `/maven/${fixture.slug}/com/acme/cors-write/1.0/w.jar`,
      {
        method: "PUT",
        headers: { ...originHeader, Authorization: authorization(fixture) },
        body: new TextEncoder().encode("cors write probe"),
      },
    );
    expect(upload.status).toBe(201);
    expectNoCorsHeaders(upload);

    const createRepository = await request(configured, "/api/v1/repositories", {
      method: "POST",
      headers: {
        ...originHeader,
        Authorization: authorization(fixture),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        slug: `cors-write-${crypto.randomUUID().slice(0, 12)}`,
        displayName: "CORS write probe",
        visibility: "private",
        versionPolicy: "release",
        allowRedeploy: false,
      }),
    });
    expect(createRepository.status).toBe(201);
    expectNoCorsHeaders(createRepository);

    const login = await request(configured, "/api/v1/session", {
      method: "POST",
      headers: {
        ...originHeader,
        "Content-Type": "application/json",
        "CF-Connecting-IP": "127.0.0.1",
      },
      body: JSON.stringify({
        tokenId: fixture.token.tokenId,
        secret: fixture.token.secret,
      }),
    });
    expect(login.status).toBe(200);
    expectNoCorsHeaders(login);

    for (const path of ["/api/v1/tokens", "/api/v1/audit", "/api/v1/session"]) {
      const managementRead = await request(configured, path, {
        headers: {
          Origin: APP_ORIGIN,
          Authorization: authorization(fixture),
        },
      });
      expect(managementRead.status, path).toBe(200);
      expectNoCorsHeaders(managementRead);
    }
  });
});
