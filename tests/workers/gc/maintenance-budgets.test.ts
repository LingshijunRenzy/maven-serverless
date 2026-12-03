import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { D1Catalog } from "../../../src/adapters/d1/catalog";
import { D1GcCatalog } from "../../../src/adapters/d1/gc";
import { D1MaintenanceStore } from "../../../src/adapters/d1/maintenance";
import { D1UploadBudget } from "../../../src/adapters/d1/upload-budgets";
import type { ApplicationBindings } from "../../../src/application/tokens";
import type { AuthorizedUpload } from "../../../src/domain/publication";
import { parseDecodedLogicalPath } from "../../../src/domain/path";
import { scheduled } from "../../../src/index";
import { authorizedUpload, DEFAULT_NOW, seedCatalogFixture } from "../d1/fixtures";
import { cleanupMaven, seedMaven } from "../maven/helpers";

const BUDGET_NOW = Date.now();
const BUDGET_WINDOW_SECONDS = 7_200;

interface MaintenanceDatabaseHooks {
  readonly beforeBudgetClaimTransition?: () => Promise<void>;
  readonly afterBudgetClaimTransition?: () => Promise<void>;
}

function maintenanceDatabase(database: D1Database, hooks: MaintenanceDatabaseHooks): D1Database {
  let armed = true;
  const wrapStatement = (statement: D1PreparedStatement, sql: string): D1PreparedStatement =>
    new Proxy(statement, {
      get(target, property) {
        if (property === "bind") {
          return (...values: unknown[]) => wrapStatement(target.bind(...values), sql);
        }
        if (
          property === "all" &&
          armed &&
          sql.includes("UPDATE upload_budget_claims AS claim") &&
          sql.includes("settled_at")
        ) {
          return async () => {
            armed = false;
            await hooks.beforeBudgetClaimTransition?.();
            const result = await target.all();
            await hooks.afterBudgetClaimTransition?.();
            return result;
          };
        }
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

  return new Proxy(database, {
    get(target, property) {
      if (property === "prepare") {
        return (sql: string) => wrapStatement(target.prepare(sql), sql);
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function uploadBudget(
  database: D1Database,
  overrides: Partial<ConstructorParameters<typeof D1UploadBudget>[1]> = {},
): D1UploadBudget {
  return new D1UploadBudget(database, {
    windowSeconds: BUDGET_WINDOW_SECONDS,
    repositoryByteLimit: 100,
    tokenByteLimit: 100,
    repositoryWriteLimit: 100,
    tokenWriteLimit: 100,
    reservationTtlMs: 1_000,
    now: () => BUDGET_NOW,
    ...overrides,
  });
}

async function claimBudget(
  budget: D1UploadBudget,
  repositoryId: string,
  tokenId: string,
  reservedBytes: number,
  now: number,
) {
  return budget.claim({
    operationId: `op_${crypto.randomUUID()}`,
    repositoryId,
    tokenId,
    reservedBytes,
    now,
  });
}

async function within<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} exceeded the test deadline`)), 2_000);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function bindings(overrides: Record<string, string>): ApplicationBindings {
  return { ...env, ...overrides } as ApplicationBindings;
}

function executionContext(): ExecutionContext {
  return {
    waitUntil: () => undefined,
    passThroughOnException: () => undefined,
  } as unknown as ExecutionContext;
}

function scheduledController(scheduledTime: number): ScheduledController {
  return {
    scheduledTime,
    cron: "*/5 * * * *",
  } as ScheduledController;
}

async function count(table: string): Promise<number> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS count FROM ${table}`).first<{
    count: number;
  }>();
  return row?.count ?? -1;
}

describe("scheduled resource cleanup and backlog budget", { concurrent: false }, () => {
  beforeEach(async () => {
    await cleanupMaven();
    await seedMaven({ versionPolicy: "mixed" });
  });

  afterEach(async () => {
    await cleanupMaven();
    vi.restoreAllMocks();
  });

  it("cleans expired sessions and rate rows in repeatable bounded batches", async () => {
    const token = await env.DB.prepare("SELECT id FROM tokens LIMIT 1").first<{ id: string }>();
    if (token === null) {
      throw new Error("Missing token fixture");
    }
    const repository = await env.DB.prepare("SELECT id FROM repositories LIMIT 1").first<{
      id: string;
    }>();
    if (repository === null) {
      throw new Error("Missing repository fixture");
    }
    for (let index = 0; index < 5; index += 1) {
      await env.DB.prepare(`
        INSERT INTO sessions (session_hash, token_id, csrf_hash, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?)
      `)
        .bind(
          index.toString(16).padStart(64, "0"),
          token.id,
          (index + 8).toString(16).padStart(64, "0"),
          DEFAULT_NOW - 10_000,
          DEFAULT_NOW - 1,
        )
        .run();
    }
    for (let index = 0; index < 3; index += 1) {
      await env.DB.prepare(`
        INSERT INTO auth_failure_buckets (scope, bucket, count, expires_at)
        VALUES ('auth-failure', ?, 1, ?)
      `)
        .bind(`expired-${index}`, DEFAULT_NOW - 1)
        .run();
      await env.DB.prepare(`
        INSERT INTO rate_limit_buckets (
          scope, scope_id, window_start, window_end, count, expires_at
        ) VALUES ('session-create', ?, ?, ?, 1, ?)
      `)
        .bind(token.id, DEFAULT_NOW - 60_000 + index, DEFAULT_NOW - 1, DEFAULT_NOW - 1)
        .run();
    }
    await env.DB.prepare(`
      INSERT INTO upload_budget_buckets (
        scope_type, scope_id, window_start, window_end,
        bytes_used, bytes_reserved, writes_used
      ) VALUES ('token', ?, ?, ?, 0, 5, 0)
    `)
      .bind(token.id, DEFAULT_NOW - 60_000, DEFAULT_NOW - 1)
      .run();
    await env.DB.prepare(`
      INSERT INTO upload_budget_claims (
        claim_id, operation_id, repository_id, token_id, window_start, window_end,
        reserved_bytes, created_at, expires_at
      ) VALUES (?, NULL, ?, ?, ?, ?, 5, ?, ?)
    `)
      .bind(
        "stale-budget-claim",
        repository.id,
        token.id,
        DEFAULT_NOW - 60_000,
        DEFAULT_NOW - 1,
        DEFAULT_NOW - 30_000,
        DEFAULT_NOW - 1,
      )
      .run();

    const configured = bindings({
      CLEANUP_BATCH_LIMIT: "2",
      GC_BATCH_LIMIT: "1",
      GC_BACKLOG_LIMIT: "2",
      UPLOAD_WRITES_PER_REPOSITORY_WINDOW: "6",
      UPLOAD_WRITES_PER_TOKEN_WINDOW: "6",
    });
    const controller = scheduledController(DEFAULT_NOW);
    await scheduled(controller, configured, executionContext());
    expect(await count("sessions")).toBe(3);
    expect(await count("auth_failure_buckets")).toBe(2);
    expect(await count("rate_limit_buckets")).toBe(1);
    expect(await count("upload_budget_claims")).toBe(0);
    expect(await count("upload_budget_buckets")).toBe(0);

    await scheduled(controller, configured, executionContext());
    await scheduled(controller, configured, executionContext());
    expect(await count("sessions")).toBe(0);
    expect(await count("auth_failure_buckets")).toBe(0);
    expect(await count("rate_limit_buckets")).toBe(0);

    await scheduled(controller, configured, executionContext());
    expect(await count("sessions")).toBe(0);
    expect(await count("auth_failure_buckets")).toBe(0);
    expect(await count("rate_limit_buckets")).toBe(0);
  });

  it("counts bounded due backlog and emits a redacted over-budget diagnostic", async () => {
    const fixture = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
    let dueAt = DEFAULT_NOW;
    for (let index = 0; index < 3; index += 1) {
      const operation = await catalog.reserve(
        authorizedUpload(fixture, `com/acme/backlog/${index}/backlog-${index}.jar`),
      );
      await catalog.markUploading(operation.id, null);
      await catalog.markFailed(operation.id);
      dueAt = Math.max(dueAt, operation.expiresAt);
    }
    const gcCatalog = new D1GcCatalog(env.DB, { retiredGraceMs: 0 });
    expect(
      await gcCatalog.countGarbageBacklog({
        now: dueAt,
        maximum: 3,
      }),
    ).toBe(3);

    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await scheduled(
      scheduledController(dueAt),
      bindings({
        GC_BATCH_LIMIT: "1",
        GC_BACKLOG_LIMIT: "2",
        UPLOAD_WRITES_PER_REPOSITORY_WINDOW: "6",
        UPLOAD_WRITES_PER_TOKEN_WINDOW: "6",
      }),
      executionContext(),
    );

    const diagnostics = errors.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.includes('"event":"gc.backlog"'))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({
      errorCode: "GC_BACKLOG_LIMIT_EXCEEDED",
      backlogDue: 3,
      backlogLimit: 2,
    });
    expect(errors.mock.calls.flat().join(" ")).not.toContain("com/acme/backlog");
    expect(errors.mock.calls.flat().join(" ")).not.toContain(fixture.tokenId);
  });

  it("lets settlement win before cleanup without losing another reservation or quota", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const budget = uploadBudget(env.DB);
    const first = await claimBudget(
      budget,
      fixture.repositoryId,
      fixture.token.tokenId,
      80,
      BUDGET_NOW,
    );
    const second = await claimBudget(
      budget,
      fixture.repositoryId,
      fixture.token.tokenId,
      20,
      BUDGET_NOW + 100,
    );
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const maintenance = new D1MaintenanceStore(
      maintenanceDatabase(env.DB, {
        beforeBudgetClaimTransition: async () => {
          reached.resolve();
          await release.promise;
        },
      }),
    );

    const cleanup = maintenance.cleanup({ now: BUDGET_NOW + 1_000, limit: 50 });
    await reached.promise;
    await budget.settle(first, 10);
    release.resolve();
    expect((await cleanup).uploadBudgetClaims).toBe(0);

    expect(
      await env.DB.prepare(`
        SELECT bytes_used, bytes_reserved, writes_used
        FROM upload_budget_buckets
        WHERE scope_type = 'repository' AND scope_id = ?
      `)
        .bind(fixture.repositoryId)
        .first(),
    ).toEqual({ bytes_used: 10, bytes_reserved: 20, writes_used: 2 });
    expect(
      await env.DB.prepare("SELECT claim_id FROM upload_budget_claims ORDER BY claim_id").all(),
    ).toMatchObject({
      results: expect.arrayContaining([{ claim_id: first.claimId }, { claim_id: second.claimId }]),
    });

    const byteProbe = uploadBudget(env.DB);
    await expect(
      claimBudget(byteProbe, fixture.repositoryId, fixture.token.tokenId, 71, BUDGET_NOW + 1_001),
    ).rejects.toMatchObject({ code: "UPLOAD_REPOSITORY_BYTES_EXCEEDED" });

    const writeProbe = uploadBudget(env.DB, {
      repositoryWriteLimit: 2,
      tokenWriteLimit: 2,
    });
    await expect(
      claimBudget(writeProbe, fixture.repositoryId, fixture.token.tokenId, 1, BUDGET_NOW + 1_002),
    ).rejects.toMatchObject({ code: "UPLOAD_REPOSITORY_WRITES_EXCEEDED" });
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS count FROM upload_budget_claims").first(),
    ).toEqual({ count: 2 });
  });

  it("fences settlement after atomic cleanup and preserves the remaining reservation", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const budget = uploadBudget(env.DB);
    const first = await claimBudget(
      budget,
      fixture.repositoryId,
      fixture.token.tokenId,
      80,
      BUDGET_NOW,
    );
    const second = await claimBudget(
      budget,
      fixture.repositoryId,
      fixture.token.tokenId,
      20,
      BUDGET_NOW + 100,
    );
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const maintenance = new D1MaintenanceStore(
      maintenanceDatabase(env.DB, {
        afterBudgetClaimTransition: async () => {
          reached.resolve();
          await release.promise;
        },
      }),
    );

    const cleanup = maintenance.cleanup({ now: BUDGET_NOW + 1_000, limit: 50 });
    await reached.promise;
    const settlement = budget.settle(first, 10).then(
      () => ({ kind: "settled" as const }),
      (error: unknown) => ({ kind: "rejected" as const, error }),
    );
    const settlementResult = await within(settlement, "fenced settlement");
    release.resolve();
    await within(cleanup, "budget cleanup");

    expect(settlementResult.kind).toBe("rejected");
    expect(
      await env.DB.prepare(`
        SELECT bytes_used, bytes_reserved, writes_used
        FROM upload_budget_buckets
        WHERE scope_type = 'repository' AND scope_id = ?
      `)
        .bind(fixture.repositoryId)
        .first(),
    ).toEqual({ bytes_used: 0, bytes_reserved: 20, writes_used: 2 });
    expect(
      await env.DB.prepare("SELECT claim_id FROM upload_budget_claims ORDER BY claim_id").all(),
    ).toMatchObject({ results: [{ claim_id: second.claimId }] });

    const byteProbe = uploadBudget(env.DB);
    await expect(
      claimBudget(byteProbe, fixture.repositoryId, fixture.token.tokenId, 90, BUDGET_NOW + 1_001),
    ).rejects.toMatchObject({ code: "UPLOAD_REPOSITORY_BYTES_EXCEEDED" });

    const writeProbe = uploadBudget(env.DB, {
      repositoryWriteLimit: 2,
      tokenWriteLimit: 2,
    });
    await expect(
      claimBudget(writeProbe, fixture.repositoryId, fixture.token.tokenId, 1, BUDGET_NOW + 1_002),
    ).rejects.toMatchObject({ code: "UPLOAD_REPOSITORY_WRITES_EXCEEDED" });
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS count FROM upload_budget_claims").first(),
    ).toEqual({ count: 1 });
  });

  it("does not reclaim a budget claim while its upload operation can still settle", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const catalog = new D1Catalog(env.DB, { now: () => BUDGET_NOW });
    const input: AuthorizedUpload = {
      actorTokenId: fixture.token.tokenId,
      actorRole: fixture.tokenRole,
      repository: {
        id: fixture.repositoryId,
        slug: fixture.slug,
        visibility: "private",
        versionPolicy: "mixed",
        allowRedeploy: false,
        status: "active",
        revision: 1,
      },
      path: parseDecodedLogicalPath("com/acme/active/1.0/active-1.0.jar"),
      conditions: { ifMatch: null, createOnly: false },
    };
    const operation = await catalog.reserve(input);
    await catalog.markUploading(operation.id, null);
    const budget = uploadBudget(env.DB);
    const claim = await budget.claim({
      operationId: operation.id,
      repositoryId: fixture.repositoryId,
      tokenId: fixture.token.tokenId,
      reservedBytes: 80,
      now: BUDGET_NOW,
    });
    const maintenance = new D1MaintenanceStore(env.DB);

    expect(
      (await maintenance.cleanup({ now: BUDGET_NOW + 2_000, limit: 50 })).uploadBudgetClaims,
    ).toBe(0);
    expect(
      await env.DB.prepare("SELECT claim_id FROM upload_budget_claims WHERE claim_id = ?")
        .bind(claim.claimId)
        .first(),
    ).toEqual({ claim_id: claim.claimId });

    await budget.settle(claim, 10);
    expect(
      await env.DB.prepare(`
        SELECT bytes_used, bytes_reserved
        FROM upload_budget_buckets
        WHERE scope_type = 'repository' AND scope_id = ?
      `)
        .bind(fixture.repositoryId)
        .first(),
    ).toEqual({ bytes_used: 10, bytes_reserved: 0 });
  });

  it("removes settled budget rows only after their window expires", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const budget = uploadBudget(env.DB);
    const claim = await claimBudget(
      budget,
      fixture.repositoryId,
      fixture.token.tokenId,
      80,
      BUDGET_NOW,
    );
    await budget.settle(claim, 10);
    const windowMs = BUDGET_WINDOW_SECONDS * 1_000;
    const windowEnd = Math.floor(BUDGET_NOW / windowMs) * windowMs + windowMs;
    const maintenance = new D1MaintenanceStore(env.DB);

    expect((await maintenance.cleanup({ now: windowEnd - 1, limit: 50 })).uploadBudgetClaims).toBe(
      0,
    );
    expect(
      await env.DB.prepare("SELECT claim_id FROM upload_budget_claims WHERE claim_id = ?")
        .bind(claim.claimId)
        .first(),
    ).toEqual({ claim_id: claim.claimId });

    expect((await maintenance.cleanup({ now: windowEnd, limit: 50 })).uploadBudgetClaims).toBe(1);
    expect(
      await env.DB.prepare("SELECT claim_id FROM upload_budget_claims WHERE claim_id = ?")
        .bind(claim.claimId)
        .first(),
    ).toBeNull();
  });
});
