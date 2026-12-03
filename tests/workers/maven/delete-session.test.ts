import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";

import { createApplication } from "../../../src/index";
import {
  addMavenToken,
  authorization,
  cleanupMaven,
  mavenRequest,
  type MavenFixture,
  seedMaven,
  uploadBytes,
} from "./helpers";

const ORIGIN = "http://127.0.0.1:8787";

interface BrowserSession {
  readonly cookie: string;
  readonly csrfToken: string;
}

async function login(
  app: ReturnType<typeof createApplication>,
  token: Pick<MavenFixture["token"], "tokenId" | "secret">,
): Promise<BrowserSession> {
  const response = await app.request(
    `${ORIGIN}/api/v1/session`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: ORIGIN,
      },
      body: JSON.stringify({ tokenId: token.tokenId, secret: token.secret }),
    },
    env,
  );
  expect(response.status, await response.clone().text()).toBe(200);
  const payload = (await response.json()) as { readonly csrfToken: string };
  const setCookie = response.headers.get("Set-Cookie");
  if (setCookie === null) {
    throw new Error("Session login did not set a cookie");
  }
  return {
    cookie: setCookie.slice(0, setCookie.indexOf(";")),
    csrfToken: payload.csrfToken,
  };
}

async function upload(
  app: ReturnType<typeof createApplication>,
  fixture: MavenFixture,
  path: string,
): Promise<void> {
  const response = await uploadBytes(app, fixture, path, new TextEncoder().encode(path));
  expect(response.status, await response.clone().text()).toBe(201);
}

async function sha256(repositoryId: string, path: string): Promise<string> {
  const row = await env.DB.prepare(`
    SELECT sha256 FROM files WHERE repository_id = ? AND path = ?
  `)
    .bind(repositoryId, path)
    .first<{ readonly sha256: string }>();
  if (row === null) {
    throw new Error(`No published file at ${path}`);
  }
  return row.sha256;
}

async function pointerExists(repositoryId: string, path: string): Promise<boolean> {
  const row = await env.DB.prepare(`
    SELECT 1 AS present FROM files WHERE repository_id = ? AND path = ?
  `)
    .bind(repositoryId, path)
    .first<{ readonly present: number }>();
  return row?.present === 1;
}

describe("Maven DELETE browser sessions", { concurrent: false }, () => {
  afterEach(cleanupMaven);

  it("uses the verified session principal for capability checks while Bearer DELETE is unchanged", async () => {
    const path = "com/acme/session/1.0/session-1.0.jar";
    const fixture = await seedMaven({ versionPolicy: "mixed", allowRedeploy: true });
    const app = createApplication();
    await upload(app, fixture, path);

    const deleteToken = await addMavenToken(fixture.repositoryId, {
      capabilities: ["delete"],
    });
    const session = await login(app, deleteToken);
    const deleted = await mavenRequest(app, fixture, path, {
      method: "DELETE",
      headers: {
        Cookie: session.cookie,
        Origin: ORIGIN,
        "X-CSRF-Token": session.csrfToken,
        "If-Match": `"${await sha256(fixture.repositoryId, path)}"`,
      },
    });
    expect(deleted.status, await deleted.clone().text()).toBe(204);
    expect(await pointerExists(fixture.repositoryId, path)).toBe(false);
    expect(
      await env.DB.prepare(`
        SELECT actor_id, action, outcome
        FROM audit_events
        WHERE repository_id = ? AND path = ? AND action = 'delete'
      `)
        .bind(fixture.repositoryId, path)
        .first(),
    ).toEqual({
      actor_id: deleteToken.tokenId,
      action: "delete",
      outcome: "deleted",
    });

    const bearerPath = "com/acme/bearer/1.0/bearer-1.0.jar";
    await upload(app, fixture, bearerPath);
    const bearerDeleted = await mavenRequest(app, fixture, bearerPath, {
      method: "DELETE",
      headers: { Authorization: authorization({ ...fixture, token: deleteToken }) },
    });
    expect(bearerDeleted.status, await bearerDeleted.clone().text()).toBe(204);
    expect(await pointerExists(fixture.repositoryId, bearerPath)).toBe(false);

    const readOnlyPath = "com/acme/readonly/1.0/readonly-1.0.jar";
    await upload(app, fixture, readOnlyPath);
    const readOnlyToken = await addMavenToken(fixture.repositoryId, {
      capabilities: ["read", "deploy"],
    });
    const readOnlySession = await login(app, readOnlyToken);
    const forbidden = await mavenRequest(app, fixture, readOnlyPath, {
      method: "DELETE",
      headers: {
        Cookie: readOnlySession.cookie,
        Origin: ORIGIN,
        "X-CSRF-Token": readOnlySession.csrfToken,
      },
    });
    expect(forbidden.status, await forbidden.clone().text()).toBe(403);
    expect(await pointerExists(fixture.repositoryId, readOnlyPath)).toBe(true);
  });

  it("fails closed on cookie write protections and keeps invalid Authorization precedence", async () => {
    const path = "com/acme/csrf/1.0/csrf-1.0.jar";
    const fixture = await seedMaven({ versionPolicy: "mixed", allowRedeploy: true });
    const app = createApplication();
    await upload(app, fixture, path);
    const deleteToken = await addMavenToken(fixture.repositoryId, {
      capabilities: ["delete"],
    });
    const session = await login(app, deleteToken);
    const ifMatch = `"${await sha256(fixture.repositoryId, path)}"`;
    const wrongSecret = `${deleteToken.secret.slice(0, -1)}${
      deleteToken.secret.endsWith("A") ? "B" : "A"
    }`;

    const deleteWith = (headers: Record<string, string>): Promise<Response> =>
      mavenRequest(app, fixture, path, {
        method: "DELETE",
        headers: {
          Cookie: session.cookie,
          "If-Match": ifMatch,
          ...headers,
        },
      });

    const missingOrigin = await deleteWith({ "X-CSRF-Token": session.csrfToken });
    const wrongOrigin = await deleteWith({
      Origin: "https://evil.example",
      "X-CSRF-Token": session.csrfToken,
    });
    const crossSite = await deleteWith({
      Origin: ORIGIN,
      "Sec-Fetch-Site": "cross-site",
      "X-CSRF-Token": session.csrfToken,
    });
    const missingCsrf = await deleteWith({ Origin: ORIGIN });
    const wrongCsrf = await deleteWith({
      Origin: ORIGIN,
      "X-CSRF-Token": "A".repeat(43),
    });
    const invalidAuthorization = await deleteWith({
      Authorization: "Bearer malformed",
      Origin: ORIGIN,
      "X-CSRF-Token": session.csrfToken,
    });
    const wrongAuthorization = await deleteWith({
      Authorization: `Bearer ${deleteToken.tokenId}.${wrongSecret}`,
      Origin: ORIGIN,
      "X-CSRF-Token": session.csrfToken,
    });

    expect(
      [
        missingOrigin.status,
        wrongOrigin.status,
        crossSite.status,
        missingCsrf.status,
        wrongCsrf.status,
      ],
      "Origin and CSRF failures",
    ).toEqual([403, 403, 403, 403, 403]);
    expect(
      [invalidAuthorization.status, wrongAuthorization.status],
      "invalid Authorization precedence",
    ).toEqual([401, 401]);
    expect(await pointerExists(fixture.repositoryId, path)).toBe(true);

    const accepted = await deleteWith({
      Origin: ORIGIN,
      "X-CSRF-Token": session.csrfToken,
    });
    expect(accepted.status, await accepted.clone().text()).toBe(204);
    expect(await pointerExists(fixture.repositoryId, path)).toBe(false);
  });

  it("rejects deleted, expired, and unbound-credential sessions", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed", allowRedeploy: true });
    const app = createApplication();
    const cases = await Promise.all(
      ["deleted", "expired", "revoked-token", "expired-token"].map(async (kind) => {
        const path = `com/acme/${kind}/1.0/${kind}-1.0.jar`;
        await upload(app, fixture, path);
        const token = await addMavenToken(fixture.repositoryId, {
          capabilities: ["delete"],
        });
        const session = await login(app, token);
        return {
          kind,
          path,
          token,
          session,
          ifMatch: `"${await sha256(fixture.repositoryId, path)}"`,
        };
      }),
    );

    const [deleted, expired, revokedToken, expiredToken] = cases;
    if (
      deleted === undefined ||
      expired === undefined ||
      revokedToken === undefined ||
      expiredToken === undefined
    ) {
      throw new Error("Session fixture setup failed");
    }
    await env.DB.prepare("DELETE FROM sessions WHERE token_id = ?")
      .bind(deleted.token.tokenId)
      .run();
    await env.DB.prepare("UPDATE sessions SET expires_at = created_at WHERE token_id = ?")
      .bind(expired.token.tokenId)
      .run();
    await env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE id = ?")
      .bind(Date.now(), revokedToken.token.tokenId)
      .run();
    await env.DB.prepare("UPDATE tokens SET expires_at = 0 WHERE id = ?")
      .bind(expiredToken.token.tokenId)
      .run();

    for (const testCase of cases) {
      const response = await mavenRequest(app, fixture, testCase.path, {
        method: "DELETE",
        headers: {
          Cookie: testCase.session.cookie,
          Origin: ORIGIN,
          "X-CSRF-Token": testCase.session.csrfToken,
          "If-Match": testCase.ifMatch,
        },
      });
      expect(response.status, testCase.kind).toBe(401);
      expect(await pointerExists(fixture.repositoryId, testCase.path), testCase.kind).toBe(true);
    }
  });
});
