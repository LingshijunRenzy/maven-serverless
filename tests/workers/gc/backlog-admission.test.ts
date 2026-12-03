import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { D1Catalog } from "../../../src/adapters/d1/catalog";
import type { ApplicationBindings } from "../../../src/application/tokens";
import { parseDecodedLogicalPath } from "../../../src/domain/path";
import type { AuthorizedUpload } from "../../../src/domain/publication";
import { createApplication, scheduled } from "../../../src/index";
import {
  authorization,
  cleanupMaven,
  type MavenFixture,
  mavenUrl,
  seedMaven,
} from "../maven/helpers";

const encoder = new TextEncoder();

function bindings(overrides: Record<string, string>): ApplicationBindings {
  return { ...env, ...overrides } as ApplicationBindings;
}

function constrainedBindings(
  backlogLimit: number,
  writeLimit = 1,
  gcBatchLimit = 40,
): ApplicationBindings {
  return bindings({
    UPLOAD_BUDGET_WINDOW_SECONDS: "600",
    UPLOAD_WRITES_PER_REPOSITORY_WINDOW: String(writeLimit),
    UPLOAD_WRITES_PER_TOKEN_WINDOW: String(writeLimit),
    GC_SCHEDULE_SECONDS: "300",
    GC_BATCH_LIMIT: String(gcBatchLimit),
    GC_CONCURRENCY: "1",
    GC_BACKLOG_LIMIT: String(backlogLimit),
  });
}

function authorizedUpload(fixture: MavenFixture, path: string): AuthorizedUpload {
  return {
    actorRole: fixture.tokenRole,
    actorTokenId: fixture.token.tokenId,
    repository: {
      allowRedeploy: false,
      id: fixture.repositoryId,
      revision: 1,
      slug: fixture.slug,
      status: "active",
      versionPolicy: "mixed",
      visibility: "private",
    },
    path: parseDecodedLogicalPath(path),
    conditions: { createOnly: false, ifMatch: null },
  };
}

async function seedOutstandingOperation(
  fixture: MavenFixture,
  path: string,
  state: "active" | "failed" = "failed",
): Promise<{ readonly id: string; readonly objectKey: string }> {
  const catalog = new D1Catalog(env.DB);
  const operation = await catalog.reserve(authorizedUpload(fixture, path));
  await catalog.markUploading(operation.id, null);
  if (state === "failed") {
    await catalog.markFailed(operation.id);
  }
  return { id: operation.id, objectKey: operation.objectKey };
}

function upload(
  app: ReturnType<typeof createApplication>,
  fixture: MavenFixture,
  path: string,
  configured: ApplicationBindings,
): Promise<Response> {
  return Promise.resolve(
    app.request(
      mavenUrl(fixture, path),
      {
        method: "PUT",
        headers: {
          Authorization: authorization(fixture),
          "Content-Length": "1",
        },
        body: encoder.encode("x"),
      },
      configured,
    ),
  );
}

function executionContext(): ExecutionContext {
  return {
    passThroughOnException: () => undefined,
    waitUntil: () => undefined,
  } as unknown as ExecutionContext;
}

function scheduledController(scheduledTime: number): ScheduledController {
  return {
    cron: "*/5 * * * *",
    scheduledTime,
  } as ScheduledController;
}

async function budgetSnapshot(): Promise<unknown> {
  const result = await env.DB.prepare(`
    SELECT scope_type, scope_id, bytes_used, bytes_reserved, writes_used
    FROM upload_budget_buckets
    ORDER BY scope_type, scope_id
  `).all();
  return result.results;
}

describe("GC backlog upload admission", { concurrent: false }, () => {
  beforeEach(cleanupMaven);
  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanupMaven();
  });

  it.each([
    { backlog: 0, expectedStatus: 201 },
    { backlog: 1, expectedStatus: 429 },
    { backlog: 2, expectedStatus: 429 },
  ])(
    "enforces backlog limit 1 with $backlog outstanding operation(s)",
    async ({ backlog, expectedStatus }) => {
      const fixture = await seedMaven({ versionPolicy: "mixed" });
      for (let index = 0; index < backlog; index += 1) {
        await seedOutstandingOperation(fixture, `com/acme/backlog/failed/failed-${index}.jar`);
      }
      const beforeBudgets = await budgetSnapshot();
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const configured = constrainedBindings(1);
      const app = createApplication();
      const path = "com/acme/backlog/admission/admission-1.0.jar";
      const response = await upload(app, fixture, path, configured);

      expect(response.status, await response.clone().text()).toBe(expectedStatus);
      expect(
        await env.DB.prepare("SELECT COUNT(*) AS count FROM upload_operations WHERE path = ?")
          .bind(path)
          .first(),
      ).toEqual({ count: expectedStatus === 201 ? 1 : 0 });
      expect(
        await env.DB.prepare("SELECT COUNT(*) AS count FROM files WHERE path = ?")
          .bind(path)
          .first(),
      ).toEqual({ count: expectedStatus === 201 ? 1 : 0 });
      expect(await budgetSnapshot()).toEqual(
        expectedStatus === 201
          ? [
              {
                scope_type: "repository",
                scope_id: fixture.repositoryId,
                bytes_used: 1,
                bytes_reserved: 0,
                writes_used: 1,
              },
              {
                scope_type: "token",
                scope_id: fixture.token.tokenId,
                bytes_used: 1,
                bytes_reserved: 0,
                writes_used: 1,
              },
            ]
          : beforeBudgets,
      );

      const diagnostics = errors.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes('"errorCode":"GC_BACKLOG_LIMIT_EXCEEDED"'))
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(diagnostics).toHaveLength(expectedStatus === 429 ? 1 : 0);
      if (expectedStatus === 429) {
        expect(await response.text()).toMatch(/^GC_BACKLOG_LIMIT_EXCEEDED:/u);
        expect(diagnostics[0]).toMatchObject({
          event: "resource_budget.rejection",
          repositoryId: fixture.repositoryId,
          repositorySlug: fixture.slug,
        });
        expect(errors.mock.calls.flat().join(" ")).not.toContain(fixture.token.secret);
        expect(errors.mock.calls.flat().join(" ")).not.toContain("repositories/");
      }
    },
  );

  it("reserves admission capacity for active work but excludes current published files", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const configured = constrainedBindings(1, 2);
    const app = createApplication();

    expect(
      (await upload(app, fixture, "com/acme/backlog/current/current-1.0.jar", configured)).status,
    ).toBe(201);
    expect(
      (await upload(app, fixture, "com/acme/backlog/current/second-1.0.jar", configured)).status,
    ).toBe(201);

    const active = await seedOutstandingOperation(
      fixture,
      "com/acme/backlog/active/active-1.0.jar",
      "active",
    );
    const denied = await upload(app, fixture, "com/acme/backlog/denied/denied-1.0.jar", configured);
    expect(denied.status).toBe(429);
    expect(await denied.text()).toMatch(/^GC_BACKLOG_LIMIT_EXCEEDED:/u);
    expect(
      await env.DB.prepare("SELECT state FROM upload_operations WHERE id = ?")
        .bind(active.id)
        .first(),
    ).toEqual({ state: "uploading" });
  });

  it("atomically admits at most one operation at the final backlog slot", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const catalog = new D1Catalog(env.DB);
    const results = await Promise.allSettled([
      catalog.reserve(
        authorizedUpload(fixture, "com/acme/backlog/atomic/first-1.0.jar"),
        undefined,
        { gcBacklogLimit: 1 },
      ),
      catalog.reserve(
        authorizedUpload(fixture, "com/acme/backlog/atomic/second-1.0.jar"),
        undefined,
        { gcBacklogLimit: 1 },
      ),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejection = results.find((result) => result.status === "rejected");
    expect(rejection).toMatchObject({
      status: "rejected",
      reason: { code: "GC_BACKLOG_LIMIT_EXCEEDED" },
    });
    expect(
      await env.DB.prepare(`
        SELECT COUNT(*) AS count
        FROM upload_operations
        WHERE path LIKE 'com/acme/backlog/atomic/%'
      `).first(),
    ).toEqual({ count: 1 });
  });

  it("keeps admission closed until bounded GC drains an above-limit backlog", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const now = Date.now() + 1_000;
    const garbage: Awaited<ReturnType<typeof seedOutstandingOperation>>[] = [];
    for (let index = 0; index < 3; index += 1) {
      const operation = await seedOutstandingOperation(
        fixture,
        `com/acme/backlog/cleanup/cleanup-${index}.jar`,
      );
      garbage.push(operation);
      await env.DB.prepare(
        "UPDATE upload_operations SET expires_at = ?, gc_due_at = ? WHERE id = ?",
      )
        .bind(now - 1, now - 1, operation.id)
        .run();
    }
    const configured = constrainedBindings(2, 1, 1);
    const app = createApplication();
    const deniedPath = "com/acme/backlog/blocked/blocked-1.0.jar";
    const denied = await upload(app, fixture, deniedPath, configured);
    expect(denied.status).toBe(429);
    expect(await denied.text()).toMatch(/^GC_BACKLOG_LIMIT_EXCEEDED:/u);

    let collected = 0;
    for (let run = 0; run < 8 && collected < garbage.length; run += 1) {
      await scheduled(scheduledController(now + run * 300_000), configured, executionContext());
      const row = await env.DB.prepare(`
        SELECT COUNT(*) AS count
        FROM upload_operations
        WHERE id IN (?, ?, ?) AND state = 'collected'
      `)
        .bind(...garbage.map((operation) => operation.id))
        .first<{ count: number }>();
      collected = row?.count ?? 0;
    }
    expect(collected).toBe(garbage.length);

    const recovered = await upload(
      app,
      fixture,
      "com/acme/backlog/recovered/recovered-1.0.jar",
      configured,
    );
    expect(recovered.status, await recovered.clone().text()).toBe(201);
  });
});
