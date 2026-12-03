import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ApplicationBindings } from "../../../src/application/tokens";
import { createApplication } from "../../../src/index";
import { authorization, cleanupMaven, mavenUrl, seedMaven } from "./helpers";

function bindings(overrides: Record<string, string>): ApplicationBindings {
  return { ...env, ...overrides } as ApplicationBindings;
}

async function request(
  app: ReturnType<typeof createApplication>,
  fixture: Awaited<ReturnType<typeof seedMaven>>,
  path: string,
  bytes: Uint8Array,
  environment: ApplicationBindings,
): Promise<Response> {
  return Promise.resolve(
    app.request(
      mavenUrl(fixture, path),
      {
        method: "PUT",
        headers: {
          Authorization: authorization(fixture),
          "Content-Length": String(bytes.byteLength),
        },
        body: bytes,
      },
      environment,
    ),
  );
}

describe("repository and token upload budgets", { concurrent: false }, () => {
  beforeEach(cleanupMaven);
  afterEach(async () => {
    await cleanupMaven();
    vi.restoreAllMocks();
  });

  it("counts every actual write including identical retries and emits redacted denials", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const app = createApplication();
    const bytes = new TextEncoder().encode("four");
    const configured = bindings({
      UPLOAD_BYTES_PER_REPOSITORY_WINDOW: "100",
      UPLOAD_BYTES_PER_TOKEN_WINDOW: "8",
      UPLOAD_WRITES_PER_REPOSITORY_WINDOW: "100",
      UPLOAD_WRITES_PER_TOKEN_WINDOW: "100",
      UPLOAD_BUDGET_WINDOW_SECONDS: "3600",
    });
    const firstPath = "com/acme/budget/1.0/budget-1.0.jar";
    const deniedPath = "com/acme/budget/1.0/denied-1.0.jar";
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

    expect((await request(app, fixture, firstPath, bytes, configured)).status).toBe(201);
    expect((await request(app, fixture, firstPath, bytes, configured)).status).toBe(204);
    const denied = await request(
      app,
      fixture,
      deniedPath,
      new TextEncoder().encode("x"),
      configured,
    );
    expect(denied.status).toBe(429);
    expect(await denied.text()).toMatch(/^UPLOAD_TOKEN_BYTES_EXCEEDED:/u);
    expect(Number(denied.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(Number(denied.headers.get("Retry-After"))).toBeLessThanOrEqual(3_600);

    expect(
      await env.DB.prepare(`
        SELECT scope_type, scope_id, bytes_used, bytes_reserved, writes_used
        FROM upload_budget_buckets
        ORDER BY scope_type
      `).all(),
    ).toMatchObject({
      results: [
        {
          scope_type: "repository",
          scope_id: fixture.repositoryId,
          bytes_used: 8,
          bytes_reserved: 0,
          writes_used: 2,
        },
        {
          scope_type: "token",
          scope_id: fixture.token.tokenId,
          bytes_used: 8,
          bytes_reserved: 0,
          writes_used: 2,
        },
      ],
    });
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS count FROM files WHERE path = ?")
        .bind(deniedPath)
        .first(),
    ).toEqual({ count: 0 });
    expect(
      await env.DB.prepare(`
        SELECT state, COUNT(*) AS count
        FROM upload_operations
        WHERE path = ?
        GROUP BY state
        ORDER BY state
      `)
        .bind(firstPath)
        .all(),
    ).toMatchObject({
      results: [
        { state: "published", count: 1 },
        { state: "retired", count: 1 },
      ],
    });
    const deniedOperations = await env.DB.prepare(`
      SELECT id, object_key, state FROM upload_operations WHERE path = ?
    `)
      .bind(deniedPath)
      .all<{ readonly id: string; readonly object_key: string; readonly state: string }>();
    for (const operation of deniedOperations.results) {
      expect(operation.state).toBe("failed");
      expect(await env.R2_ARTIFACTS.head(operation.object_key)).toBeNull();
    }

    const diagnostics = errors.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.includes('"event":"resource_budget.rejection"'))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({
      errorCode: "UPLOAD_TOKEN_BYTES_EXCEEDED",
      repositoryId: fixture.repositoryId,
      repositorySlug: fixture.slug,
    });
    expect(errors.mock.calls.flat().join(" ")).not.toContain(fixture.token.secret);
    expect(errors.mock.calls.flat().join(" ")).not.toContain("repositories/");
  });

  it.each([
    {
      label: "repository bytes",
      limits: {
        UPLOAD_BYTES_PER_REPOSITORY_WINDOW: "4",
        UPLOAD_BYTES_PER_TOKEN_WINDOW: "100",
        UPLOAD_WRITES_PER_REPOSITORY_WINDOW: "100",
        UPLOAD_WRITES_PER_TOKEN_WINDOW: "100",
      },
      first: "four",
      second: "x",
      code: "UPLOAD_REPOSITORY_BYTES_EXCEEDED",
    },
    {
      label: "repository writes",
      limits: {
        UPLOAD_BYTES_PER_REPOSITORY_WINDOW: "100",
        UPLOAD_BYTES_PER_TOKEN_WINDOW: "100",
        UPLOAD_WRITES_PER_REPOSITORY_WINDOW: "1",
        UPLOAD_WRITES_PER_TOKEN_WINDOW: "100",
      },
      first: "one",
      second: "two",
      code: "UPLOAD_REPOSITORY_WRITES_EXCEEDED",
    },
    {
      label: "token writes",
      limits: {
        UPLOAD_BYTES_PER_REPOSITORY_WINDOW: "100",
        UPLOAD_BYTES_PER_TOKEN_WINDOW: "100",
        UPLOAD_WRITES_PER_REPOSITORY_WINDOW: "100",
        UPLOAD_WRITES_PER_TOKEN_WINDOW: "1",
      },
      first: "one",
      second: "two",
      code: "UPLOAD_TOKEN_WRITES_EXCEEDED",
    },
  ])("denies $label without changing the visible pointer", async (testCase) => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const app = createApplication();
    const configured = bindings({
      ...testCase.limits,
      UPLOAD_BUDGET_WINDOW_SECONDS: "3600",
    });
    const firstPath = "com/acme/limits/1.0/first-1.0.jar";
    const secondPath = "com/acme/limits/1.0/second-1.0.jar";

    expect(
      (await request(app, fixture, firstPath, new TextEncoder().encode(testCase.first), configured))
        .status,
    ).toBe(201);
    const pointerBefore = await env.DB.prepare(`
      SELECT upload_id, sha256 FROM files WHERE repository_id = ? AND path = ?
    `)
      .bind(fixture.repositoryId, firstPath)
      .first();
    const denied = await request(
      app,
      fixture,
      secondPath,
      new TextEncoder().encode(testCase.second),
      configured,
    );

    expect(denied.status).toBe(429);
    expect(await denied.text()).toMatch(new RegExp(`^${testCase.code}:`, "u"));
    expect(
      await env.DB.prepare(`
        SELECT upload_id, sha256 FROM files WHERE repository_id = ? AND path = ?
      `)
        .bind(fixture.repositoryId, firstPath)
        .first(),
    ).toEqual(pointerBefore);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS count FROM files WHERE path = ?")
        .bind(secondPath)
        .first(),
    ).toEqual({ count: 0 });
  });

  it("serializes concurrent claims at the repository write boundary", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const app = createApplication();
    const configured = bindings({
      UPLOAD_BYTES_PER_REPOSITORY_WINDOW: "100",
      UPLOAD_BYTES_PER_TOKEN_WINDOW: "100",
      UPLOAD_WRITES_PER_REPOSITORY_WINDOW: "2",
      UPLOAD_WRITES_PER_TOKEN_WINDOW: "100",
      UPLOAD_BUDGET_WINDOW_SECONDS: "3600",
    });
    const responses = await Promise.all(
      Array.from({ length: 4 }, (_, index) =>
        request(
          app,
          fixture,
          `com/acme/concurrent/1.0/concurrent-${index}.jar`,
          new TextEncoder().encode("x"),
          configured,
        ),
      ),
    );

    expect(responses.map((response) => response.status).sort()).toEqual([201, 201, 429, 429]);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS count FROM files WHERE repository_id = ?")
        .bind(fixture.repositoryId)
        .first(),
    ).toEqual({ count: 2 });
    expect(
      await env.DB.prepare(`
        SELECT writes_used, bytes_used, bytes_reserved
        FROM upload_budget_buckets
        WHERE scope_type = 'repository' AND scope_id = ?
      `)
        .bind(fixture.repositoryId)
        .first(),
    ).toEqual({ writes_used: 2, bytes_used: 2, bytes_reserved: 0 });
  });
});
