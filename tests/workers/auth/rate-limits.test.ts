import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";

import type { ApplicationBindings } from "../../../src/application/tokens";
import { bootstrapHandler } from "../../../src/http/api/bootstrap";
import { createMavenRouter } from "../../../src/http/maven";
import {
  authorization,
  cleanupMaven,
  type MavenFixture,
  mavenRequest,
  seedMaven,
} from "../maven/helpers";

const BOOTSTRAP_SECRET = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA";
const clientIp = "203.0.113.10";
const origin = "http://127.0.0.1:8787";

function bindings(secret: string = BOOTSTRAP_SECRET): ApplicationBindings {
  return {
    ...env,
    BOOTSTRAP_SECRET: secret,
  };
}

function createRateLimitTestApp(): Hono<{ Bindings: ApplicationBindings }> {
  const app = new Hono<{ Bindings: ApplicationBindings }>();
  app.post("/api/v1/bootstrap", bootstrapHandler);
  app.route("/maven", createMavenRouter());
  return app;
}

function bootstrapRequest(
  app: Hono<{ Bindings: ApplicationBindings }>,
  secret: string,
  headers: HeadersInit = {},
): Promise<Response> {
  return Promise.resolve(
    app.request(
      `${origin}/api/v1/bootstrap`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...headers,
        },
        body: JSON.stringify({ secret }),
      },
      bindings(),
    ),
  );
}

async function failureBucketCount(): Promise<number> {
  const row = await env.DB.prepare(`
    SELECT count
    FROM auth_failure_buckets
    WHERE scope = 'auth-failure'
  `).first<{ count: number }>();
  return row?.count ?? 0;
}

async function uploadFixture(
  app: Hono<{ Bindings: ApplicationBindings }>,
  fixture: MavenFixture,
  path: string,
): Promise<Response> {
  return mavenRequest(app, fixture, path, {
    method: "PUT",
    headers: { Authorization: authorization(fixture) },
    body: new TextEncoder().encode(path),
  });
}

describe("shared authentication failure rate limits", () => {
  beforeEach(async () => {
    await cleanupMaven();
  });

  it("counts missing and invalid Maven authentication in one bucket without penalizing valid builds", async () => {
    const fixture = await seedMaven();
    const app = createRateLimitTestApp();
    const path = "com/acme/demo/1.0/demo-1.0.jar";
    const upload = await uploadFixture(app, fixture, path);
    expect(upload.status).toBe(201);
    expect(await failureBucketCount()).toBe(0);

    for (let attempt = 0; attempt < 20; attempt += 1) {
      const response = await mavenRequest(app, fixture, path, {
        headers: {
          "CF-Connecting-IP": clientIp,
          ...(attempt % 2 === 0 ? { Authorization: "Bearer malformed" } : {}),
        },
      });
      expect(response.status, await response.clone().text()).toBe(401);
    }
    expect(await failureBucketCount()).toBe(20);

    const limited = await mavenRequest(app, fixture, path, {
      headers: {
        "CF-Connecting-IP": clientIp,
        "X-Forwarded-For": "198.51.100.20",
      },
    });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("WWW-Authenticate")).toBeNull();
    expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(Number(limited.headers.get("Retry-After"))).toBeLessThanOrEqual(600);

    const legitimate = await mavenRequest(app, fixture, path, {
      headers: { Authorization: authorization(fixture) },
    });
    expect(legitimate.status).toBe(200);
    expect(await failureBucketCount()).toBe(20);
  });

  it("shares the same source bucket between bootstrap and Maven failures", async () => {
    const fixture = await seedMaven();
    const app = createRateLimitTestApp();
    const path = "com/acme/demo/1.0/demo-1.0.jar";
    const wrongSecret = "BQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA";

    for (let attempt = 0; attempt < 10; attempt += 1) {
      const response = await bootstrapRequest(app, wrongSecret, {
        "CF-Connecting-IP": clientIp,
      });
      expect(response.status).toBe(401);
    }
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const response = await mavenRequest(app, fixture, path, {
        headers: { "CF-Connecting-IP": clientIp },
      });
      expect(response.status).toBe(401);
    }
    expect(await failureBucketCount()).toBe(20);

    const limited = await bootstrapRequest(app, wrongSecret, {
      "CF-Connecting-IP": clientIp,
    });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);

    const otherSource = await bootstrapRequest(app, wrongSecret, {
      "CF-Connecting-IP": "203.0.113.11",
    });
    expect(otherSource.status).toBe(401);
  });

  it("does not count valid or already-initialized bootstrap attempts", async () => {
    const app = createRateLimitTestApp();
    const valid = await bootstrapRequest(app, BOOTSTRAP_SECRET, {
      "CF-Connecting-IP": clientIp,
    });
    expect(valid.status).toBe(201);
    expect(await failureBucketCount()).toBe(0);

    for (let attempt = 0; attempt < 25; attempt += 1) {
      const response = await bootstrapRequest(app, "B".repeat(43), {
        "CF-Connecting-IP": clientIp,
      });
      expect(response.status).toBe(409);
    }
    expect(await failureBucketCount()).toBe(0);
  });

  it("uses a local fallback source when CF-Connecting-IP is absent", async () => {
    const fixture = await seedMaven();
    const app = createRateLimitTestApp();
    const path = "com/acme/demo/1.0/demo-1.0.jar";

    const invalid = await mavenRequest(app, fixture, path);
    expect(invalid.status).toBe(401);
    expect(await failureBucketCount()).toBe(1);

    const upload = await uploadFixture(app, fixture, path);
    expect(upload.status).toBe(201);
    expect(await failureBucketCount()).toBe(1);
  });
});

describe("Maven write origin enforcement", () => {
  beforeEach(async () => {
    await cleanupMaven();
  });

  it("allows CLI writes without Origin and reads regardless of Sec-Fetch-Site", async () => {
    const fixture = await seedMaven();
    const app = createRateLimitTestApp();
    const path = "com/acme/origin/origin.jar";

    const upload = await uploadFixture(app, fixture, path);
    expect(upload.status).toBe(201);
    const read = await mavenRequest(app, fixture, path, {
      headers: {
        Authorization: authorization(fixture),
        "Sec-Fetch-Site": "cross-site",
      },
    });
    expect(read.status).toBe(200);
    expect(await failureBucketCount()).toBe(0);
  });

  it("gives invalid Authorization the documented 401 precedence over unsafe Origins", async () => {
    const fixture = await seedMaven();
    const app = createRateLimitTestApp();
    const path = "com/acme/origin/invalid-auth.jar";
    const wrongSecret = `${fixture.token.secret.slice(0, -1)}${
      fixture.token.secret.endsWith("A") ? "B" : "A"
    }`;
    const malformed = await mavenRequest(app, fixture, path, {
      method: "PUT",
      headers: {
        Authorization: "Bearer malformed",
        Cookie: "maven_session_dev=invalid",
        Origin: "https://evil.example",
        "Sec-Fetch-Site": "cross-site",
      },
      body: new TextEncoder().encode("blocked"),
    });
    const wrongCredential = await mavenRequest(app, fixture, path, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${fixture.token.tokenId}.${wrongSecret}`,
        Cookie: "maven_session_dev=invalid",
        Origin: origin,
        "Sec-Fetch-Site": "cross-site",
      },
      body: new TextEncoder().encode("blocked"),
    });

    await env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE id = ?")
      .bind(Date.now(), fixture.token.tokenId)
      .run();
    const revoked = await mavenRequest(app, fixture, path, {
      method: "PUT",
      headers: {
        Authorization: authorization(fixture),
        Cookie: "maven_session_dev=invalid",
        Origin: "https://evil.example",
      },
      body: new TextEncoder().encode("blocked"),
    });

    for (const response of [malformed, wrongCredential, revoked]) {
      expect(response.status, await response.clone().text()).toBe(401);
      expect(response.headers.get("WWW-Authenticate")).toContain('Basic realm="maven-serverless"');
      expect(response.headers.get("Set-Cookie")).toBeNull();
    }
    const files = await env.DB.prepare("SELECT COUNT(*) AS count FROM files").first<{
      count: number;
    }>();
    expect(files?.count).toBe(0);
    expect(await failureBucketCount()).toBe(3);
  });

  it("rejects cross-site and mismatched-origin unsafe writes before mutating", async () => {
    const fixture = await seedMaven();
    const app = createRateLimitTestApp();
    const crossSite = await mavenRequest(app, fixture, "com/acme/origin/cross-site.jar", {
      method: "PUT",
      headers: {
        Authorization: authorization(fixture),
        Origin: origin,
        "Sec-Fetch-Site": "cross-site",
      },
      body: new TextEncoder().encode("blocked"),
    });
    const missingAuthCrossSite = await mavenRequest(
      app,
      fixture,
      "com/acme/origin/missing-auth-cross-site.jar",
      {
        method: "PUT",
        headers: { Origin: origin, "Sec-Fetch-Site": "cross-site" },
        body: new TextEncoder().encode("blocked"),
      },
    );
    const wrongOrigin = await mavenRequest(app, fixture, "com/acme/origin/wrong-origin.jar", {
      method: "PUT",
      headers: {
        Authorization: authorization(fixture),
        Origin: "https://evil.example",
      },
      body: new TextEncoder().encode("blocked"),
    });
    expect([crossSite.status, missingAuthCrossSite.status, wrongOrigin.status]).toEqual([
      403, 403, 403,
    ]);
    expect(await failureBucketCount()).toBe(0);
    const files = await env.DB.prepare("SELECT COUNT(*) AS count FROM files").first<{
      count: number;
    }>();
    expect(files?.count).toBe(0);
  });

  it("accepts exact-Origin Basic and Bearer writes", async () => {
    const fixture = await seedMaven();
    const app = createRateLimitTestApp();
    const encoded = btoa(`${fixture.token.tokenId}:${fixture.token.secret}`);
    const basic = await mavenRequest(app, fixture, "com/acme/origin/basic.jar", {
      method: "PUT",
      headers: {
        Authorization: `Basic ${encoded}`,
        Origin: origin,
        "Sec-Fetch-Site": "same-origin",
      },
      body: new TextEncoder().encode("basic"),
    });
    const bearer = await mavenRequest(app, fixture, "com/acme/origin/bearer.jar", {
      method: "PUT",
      headers: {
        Authorization: authorization(fixture),
        Origin: origin,
        "Sec-Fetch-Site": "same-origin",
      },
      body: new TextEncoder().encode("bearer"),
    });
    expect([basic.status, bearer.status]).toEqual([201, 201]);
    expect(await failureBucketCount()).toBe(0);
  });
});
