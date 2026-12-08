import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";

import {
  type AuthFailureStore,
  deriveCsrfToken,
  hashCsrfToken,
  hashSessionValue,
} from "../../../src/application/session";
import { type ApplicationBindings, createTokenMaterial } from "../../../src/application/tokens";
import { createSessionApiRouter } from "../../../src/http/api/session";
import { createApiAuthMiddleware, getApiPrincipal } from "../../../src/http/middleware/api-auth";

const NOW = 1_800_000_000_000;
const origin = "http://127.0.0.1:8787";
const clientIp = "203.0.113.10";

interface TokenFixture {
  readonly tokenId: string;
  readonly secret: string;
  readonly expiresAt: number;
}

interface LoginPayload {
  readonly identity: {
    readonly tokenId: string;
    readonly role: "admin" | "service";
  };
  readonly csrfToken: string;
  readonly expiresAt: number;
}

interface SessionRow {
  readonly session_hash: string;
  readonly token_id: string;
  readonly csrf_hash: string;
  readonly created_at: number;
  readonly expires_at: number;
}

async function resetSessionSchema(): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM audit_events"),
    env.DB.prepare("DELETE FROM upload_budget_claims"),
    env.DB.prepare("DELETE FROM upload_budget_buckets"),
    env.DB.prepare("DELETE FROM rate_limit_buckets"),
    env.DB.prepare("DELETE FROM auth_failure_buckets"),
    env.DB.prepare("DELETE FROM upload_operations"),
    env.DB.prepare("DELETE FROM files"),
    env.DB.prepare("DELETE FROM directories"),
    env.DB.prepare("DELETE FROM grants"),
    env.DB.prepare("DELETE FROM sessions"),
    env.DB.prepare("DELETE FROM tokens"),
    env.DB.prepare("DELETE FROM repositories"),
    env.DB.prepare("DELETE FROM install_state"),
    env.DB.prepare("DELETE FROM transaction_guards"),
  ]);
}

async function insertToken(
  options: {
    readonly role?: "admin" | "service";
    readonly expiresAt?: number;
    readonly tokenId?: string;
  } = {},
): Promise<TokenFixture> {
  const material = await createTokenMaterial(
    options.tokenId === undefined ? {} : { tokenId: options.tokenId },
  );
  const expiresAt = options.expiresAt ?? NOW + 3_600_000;
  await env.DB.prepare(`
    INSERT INTO tokens (
      id, label, secret_hash, role, expires_at, revoked_at, created_at
    ) VALUES (?, 'Session fixture', ?, ?, ?, NULL, ?)
  `)
    .bind(material.tokenId, material.secretHash, options.role ?? "service", expiresAt, NOW - 1_000)
    .run();
  return {
    tokenId: material.tokenId,
    secret: material.secret,
    expiresAt,
  };
}

interface SessionTestOptions {
  readonly now?: () => number;
  readonly rateStore?: (db: D1Database) => AuthFailureStore;
}

function createSessionTestApp(options: SessionTestOptions = {}): Hono<{
  Bindings: ApplicationBindings;
}> {
  const app = new Hono<{ Bindings: ApplicationBindings }>();
  const apiAuth = createApiAuthMiddleware(options);
  app.route("/api/v1", createSessionApiRouter(options));
  app.get("/api/v1/protected", apiAuth, (context) => {
    const principal = getApiPrincipal(context);
    return context.json({ tokenId: principal.tokenId, role: principal.role });
  });
  app.put("/api/v1/protected", apiAuth, (context) => {
    const principal = getApiPrincipal(context);
    return context.json({ tokenId: principal.tokenId, role: principal.role });
  });
  return app;
}

function request(
  app: ReturnType<typeof createSessionTestApp>,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  return Promise.resolve(app.request(`${origin}${path}`, init, env));
}

function login(
  app: ReturnType<typeof createSessionTestApp>,
  token: Pick<TokenFixture, "tokenId" | "secret">,
  headers: HeadersInit = {},
): Promise<Response> {
  return request(app, "/api/v1/session", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: origin,
      "CF-Connecting-IP": clientIp,
      ...headers,
    },
    body: JSON.stringify({ tokenId: token.tokenId, secret: token.secret }),
  });
}

function sessionCookie(response: Response): string {
  const setCookie = response.headers.get("Set-Cookie");
  if (setCookie === null) {
    throw new Error("response did not set a session cookie");
  }
  const value = setCookie.slice(0, setCookie.indexOf(";"));
  expect(value).toMatch(/^maven_session_dev=[A-Za-z0-9_-]{43}$/);
  return value;
}

function expectExpiredSessionCookie(
  response: Response,
  environment: "local" | "production" = "local",
): void {
  const name = environment === "local" ? "maven_session_dev" : "__Host-maven_session";
  const secure = environment === "production" ? "; Secure" : "";
  expect(response.headers.get("Set-Cookie")).toBe(
    `${name}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`,
  );
}

function wrongSecret(secret: string): string {
  return `${secret.slice(0, -1)}${secret.endsWith("A") ? "B" : "A"}`;
}

async function loginSuccess(
  app: ReturnType<typeof createSessionTestApp>,
  token: TokenFixture,
): Promise<{ readonly cookie: string; readonly payload: LoginPayload }> {
  const response = await login(app, token);
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return {
    cookie: sessionCookie(response),
    payload: JSON.parse(text) as LoginPayload,
  };
}

async function errorIdentity(response: Response): Promise<{
  readonly code: string;
  readonly message: string;
}> {
  const payload = (await response.json()) as {
    error: { code: string; message: string };
  };
  return { code: payload.error.code, message: payload.error.message };
}

describe("session and CSRF API", () => {
  beforeEach(async () => {
    await resetSessionSchema();
  });

  it("creates a hash-only session bounded by token expiry and reloads the same CSRF token", async () => {
    const token = await insertToken({ expiresAt: NOW + 1_800_000 });
    const app = createSessionTestApp({ now: () => NOW });

    const response = await login(app, token);
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Set-Cookie")).toContain("maven_session_dev=");
    expect(response.headers.get("Set-Cookie")).toContain("HttpOnly");
    expect(response.headers.get("Set-Cookie")).toContain("SameSite=Lax");
    expect(response.headers.get("Set-Cookie")).not.toContain("Secure");
    const payload = JSON.parse(text) as LoginPayload;
    expect(payload.identity).toEqual({ tokenId: token.tokenId, role: "service" });
    expect(payload.csrfToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(payload.expiresAt).toBe(NOW + 1_800_000);

    const cookie = sessionCookie(response);
    const sessionValue = cookie.slice(cookie.indexOf("=") + 1);
    expect(await deriveCsrfToken(sessionValue)).toBe(payload.csrfToken);
    const row = await env.DB.prepare(`
      SELECT session_hash, token_id, csrf_hash, created_at, expires_at
      FROM sessions
      WHERE token_id = ?
    `)
      .bind(token.tokenId)
      .first<SessionRow>();
    expect(row).toEqual({
      session_hash: await hashSessionValue(sessionValue),
      token_id: token.tokenId,
      csrf_hash: await hashCsrfToken(payload.csrfToken),
      created_at: NOW,
      expires_at: NOW + 1_800_000,
    });
    const plaintextHits = await env.DB.prepare(`
      SELECT COUNT(*) AS count
      FROM sessions
      WHERE session_hash = ? OR csrf_hash = ?
    `)
      .bind(sessionValue, payload.csrfToken)
      .first<{ count: number }>();
    expect(plaintextHits?.count).toBe(0);

    const current = await request(app, "/api/v1/session", {
      headers: { Cookie: cookie },
    });
    expect(current.status).toBe(200);
    expect(await current.json()).toEqual(payload);
  });

  it("accepts a custom token ID for login, sessions, and header authentication", async () => {
    const token = await insertToken({ tokenId: "t_ci" });
    const app = createSessionTestApp({ now: () => NOW });

    const loginResponse = await login(app, token);
    expect(loginResponse.status).toBe(200);
    const cookie = sessionCookie(loginResponse);

    const sessionResponse = await request(app, "/api/v1/protected", {
      headers: { Cookie: cookie },
    });
    expect(sessionResponse.status).toBe(200);
    expect(await sessionResponse.json()).toEqual({ tokenId: token.tokenId, role: "service" });

    const headerResponse = await request(app, "/api/v1/protected", {
      headers: { Authorization: `Bearer ${token.tokenId}.${token.secret}` },
    });
    expect(headerResponse.status).toBe(200);
    expect(await headerResponse.json()).toEqual({ tokenId: token.tokenId, role: "service" });
  });

  it("returns generic credential failures and never exceeds token expiry", async () => {
    const token = await insertToken({ expiresAt: NOW + 10_000 });
    const expired = await insertToken({ expiresAt: NOW });
    const revoked = await insertToken();
    await env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE id = ?")
      .bind(NOW - 1, revoked.tokenId)
      .run();
    const app = createSessionTestApp({ now: () => NOW });

    const success = await loginSuccess(app, token);
    expect(success.payload.expiresAt).toBe(NOW + 10_000);

    const wrongCredential = await login(
      app,
      { tokenId: token.tokenId, secret: wrongSecret(token.secret) },
      { "CF-Connecting-IP": "203.0.113.11" },
    );
    const unknown = await login(
      app,
      {
        tokenId: "t_AQIDBAUGBwgJCgsM",
        secret: "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA",
      },
      { "CF-Connecting-IP": "203.0.113.12" },
    );
    const expiredResponse = await login(app, expired, {
      "CF-Connecting-IP": "203.0.113.13",
    });
    const revokedResponse = await login(app, revoked, {
      "CF-Connecting-IP": "203.0.113.14",
    });

    expect([
      wrongCredential.status,
      unknown.status,
      expiredResponse.status,
      revokedResponse.status,
    ]).toEqual([401, 401, 401, 401]);
    const failures = await Promise.all(
      [wrongCredential, unknown, expiredResponse, revokedResponse].map(errorIdentity),
    );
    expect(new Set(failures.map((failure) => JSON.stringify(failure))).size).toBe(1);
  });

  it("accepts a permanent token for login and session verification after a long elapsed time", async () => {
    const token = await insertToken({ expiresAt: Number.MAX_SAFE_INTEGER });
    const now = NOW + 100 * 365 * 24 * 60 * 60 * 1_000;
    const app = createSessionTestApp({ now: () => now });
    const { cookie, payload } = await loginSuccess(app, token);

    expect(payload.expiresAt).toBeGreaterThan(now);
    expect(payload.expiresAt).toBeLessThanOrEqual(now + 8 * 60 * 60 * 1_000);
    const current = await request(app, "/api/v1/session", {
      headers: { Cookie: cookie },
    });
    expect(current.status, await current.clone().text()).toBe(200);
    expect(await current.json()).toMatchObject({
      identity: { tokenId: token.tokenId, role: "service" },
      expiresAt: payload.expiresAt,
    });
  });

  it("invalidates sessions when their token is revoked or either expiry passes", async () => {
    let now = NOW;
    const token = await insertToken({ expiresAt: NOW + 20_000 });
    const app = createSessionTestApp({ now: () => now });
    const { cookie } = await loginSuccess(app, token);

    await env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE id = ?")
      .bind(NOW + 1, token.tokenId)
      .run();
    const revoked = await request(app, "/api/v1/session", {
      headers: { Cookie: cookie, "CF-Connecting-IP": clientIp },
    });
    expect(revoked.status, await revoked.clone().text()).toBe(401);
    expectExpiredSessionCookie(revoked);

    await env.DB.prepare("UPDATE tokens SET revoked_at = NULL WHERE id = ?")
      .bind(token.tokenId)
      .run();
    const second = await loginSuccess(app, token);
    await env.DB.prepare("UPDATE sessions SET expires_at = ? WHERE token_id = ?")
      .bind(NOW, token.tokenId)
      .run();
    const expired = await request(app, "/api/v1/session", {
      headers: { Cookie: second.cookie, "CF-Connecting-IP": clientIp },
    });
    expect(expired.status, await expired.clone().text()).toBe(401);
    expectExpiredSessionCookie(expired);

    const third = await loginSuccess(app, token);
    now = NOW + 20_000;
    const tokenExpired = await request(app, "/api/v1/session", {
      headers: { Cookie: third.cookie, "CF-Connecting-IP": clientIp },
    });
    expect(tokenExpired.status, await tokenExpired.clone().text()).toBe(401);
    expectExpiredSessionCookie(tokenExpired);

    const authorizationPrecedence = await request(app, "/api/v1/session", {
      headers: {
        Authorization: "Bearer malformed",
        Cookie: third.cookie,
        "CF-Connecting-IP": clientIp,
      },
    });
    expect(authorizationPrecedence.status).toBe(401);
    expect(authorizationPrecedence.headers.get("Set-Cookie")).toBeNull();
  });

  it("clears malformed cookies with production attributes", async () => {
    const app = createSessionTestApp({ now: () => NOW });
    const response = await app.request(
      "https://maven.test/api/v1/session",
      {
        headers: {
          Cookie: "__Host-maven_session=malformed",
          "CF-Connecting-IP": clientIp,
        },
      },
      {
        ...env,
        ENVIRONMENT: "production",
        APP_ORIGIN: "https://maven.test",
        HSTS_MAX_AGE_SECONDS: "31536000",
      },
    );

    expect(response.status, await response.clone().text()).toBe(401);
    expectExpiredSessionCookie(response, "production");
  });

  it("rejects missing and cross-site Origins when creating a session", async () => {
    const token = await insertToken();
    const app = createSessionTestApp({ now: () => NOW });
    const body = JSON.stringify({ tokenId: token.tokenId, secret: token.secret });

    const missing = await request(app, "/api/v1/session", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": clientIp,
      },
      body,
    });
    const wrong = await request(app, "/api/v1/session", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil.example",
        "CF-Connecting-IP": clientIp,
      },
      body,
    });
    const crossSite = await request(app, "/api/v1/session", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
        "Sec-Fetch-Site": "cross-site",
        "CF-Connecting-IP": clientIp,
      },
      body,
    });
    expect([missing.status, wrong.status, crossSite.status]).toEqual([403, 403, 403]);
    const sessions = await env.DB.prepare("SELECT COUNT(*) AS count FROM sessions").first<{
      count: number;
    }>();
    expect(sessions?.count).toBe(0);
  });

  it("fails closed when stored CSRF binding is corrupted", async () => {
    const token = await insertToken();
    const app = createSessionTestApp({ now: () => NOW });
    const { cookie } = await loginSuccess(app, token);
    await env.DB.prepare("UPDATE sessions SET csrf_hash = ?").bind("0".repeat(64)).run();

    const response = await request(app, "/api/v1/session", {
      headers: { Cookie: cookie, "CF-Connecting-IP": clientIp },
    });
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      error: { code: "SESSION_INTEGRITY_ERROR" },
    });
  });

  it("deletes only the current session on CSRF-protected logout", async () => {
    const token = await insertToken();
    const app = createSessionTestApp({ now: () => NOW });
    const first = await loginSuccess(app, token);
    const second = await loginSuccess(app, token);

    const logout = await request(app, "/api/v1/session", {
      method: "DELETE",
      headers: {
        Cookie: first.cookie,
        Origin: origin,
        "CF-Connecting-IP": clientIp,
        "X-CSRF-Token": first.payload.csrfToken,
      },
    });
    expect(logout.status).toBe(204);
    expect(logout.headers.get("Set-Cookie")).toContain("Max-Age=0");

    const remaining = await env.DB.prepare("SELECT COUNT(*) AS count FROM sessions").first<{
      count: number;
    }>();
    expect(remaining?.count).toBe(1);
    const secondStillWorks = await request(app, "/api/v1/session", {
      headers: { Cookie: second.cookie },
    });
    expect(secondStillWorks.status).toBe(200);
  });

  it("requires Origin, Sec-Fetch-Site, and CSRF for unsafe cookie requests", async () => {
    const token = await insertToken();
    const app = createSessionTestApp({ now: () => NOW });
    const { cookie, payload } = await loginSuccess(app, token);
    const unsafe = (headers: HeadersInit): Promise<Response> =>
      request(app, "/api/v1/session", {
        method: "DELETE",
        headers: { Cookie: cookie, "CF-Connecting-IP": clientIp, ...headers },
      });

    expect((await unsafe({ "X-CSRF-Token": payload.csrfToken })).status).toBe(403);
    expect(
      (
        await unsafe({
          Origin: "https://evil.example",
          "X-CSRF-Token": payload.csrfToken,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await unsafe({
          Origin: origin,
          "Sec-Fetch-Site": "cross-site",
          "X-CSRF-Token": payload.csrfToken,
        })
      ).status,
    ).toBe(403);
    expect((await unsafe({ Origin: origin })).status).toBe(403);
    expect(
      (
        await unsafe({
          Origin: origin,
          "X-CSRF-Token": "A".repeat(43),
        })
      ).status,
    ).toBe(403);

    const sessions = await env.DB.prepare("SELECT COUNT(*) AS count FROM sessions").first<{
      count: number;
    }>();
    expect(sessions?.count).toBe(1);
  });

  it("gives Authorization precedence over a valid cookie and enforces its write origin", async () => {
    const token = await insertToken({ role: "admin" });
    const app = createSessionTestApp({ now: () => NOW });
    const { cookie } = await loginSuccess(app, token);
    const authorization = `Bearer ${token.tokenId}.${token.secret}`;

    const invalidAuthorization = await request(app, "/api/v1/protected", {
      headers: {
        Authorization: "Bearer malformed",
        Cookie: cookie,
        "CF-Connecting-IP": clientIp,
      },
    });
    expect(invalidAuthorization.status).toBe(401);
    expect(invalidAuthorization.headers.get("Set-Cookie")).toBeNull();

    const validAuthorizationInvalidCookie = await request(app, "/api/v1/protected", {
      headers: {
        Authorization: authorization,
        Cookie: "maven_session_dev=invalid",
      },
    });
    expect(validAuthorizationInvalidCookie.status).toBe(200);
    expect(validAuthorizationInvalidCookie.headers.get("Set-Cookie")).toBeNull();
    expect(await validAuthorizationInvalidCookie.json()).toEqual({
      tokenId: token.tokenId,
      role: "admin",
    });

    const cliWrite = await request(app, "/api/v1/protected", {
      method: "PUT",
      headers: { Authorization: authorization },
    });
    expect(cliWrite.status).toBe(200);
    const crossSite = await request(app, "/api/v1/protected", {
      method: "PUT",
      headers: {
        Authorization: authorization,
        Origin: origin,
        "Sec-Fetch-Site": "cross-site",
      },
    });
    expect(crossSite.status).toBe(403);
    const wrongOrigin = await request(app, "/api/v1/protected", {
      method: "PUT",
      headers: {
        Authorization: authorization,
        Origin: "https://evil.example",
      },
    });
    expect(wrongOrigin.status).toBe(403);
  });

  it("limits 20 failed credentials per source window and ignores successful builds", async () => {
    const token = await insertToken({ role: "admin" });
    const invalidSecret = wrongSecret(token.secret);
    const app = createSessionTestApp({ now: () => NOW });

    for (let attempt = 0; attempt < 20; attempt += 1) {
      const response = await login(app, { tokenId: token.tokenId, secret: invalidSecret });
      expect(response.status, await response.clone().text()).toBe(401);
    }
    const bucket = await env.DB.prepare(`
      SELECT count, expires_at
      FROM auth_failure_buckets
      WHERE scope = 'auth-failure'
    `).first<{ count: number; expires_at: number }>();
    expect(bucket).toEqual({ count: 20, expires_at: NOW + 600_000 });

    const limited = await login(
      app,
      { tokenId: token.tokenId, secret: invalidSecret },
      {
        "X-Forwarded-For": "198.51.100.99",
      },
    );
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(Number(limited.headers.get("Retry-After"))).toBeLessThanOrEqual(600);

    const otherSource = await login(
      app,
      { tokenId: token.tokenId, secret: invalidSecret },
      {
        "CF-Connecting-IP": "203.0.113.11",
      },
    );
    expect(otherSource.status).toBe(401);

    const authorization = `Bearer ${token.tokenId}.${token.secret}`;
    for (let attempt = 0; attempt < 25; attempt += 1) {
      const legitimate = await request(app, "/api/v1/protected", {
        headers: { Authorization: authorization, "CF-Connecting-IP": clientIp },
      });
      expect(legitimate.status).toBe(200);
    }
    const afterBuilds = await env.DB.prepare(`
      SELECT count
      FROM auth_failure_buckets
      WHERE scope = 'auth-failure'
      ORDER BY bucket
    `).all<{ count: number }>();
    expect(afterBuilds.results.map((row) => row.count)).toEqual([20, 1]);
  });

  it("fails closed when rate-limit storage is unavailable", async () => {
    const token = await insertToken();
    const unavailableStore = (): AuthFailureStore => ({
      recordFailure: async () => {
        throw new Error("D1 unavailable");
      },
    });
    const app = createSessionTestApp({ now: () => NOW, rateStore: unavailableStore });

    const failed = await login(app, {
      tokenId: token.tokenId,
      secret: wrongSecret(token.secret),
    });
    expect(failed.status).toBe(503);

    const valid = await login(app, token);
    expect(valid.status).toBe(200);
  });

  it("atomically bounds active sessions and successful session-create windows", async () => {
    let now = NOW;
    const token = await insertToken({ expiresAt: NOW + 3_600_000 });
    const app = createSessionTestApp({ now: () => now });
    const bindings = {
      ...env,
      MAX_ACTIVE_SESSIONS_PER_TOKEN: "2",
      MAX_NEW_SESSIONS_PER_TOKEN_WINDOW: "4",
      SESSION_CREATE_WINDOW_SECONDS: "600",
    } as unknown as ApplicationBindings;
    const boundedLogin = (
      candidate: TokenFixture = token,
      targetBindings: ApplicationBindings = bindings,
    ): Promise<Response> =>
      Promise.resolve(
        app.request(
          `${origin}/api/v1/session`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Origin: origin,
              "CF-Connecting-IP": clientIp,
            },
            body: JSON.stringify({ tokenId: candidate.tokenId, secret: candidate.secret }),
          },
          targetBindings,
        ),
      );

    expect((await boundedLogin()).status).toBe(200);
    expect((await boundedLogin()).status).toBe(200);
    const activeLimited = await boundedLogin();
    expect(activeLimited.status).toBe(429);
    expect(await activeLimited.json()).toMatchObject({
      error: { code: "ACTIVE_SESSION_LIMIT" },
    });

    const rateToken = await insertToken({ expiresAt: NOW + 3_600_000 });
    const rateBindings = {
      ...env,
      MAX_ACTIVE_SESSIONS_PER_TOKEN: "4",
      MAX_NEW_SESSIONS_PER_TOKEN_WINDOW: "2",
      SESSION_CREATE_WINDOW_SECONDS: "600",
    } as unknown as ApplicationBindings;
    expect((await boundedLogin(rateToken, rateBindings)).status).toBe(200);
    expect((await boundedLogin(rateToken, rateBindings)).status).toBe(200);
    const rateLimited = await boundedLogin(rateToken, rateBindings);
    expect(rateLimited.status).toBe(429);
    expect(await rateLimited.json()).toMatchObject({
      error: { code: "SESSION_CREATE_RATE_LIMITED" },
    });
    expect(Number(rateLimited.headers.get("Retry-After"))).toBeGreaterThan(0);

    expect(
      await env.DB.prepare(`
        SELECT scope, scope_id, count, window_start, window_end
        FROM rate_limit_buckets
        WHERE scope = 'session-create' AND scope_id = ?
      `)
        .bind(token.tokenId)
        .first(),
    ).toEqual({
      scope: "session-create",
      scope_id: token.tokenId,
      count: 2,
      window_start: NOW,
      window_end: NOW + 600_000,
    });
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS count FROM auth_failure_buckets").first(),
    ).toEqual({ count: 0 });

    now = NOW + 600_000;
    expect((await boundedLogin(rateToken, rateBindings)).status).toBe(200);
  });

  it("serializes concurrent successful logins against the active-session limit", async () => {
    const token = await insertToken({ expiresAt: NOW + 3_600_000 });
    const app = createSessionTestApp({ now: () => NOW });
    const boundedBindings = {
      ...env,
      MAX_ACTIVE_SESSIONS_PER_TOKEN: "2",
      MAX_NEW_SESSIONS_PER_TOKEN_WINDOW: "4",
      SESSION_CREATE_WINDOW_SECONDS: "600",
    } as unknown as ApplicationBindings;

    const responses = await Promise.all(
      Array.from({ length: 4 }, () =>
        app.request(
          `${origin}/api/v1/session`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Origin: origin,
              "CF-Connecting-IP": clientIp,
            },
            body: JSON.stringify({ tokenId: token.tokenId, secret: token.secret }),
          },
          boundedBindings,
        ),
      ),
    );
    expect(responses.map((response) => response.status).sort()).toEqual([200, 200, 429, 429]);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS count FROM sessions WHERE token_id = ?")
        .bind(token.tokenId)
        .first(),
    ).toEqual({ count: 2 });
    expect(
      await env.DB.prepare(`
        SELECT count FROM rate_limit_buckets
        WHERE scope = 'session-create' AND scope_id = ?
      `)
        .bind(token.tokenId)
        .first(),
    ).toEqual({ count: 2 });
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS count FROM auth_failure_buckets").first(),
    ).toEqual({ count: 0 });
  });
});
