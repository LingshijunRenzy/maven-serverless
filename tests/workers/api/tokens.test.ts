import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";

import type { ApplicationBindings } from "../../../src/application/tokens";
import { createTokensRouter, type TokenManagementVariables } from "../../../src/http/api/tokens";
import {
  insertGrant,
  insertRepository,
  insertToken,
  resetAuthSchema,
  TEST_REPOSITORY_ID,
} from "../auth/fixtures";

const origin = "http://127.0.0.1:8787";

interface TokenGrantPayload {
  readonly repositoryId: string;
  readonly prefix: string;
  readonly capability: "read" | "deploy" | "delete";
}

interface TokenMetadataPayload {
  readonly tokenId: string;
  readonly label: string;
  readonly role: "admin" | "service";
  readonly status: "active" | "revoked" | "expired";
  readonly expiresAt: number;
  readonly revokedAt: number | null;
  readonly createdAt: number;
  readonly grants: readonly TokenGrantPayload[];
}

interface IssuePayload {
  readonly token: TokenMetadataPayload;
  readonly secret: string;
}

interface ListPayload {
  readonly items: readonly TokenMetadataPayload[];
}

function createTokensTestApp(actorTokenId: string) {
  const app = new Hono<{ Bindings: ApplicationBindings; Variables: TokenManagementVariables }>();
  app.route(
    "/api/v1/tokens",
    createTokensRouter({
      adminGuard: async () => ({ tokenId: actorTokenId }),
    }),
  );
  return app;
}

async function request(
  app: ReturnType<typeof createTokensTestApp>,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  return Promise.resolve(app.request(`${origin}${path}`, init, env));
}

async function issueRequest(
  app: ReturnType<typeof createTokensTestApp>,
  body: unknown,
): Promise<Response> {
  return request(app, "/api/v1/tokens", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function insertSession(tokenId: string, suffix: string, now = 1_000): Promise<void> {
  await env.DB.prepare(`
      INSERT INTO sessions (
        session_hash, token_id, csrf_hash, created_at, expires_at
      ) VALUES (?, ?, ?, ?, ?)
    `)
    .bind(
      `${suffix.repeat(64).slice(0, 64)}`,
      tokenId,
      `${suffix === "a" ? "b" : "c"}`.repeat(64),
      now,
      now + 60_000,
    )
    .run();
}

describe("admin token management API", () => {
  beforeEach(async () => {
    await resetAuthSchema(env.DB);
    await insertRepository(env.DB);
  });

  it("lists metadata and grants without ever returning a secret or hash", async () => {
    const actor = await insertToken(env.DB, { role: "admin" });
    const service = await insertToken(env.DB);
    await insertGrant(env.DB, service.tokenId, "read");
    await insertGrant(env.DB, service.tokenId, "deploy");
    const app = createTokensTestApp(actor.tokenId);

    const response = await request(app, "/api/v1/tokens");
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const text = await response.text();
    expect(text).not.toContain(service.secret);
    expect(text).not.toContain(service.secretHash);
    const payload = JSON.parse(text) as ListPayload;
    const listed = payload.items.find((item) => item.tokenId === service.tokenId);
    expect(listed).toMatchObject({
      tokenId: service.tokenId,
      role: "service",
      status: "active",
      grants: [
        {
          repositoryId: TEST_REPOSITORY_ID,
          prefix: "com/acme",
          capability: "deploy",
        },
        {
          repositoryId: TEST_REPOSITORY_ID,
          prefix: "com/acme",
          capability: "read",
        },
      ],
    });
    expect(Object.keys(listed ?? {})).not.toContain("secret");
    expect(Object.keys(listed ?? {})).not.toContain("secretHash");
  });

  it("fails closed instead of exposing a corrupt database grant", async () => {
    const actor = await insertToken(env.DB, { role: "admin" });
    const service = await insertToken(env.DB);
    await insertGrant(env.DB, service.tokenId, "read", "com//acme");
    const app = createTokensTestApp(actor.tokenId);

    const response = await request(app, "/api/v1/tokens");
    expect(response.status).toBe(503);
    const text = await response.text();
    expect(text).not.toContain(service.secret);
    expect(text).not.toContain(service.secretHash);
  });

  it("issues one service token atomically and returns its secret only in that response", async () => {
    const actor = await insertToken(env.DB, { role: "admin" });
    const app = createTokensTestApp(actor.tokenId);
    const before = Date.now();

    const response = await issueRequest(app, {
      label: "CI publisher",
      role: "service",
      grants: [
        {
          repositoryId: TEST_REPOSITORY_ID,
          prefix: "com/acme",
          capability: "read",
        },
        {
          repositoryId: TEST_REPOSITORY_ID,
          prefix: "com/acme",
          capability: "deploy",
        },
      ],
    });
    const text = await response.text();

    expect(response.status, text).toBe(201);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const payload = JSON.parse(text) as IssuePayload;
    expect(payload.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(payload.token).toMatchObject({
      label: "CI publisher",
      role: "service",
      status: "active",
      grants: [
        {
          repositoryId: TEST_REPOSITORY_ID,
          prefix: "com/acme",
          capability: "deploy",
        },
        {
          repositoryId: TEST_REPOSITORY_ID,
          prefix: "com/acme",
          capability: "read",
        },
      ],
    });
    expect(payload.token.expiresAt - payload.token.createdAt).toBe(90 * 24 * 60 * 60 * 1_000);
    expect(payload.token.createdAt).toBeGreaterThanOrEqual(before);

    const stored = await env.DB.prepare(`
        SELECT secret_hash, role, expires_at, revoked_at
        FROM tokens
        WHERE id = ?
      `)
      .bind(payload.token.tokenId)
      .first<{
        secret_hash: string;
        role: string;
        expires_at: number;
        revoked_at: number | null;
      }>();
    expect(stored).toMatchObject({
      role: "service",
      expires_at: payload.token.expiresAt,
      revoked_at: null,
    });
    expect(stored?.secret_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored?.secret_hash).not.toContain(payload.secret);

    const grantCount = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM grants WHERE token_id = ?",
    )
      .bind(payload.token.tokenId)
      .first<{ count: number }>();
    expect(grantCount?.count).toBe(2);
    const guardsAfterIssue = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM transaction_guards",
    ).first<{ count: number }>();
    expect(guardsAfterIssue?.count).toBe(0);

    const listed = await request(app, "/api/v1/tokens");
    const listedText = await listed.text();
    expect(listedText).not.toContain(payload.secret);
    expect(listedText).not.toContain(stored?.secret_hash ?? "impossible-hash");

    const revoke = await request(app, `/api/v1/tokens/${payload.token.tokenId}/revoke`, {
      method: "POST",
    });
    expect(revoke.status).toBe(204);
    const afterRevoke = await request(app, "/api/v1/tokens");
    const revoked = ((await afterRevoke.json()) as ListPayload).items.find(
      (item) => item.tokenId === payload.token.tokenId,
    );
    expect(revoked).toMatchObject({
      role: "service",
      status: "revoked",
      grants: payload.token.grants,
    });
  });

  it("issues an admin token with the 365-day default and no grants", async () => {
    const actor = await insertToken(env.DB, { role: "admin" });
    const app = createTokensTestApp(actor.tokenId);

    const response = await issueRequest(app, {
      label: "Replacement admin",
      role: "admin",
    });
    expect(response.status).toBe(201);
    const payload = (await response.json()) as IssuePayload;

    expect(payload.token).toMatchObject({
      label: "Replacement admin",
      role: "admin",
      status: "active",
      grants: [],
    });
    expect(payload.token.expiresAt - payload.token.createdAt).toBe(365 * 24 * 60 * 60 * 1_000);
    expect(payload.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("rolls back issuance for invalid requests and repository grants", async () => {
    const actor = await insertToken(env.DB, { role: "admin" });
    const app = createTokensTestApp(actor.tokenId);
    const tokenCountBefore = await env.DB.prepare("SELECT COUNT(*) AS count FROM tokens").first<{
      count: number;
    }>();
    const validGrant = {
      repositoryId: TEST_REPOSITORY_ID,
      prefix: "com/acme",
      capability: "read",
    };

    const requests = [
      { label: "Owner", role: "owner" },
      { label: "Zero", role: "service", expiresInDays: 0 },
      { label: "Too long", role: "service", expiresInDays: 366 },
      {
        label: "Admin grant",
        role: "admin",
        grants: [validGrant],
      },
      {
        label: "Thirty-three",
        role: "service",
        grants: Array.from({ length: 33 }, (_, index) => ({
          ...validGrant,
          repositoryId: `repository-${index.toString().padStart(4, "0")}`,
        })),
      },
      {
        label: "Missing repository",
        role: "service",
        grants: [{ ...validGrant, repositoryId: "00000000-0000-4000-8000-000000000000" }],
      },
      { label: "Unknown field", role: "service", admin: true },
    ];

    for (const body of requests) {
      const response = await issueRequest(app, body);
      expect(response.status, JSON.stringify(body)).toBe(400);
    }

    const tokenCountAfter = await env.DB.prepare("SELECT COUNT(*) AS count FROM tokens").first<{
      count: number;
    }>();
    const auditCount = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM audit_events WHERE action = 'token.issue'",
    ).first<{ count: number }>();
    const guardsAfterFailures = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM transaction_guards",
    ).first<{ count: number }>();
    expect(tokenCountAfter?.count).toBe(tokenCountBefore?.count);
    expect(auditCount?.count).toBe(0);
    expect(guardsAfterFailures?.count).toBe(0);
  });

  it("requires an uncompressed, bounded, strict JSON body", async () => {
    const actor = await insertToken(env.DB, { role: "admin" });
    const app = createTokensTestApp(actor.tokenId);

    const malformed = await request(app, "/api/v1/tokens", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{",
    });
    const wrongContentType = await request(app, "/api/v1/tokens", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ label: "CI", role: "service" }),
    });
    const encoded = await request(app, "/api/v1/tokens", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Encoding": "gzip",
      },
      body: JSON.stringify({ label: "CI", role: "service" }),
    });
    const oversized = await request(app, "/api/v1/tokens", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        label: "CI",
        role: "service",
        ignoredPadding: "x".repeat(40 * 1_024),
      }),
    });

    expect(malformed.status).toBe(400);
    expect(wrongContentType.status).toBe(400);
    expect(encoded.status).toBe(400);
    expect(oversized.status).toBe(413);
  });

  it("atomically keeps one valid admin and revokes target sessions idempotently", async () => {
    const first = await insertToken(env.DB, { role: "admin" });
    const second = await insertToken(env.DB, { role: "admin" });
    const actor = await insertToken(env.DB, { role: "admin" });
    await insertSession(first.tokenId, "a");
    await insertSession(second.tokenId, "b");
    await insertSession(actor.tokenId, "c");
    const app = createTokensTestApp(actor.tokenId);

    const [firstResponse, secondResponse] = await Promise.all([
      request(app, `/api/v1/tokens/${first.tokenId}/revoke`, { method: "POST" }),
      request(app, `/api/v1/tokens/${second.tokenId}/revoke`, { method: "POST" }),
    ]);
    expect([firstResponse.status, secondResponse.status]).toEqual([204, 204]);

    const remainingSessions = await env.DB.prepare(
      "SELECT token_id FROM sessions ORDER BY token_id",
    ).all<{ token_id: string }>();
    expect(remainingSessions.results).toEqual([{ token_id: actor.tokenId }]);

    const lastAdmin = await request(app, `/api/v1/tokens/${actor.tokenId}/revoke`, {
      method: "POST",
    });
    expect(lastAdmin.status).toBe(409);
    expect((await lastAdmin.json()) as unknown).toMatchObject({
      error: { code: "LAST_ADMIN" },
    });
    const lastAdminSessions = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM sessions WHERE token_id = ?",
    )
      .bind(actor.tokenId)
      .first<{ count: number }>();
    expect(lastAdminSessions?.count).toBe(1);

    const revokedBeforeRepeat = await env.DB.prepare("SELECT revoked_at FROM tokens WHERE id = ?")
      .bind(first.tokenId)
      .first<{ revoked_at: number }>();
    const repeated = await request(app, `/api/v1/tokens/${first.tokenId}/revoke`, {
      method: "POST",
    });
    expect(repeated.status).toBe(204);
    const revokedAfterRepeat = await env.DB.prepare("SELECT revoked_at FROM tokens WHERE id = ?")
      .bind(first.tokenId)
      .first<{ revoked_at: number }>();
    expect(revokedAfterRepeat?.revoked_at).toBe(revokedBeforeRepeat?.revoked_at);
    const revokeAudit = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM audit_events WHERE action = 'token.revoke'",
    ).first<{ count: number }>();
    const guardsAfterRevokes = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM transaction_guards",
    ).first<{ count: number }>();
    expect(revokeAudit?.count).toBe(2);
    expect(guardsAfterRevokes?.count).toBe(0);

    const missing = await request(app, "/api/v1/tokens/t_AAECAwQFBgcICQoL/revoke", {
      method: "POST",
    });
    expect(missing.status).toBe(404);
    expect((await missing.json()) as unknown).toMatchObject({
      error: { code: "TOKEN_NOT_FOUND" },
    });
  });

  it("rejects issuance by a revoked admin and removes all target sessions", async () => {
    const actor = await insertToken(env.DB, { role: "admin" });
    const replacement = await insertToken(env.DB, { role: "admin" });
    await insertSession(actor.tokenId, "a");
    await env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE id = ?")
      .bind(2_000, actor.tokenId)
      .run();
    const app = createTokensTestApp(actor.tokenId);

    const response = await issueRequest(app, {
      label: "Revoked actor",
      role: "service",
    });
    expect(response.status).toBe(403);

    const revokeApp = createTokensTestApp(replacement.tokenId);
    const revoke = await request(revokeApp, `/api/v1/tokens/${actor.tokenId}/revoke`, {
      method: "POST",
    });
    expect(revoke.status).toBe(204);
    const sessions = await env.DB.prepare("SELECT COUNT(*) AS count FROM sessions").first<{
      count: number;
    }>();
    expect(sessions?.count).toBe(0);
  });
});
