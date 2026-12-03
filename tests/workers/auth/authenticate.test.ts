import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

import { AuthorizationRepositoryError } from "../../../src/application/tokens";
import {
  DelegatingAuthorizationRepository,
  TEST_REPOSITORY_SLUG,
  authorizationHeader,
  bearerHeader,
  createAuthTestApp,
  d1Repository,
  insertGrant,
  insertRepository,
  insertToken,
  principalFromResponse,
  resetAuthSchema,
} from "./fixtures";

const origin = "http://127.0.0.1:8787";

function request(
  app: ReturnType<typeof createAuthTestApp>,
  path: string,
  method = "GET",
  headers: HeadersInit = {},
): Promise<Response> {
  return Promise.resolve(
    app.request(`${origin}/maven/${TEST_REPOSITORY_SLUG}/${path}`, {
      method,
      headers,
    }),
  );
}

describe("authorization middleware", () => {
  beforeEach(async () => {
    await resetAuthSchema(env.DB);
  });

  it("allows anonymous public reads and rejects anonymous writes", async () => {
    await insertRepository(env.DB, { visibility: "public" });
    const app = createAuthTestApp(d1Repository(env.DB));

    const read = await request(app, "com/acme/demo.jar");
    expect(read.status).toBe(200);
    expect(await principalFromResponse(read)).toEqual({
      role: null,
      tokenId: null,
      repositorySlug: TEST_REPOSITORY_SLUG,
    });

    const write = await request(app, "com/acme/demo.jar", "PUT");
    expect(write.status).toBe(401);
  });

  it("rejects anonymous access to a private repository", async () => {
    await insertRepository(env.DB);
    const app = createAuthTestApp(d1Repository(env.DB));

    const response = await request(app, "com/acme/demo.jar");
    expect(response.status).toBe(401);
  });

  it("does not turn an authenticated service into anonymous public access", async () => {
    await insertRepository(env.DB, { visibility: "public" });
    const token = await insertToken(env.DB);
    const app = createAuthTestApp(d1Repository(env.DB));

    const response = await request(app, "com/acme/demo.jar", "GET", {
      Authorization: bearerHeader(token),
    });
    expect(response.status).toBe(403);
  });

  it("accepts equivalent Basic and Bearer credentials", async () => {
    await insertRepository(env.DB);
    const token = await insertToken(env.DB);
    await insertGrant(env.DB, token.tokenId, "read");
    const app = createAuthTestApp(d1Repository(env.DB));

    const basicResponse = await request(app, "com/acme/demo.jar", "GET", {
      Authorization: authorizationHeader(token),
    });
    const bearerResponse = await request(app, "com/acme/demo.jar", "GET", {
      Authorization: bearerHeader(token),
    });

    expect(basicResponse.status).toBe(200);
    expect(bearerResponse.status).toBe(200);
    expect(await principalFromResponse(basicResponse)).toEqual(
      await principalFromResponse(bearerResponse),
    );
  });

  it("returns 401 for a well-formed unknown credential before repository lookup", async () => {
    const app = createAuthTestApp(d1Repository(env.DB));
    const unknown = {
      tokenId: "t_AQIDBAUGBwgJCgsM",
      secret: "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA",
    };

    const response = await request(app, "com/acme/demo.jar", "GET", {
      Authorization: bearerHeader({ ...unknown, secretHash: "0".repeat(64) }),
    });
    expect(response.status).toBe(401);
  });

  it("keeps read, deploy, and delete capabilities independent", async () => {
    await insertRepository(env.DB);
    const readOnly = await insertToken(env.DB);
    const deployOnly = await insertToken(env.DB);
    const deleteOnly = await insertToken(env.DB);
    await insertGrant(env.DB, readOnly.tokenId, "read");
    await insertGrant(env.DB, deployOnly.tokenId, "deploy");
    await insertGrant(env.DB, deleteOnly.tokenId, "delete");
    const app = createAuthTestApp(d1Repository(env.DB));

    const read = await request(app, "com/acme/demo.jar", "GET", {
      Authorization: bearerHeader(readOnly),
    });
    const readDeploy = await request(app, "com/acme/demo.jar", "PUT", {
      Authorization: bearerHeader(readOnly),
    });
    const readDelete = await request(app, "com/acme/demo.jar", "DELETE", {
      Authorization: bearerHeader(readOnly),
    });
    expect([read.status, readDeploy.status, readDelete.status]).toEqual([200, 403, 403]);

    const deployRead = await request(app, "com/acme/demo.jar", "GET", {
      Authorization: bearerHeader(deployOnly),
    });
    const deploy = await request(app, "com/acme/demo.jar", "PUT", {
      Authorization: bearerHeader(deployOnly),
    });
    const deployDelete = await request(app, "com/acme/demo.jar", "DELETE", {
      Authorization: bearerHeader(deployOnly),
    });
    expect([deployRead.status, deploy.status, deployDelete.status]).toEqual([403, 200, 403]);

    const deleteRead = await request(app, "com/acme/demo.jar", "GET", {
      Authorization: bearerHeader(deleteOnly),
    });
    const deleteDeploy = await request(app, "com/acme/demo.jar", "PUT", {
      Authorization: bearerHeader(deleteOnly),
    });
    const remove = await request(app, "com/acme/demo.jar", "DELETE", {
      Authorization: bearerHeader(deleteOnly),
    });
    expect([deleteRead.status, deleteDeploy.status, remove.status]).toEqual([403, 403, 200]);
  });

  it("uses complete case-sensitive path segments for service grants", async () => {
    await insertRepository(env.DB);
    const token = await insertToken(env.DB);
    await insertGrant(env.DB, token.tokenId, "read", "com/acme");
    const app = createAuthTestApp(d1Repository(env.DB));

    const covered = await request(app, "com/acme/demo/1.0/demo.jar", "GET", {
      Authorization: bearerHeader(token),
    });
    const siblingName = await request(app, "com/acmecorp/demo.jar", "GET", {
      Authorization: bearerHeader(token),
    });
    const wrongCase = await request(app, "com/Acme/demo.jar", "GET", {
      Authorization: bearerHeader(token),
    });

    expect([covered.status, siblingName.status, wrongCase.status]).toEqual([200, 403, 403]);
  });

  it("lets admin cover every capability on an active repository", async () => {
    await insertRepository(env.DB);
    const admin = await insertToken(env.DB, { role: "admin" });
    const app = createAuthTestApp(d1Repository(env.DB));

    for (const method of ["GET", "PUT", "DELETE"]) {
      const response = await request(app, "com/any/path.jar", method, {
        Authorization: authorizationHeader(admin),
      });
      expect(response.status).toBe(200);
    }
  });

  it("never falls back to public anonymous or cookie identity after invalid Authorization", async () => {
    await insertRepository(env.DB, { visibility: "public" });
    const app = createAuthTestApp(d1Repository(env.DB));

    const invalid = await request(app, "com/acme/demo.jar", "GET", {
      Authorization: "Bearer ambiguous.value.extra",
      Cookie: "maven_session=ignored-in-cp03",
    });

    expect(invalid.status).toBe(401);
    expect(invalid.headers.get("www-authenticate")).toContain('Basic realm="maven-serverless"');
  });

  it("reloads revoked and expired tokens on every request", async () => {
    await insertRepository(env.DB);
    let now = 1_000;
    const token = await insertToken(env.DB, { expiresAt: 2_000 });
    await insertGrant(env.DB, token.tokenId, "read");
    const app = createAuthTestApp(d1Repository(env.DB), () => now);
    const headers = { Authorization: bearerHeader(token) };

    expect((await request(app, "com/acme/demo.jar", "GET", headers)).status).toBe(200);
    now = 2_000;
    expect((await request(app, "com/acme/demo.jar", "GET", headers)).status).toBe(401);

    now = 1_500;
    await env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE id = ?")
      .bind(1_500, token.tokenId)
      .run();
    expect((await request(app, "com/acme/demo.jar", "GET", headers)).status).toBe(401);
  });

  it("returns 404 for disabled and archived repositories even for admin", async () => {
    const admin = await insertToken(env.DB, { role: "admin" });
    const app = createAuthTestApp(d1Repository(env.DB));

    for (const status of ["disabled", "archived"] as const) {
      await resetAuthSchema(env.DB);
      await insertRepository(env.DB, { status });
      await env.DB.prepare(`
          INSERT INTO tokens (
            id, label, secret_hash, role, expires_at, revoked_at, created_at
          ) VALUES (?, 'Admin', ?, 'admin', ?, NULL, 1)
        `)
        .bind(admin.tokenId, admin.secretHash, Date.now() + 60_000)
        .run();
      const response = await request(app, "com/acme/demo.jar", "GET", {
        Authorization: authorizationHeader(admin),
      });
      expect(response.status).toBe(404);
    }
  });

  it("fails closed on a corrupted token role", async () => {
    await insertRepository(env.DB);
    const token = await insertToken(env.DB);
    await insertGrant(env.DB, token.tokenId, "read");
    const base = d1Repository(env.DB);
    const corrupting = new DelegatingAuthorizationRepository({
      findTokenById: async (id) => {
        const record = await base.findTokenById(id);
        return record === null ? null : { ...record, role: "owner" };
      },
      findRepositoryBySlug: (slug) => base.findRepositoryBySlug(slug),
      hasGrant: (tokenId, repositoryId, path, capability) =>
        base.hasGrant(tokenId, repositoryId, path, capability),
    });
    const app = createAuthTestApp(corrupting);

    const response = await request(app, "com/acme/demo.jar", "GET", {
      Authorization: bearerHeader(token),
    });
    expect(response.status).toBe(500);
  });

  it("fails closed with 503 when the authorization database decorator throws", async () => {
    await insertRepository(env.DB, { visibility: "public" });
    const failure = new DelegatingAuthorizationRepository({
      findTokenById: async () => {
        throw new Error("database unavailable");
      },
      findRepositoryBySlug: async () => {
        throw new AuthorizationRepositoryError();
      },
      hasGrant: async () => false,
    });
    const app = createAuthTestApp(failure);
    const token = {
      tokenId: "t_AQIDBAUGBwgJCgsM",
      secret: "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA",
      secretHash: "0".repeat(64),
    };

    const response = await request(app, "com/acme/demo.jar", "GET", {
      Authorization: bearerHeader(token),
    });
    expect(response.status).toBe(503);
  });
});
