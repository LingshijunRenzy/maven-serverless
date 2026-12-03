import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

import { D1TokenRepository } from "../../src/adapters/d1/tokens";
import {
  compareBootstrapSecrets,
  isHighEntropyBootstrapSecret,
} from "../../src/application/bootstrap";
import { tokenSecretHash } from "../../src/application/tokens";
import { createApplication } from "../../src/index";
import { resetAuthSchema } from "./auth/fixtures";

const BOOTSTRAP_SECRET = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA";
const origin = "http://127.0.0.1:8787";

function bindings(secret: string = BOOTSTRAP_SECRET) {
  return {
    ...env,
    BOOTSTRAP_SECRET: secret,
  };
}

function bootstrapRequest(
  secret: string,
  body: unknown = { secret },
  init: RequestInit = {},
): Promise<Response> {
  const app = createApplication();
  return Promise.resolve(
    app.request(
      `${origin}/api/v1/bootstrap`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(init.headers ?? {}),
        },
        body: JSON.stringify(body),
        ...init,
      },
      bindings(),
    ),
  );
}

describe("bootstrap", () => {
  beforeEach(async () => {
    await resetAuthSchema(env.DB);
  });

  it("atomically creates one installation, admin token, defaults, roots, and audit", async () => {
    const before = Date.now();
    const response = await bootstrapRequest(BOOTSTRAP_SECRET);
    const after = Date.now();

    expect(response.status, await response.clone().text()).toBe(201);
    const payload = (await response.json()) as {
      installation: { initializedAt: number };
      token: {
        tokenId: string;
        secret: string;
        role: string;
        expiresAt: number;
      };
    };
    expect(payload.token.tokenId).toMatch(/^t_[A-Za-z0-9_-]{16}$/);
    expect(payload.token.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(payload.token.role).toBe("admin");
    expect(payload.token.expiresAt - payload.installation.initializedAt).toBe(
      365 * 24 * 60 * 60 * 1000,
    );
    expect(payload.installation.initializedAt).toBeGreaterThanOrEqual(before);
    expect(payload.installation.initializedAt).toBeLessThanOrEqual(after);

    const state = await env.DB.prepare("SELECT id FROM install_state").all<{ id: number }>();
    expect(state.results).toEqual([{ id: 1 }]);

    const repositories = await env.DB.prepare(`
        SELECT slug, visibility, version_policy, allow_redeploy, status
        FROM repositories
        ORDER BY slug
      `).all<{
      slug: string;
      visibility: string;
      version_policy: string;
      allow_redeploy: number;
      status: string;
    }>();
    expect(repositories.results).toEqual([
      {
        slug: "private",
        visibility: "private",
        version_policy: "mixed",
        allow_redeploy: 0,
        status: "active",
      },
      {
        slug: "releases",
        visibility: "private",
        version_policy: "release",
        allow_redeploy: 0,
        status: "active",
      },
      {
        slug: "snapshots",
        visibility: "private",
        version_policy: "snapshot",
        allow_redeploy: 1,
        status: "active",
      },
    ]);

    const roots = await env.DB.prepare(`
        SELECT COUNT(*) AS count
        FROM directories
        WHERE path = '' AND parent_path IS NULL AND name = ''
      `).first<{ count: number }>();
    expect(roots?.count).toBe(3);

    const token = await env.DB.prepare(`
        SELECT id, secret_hash, role, expires_at, revoked_at
        FROM tokens
      `).first<{
      id: string;
      secret_hash: string;
      role: string;
      expires_at: number;
      revoked_at: number | null;
    }>();
    expect(token?.id).toBe(payload.token.tokenId);
    expect(token?.secret_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(token?.secret_hash).not.toContain(payload.token.secret);
    expect(token?.role).toBe("admin");
    expect(token?.expires_at).toBe(payload.token.expiresAt);
    expect(token?.revoked_at).toBeNull();

    const audit = await env.DB.prepare("SELECT actor_id, action, outcome FROM audit_events").all<{
      actor_id: string;
      action: string;
      outcome: string;
    }>();
    expect(audit.results).toEqual([
      {
        actor_id: payload.token.tokenId,
        action: "bootstrap",
        outcome: "created",
      },
    ]);

    const repository = new D1TokenRepository(env.DB);
    const storedToken = await repository.findTokenById(payload.token.tokenId);
    expect(storedToken).not.toBeNull();
    expect(storedToken?.secretHash).toBe(
      await tokenSecretHash(payload.token.tokenId, payload.token.secret),
    );
    expect(await compareBootstrapSecrets(payload.token.secret, payload.token.secret)).toBe(true);
  });

  it("returns the admin secret once and rejects every later bootstrap", async () => {
    const first = await bootstrapRequest(BOOTSTRAP_SECRET);
    expect(first.status).toBe(201);

    const second = await bootstrapRequest("A".repeat(43));
    expect(second.status).toBe(409);
    expect(await second.text()).not.toContain("secret");

    const app = createApplication();
    const invalidAfterInitialized = await app.request(
      `${origin}/api/v1/bootstrap`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{",
      },
      bindings(""),
    );
    expect(invalidAfterInitialized.status).toBe(409);
  });

  it("allows exactly one success under concurrent bootstrap requests", async () => {
    const app = createApplication();
    const responses = await Promise.all(
      Array.from({ length: 8 }, () =>
        app.request(
          `${origin}/api/v1/bootstrap`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ secret: BOOTSTRAP_SECRET }),
          },
          bindings(),
        ),
      ),
    );

    const statuses = responses.map((response) => response.status).sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409, 409, 409, 409, 409, 409, 409]);
    const installed = await env.DB.prepare("SELECT COUNT(*) AS count FROM install_state").first<{
      count: number;
    }>();
    const tokens = await env.DB.prepare("SELECT COUNT(*) AS count FROM tokens").first<{
      count: number;
    }>();
    expect(installed?.count).toBe(1);
    expect(tokens?.count).toBe(1);
  });

  it("rejects wrong bootstrap secrets without initializing", async () => {
    const wrong = "BQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA";
    const response = await bootstrapRequest(wrong);
    expect(response.status).toBe(401);

    const count = await env.DB.prepare("SELECT COUNT(*) AS count FROM install_state").first<{
      count: number;
    }>();
    expect(count?.count).toBe(0);
  });

  it("requires bounded strict JSON", async () => {
    const unknownField = await bootstrapRequest(BOOTSTRAP_SECRET, {
      secret: BOOTSTRAP_SECRET,
      extra: true,
    });
    expect(unknownField.status).toBe(400);

    const malformed = await bootstrapRequest(BOOTSTRAP_SECRET, null, {
      body: "{",
    });
    expect(malformed.status).toBe(400);

    const wrongType = await bootstrapRequest(BOOTSTRAP_SECRET, null, {
      headers: { "Content-Type": "text/plain" },
    });
    expect(wrongType.status).toBe(400);

    const oversized = await bootstrapRequest(BOOTSTRAP_SECRET, null, {
      body: JSON.stringify({ secret: "A".repeat(8_192) }),
    });
    expect(oversized.status).toBe(413);
  });

  it("fails closed when the configured bootstrap secret is absent or malformed", async () => {
    const missing = createApplication();
    const missingResponse = await missing.request(
      `${origin}/api/v1/bootstrap`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ secret: BOOTSTRAP_SECRET }),
      },
      bindings(""),
    );
    expect(missingResponse.status).toBe(503);

    const malformedResponse = await missing.request(
      `${origin}/api/v1/bootstrap`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ secret: BOOTSTRAP_SECRET }),
      },
      bindings("short"),
    );
    expect(malformedResponse.status).toBe(503);
    expect(isHighEntropyBootstrapSecret(BOOTSTRAP_SECRET)).toBe(true);
  });
});
