import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";

import { D1Repositories } from "../../../src/adapters/d1/repositories";
import {
  RepositoryManagementService,
  type RepositoryRecord,
} from "../../../src/application/repositories";
import type { ApplicationBindings, Principal } from "../../../src/application/tokens";
import { createRepositoryApi } from "../../../src/http/api/repositories";
import { cleanupCatalog } from "../d1/fixtures";

const NOW = 1_800_000_000_000;
const ADMIN_TOKEN_ID = "t_AQIDBAUGBwgJCgsM";
const origin = "http://127.0.0.1:8787";

interface TokenFixture {
  readonly principal: Principal;
  readonly tokenId: string;
}

function randomTokenId(): string {
  return `t_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
}

async function insertToken(role: "admin" | "service"): Promise<TokenFixture> {
  const tokenId = role === "admin" ? ADMIN_TOKEN_ID : randomTokenId();
  await env.DB.prepare(`
    INSERT INTO tokens (
      id, label, secret_hash, role, expires_at, revoked_at, created_at
    ) VALUES (?, ?, ?, ?, ?, NULL, ?)
  `)
    .bind(
      tokenId,
      `${role} fixture`,
      (role === "admin" ? "a" : "b").repeat(64),
      role,
      NOW + 86_400_000,
      NOW - 1_000,
    )
    .run();
  return {
    principal: { kind: role, tokenId, role },
    tokenId,
  };
}

async function grantRead(tokenId: string, repositoryId: string): Promise<void> {
  await env.DB.prepare(`
    INSERT INTO grants (token_id, repository_id, prefix, capability, created_at)
    VALUES (?, ?, '', 'read', ?)
  `)
    .bind(tokenId, repositoryId, NOW - 1_000)
    .run();
}

function createApp(principal: Principal): Hono<{ Bindings: ApplicationBindings }> {
  const service = new RepositoryManagementService(new D1Repositories(env.DB), {
    now: () => NOW,
  });
  const app = new Hono<{ Bindings: ApplicationBindings }>();
  app.route(
    "/api/v1/repositories",
    createRepositoryApi({
      service,
      resolvePrincipal: () => principal,
    }),
  );
  return app;
}

async function jsonRequest(
  app: Hono<{ Bindings: ApplicationBindings }>,
  method: "POST" | "PATCH",
  path: string,
  body: unknown,
  headers: HeadersInit = {},
): Promise<Response> {
  return app.request(
    `${origin}${path}`,
    {
      method,
      headers: {
        "Content-Type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
    },
    env,
  );
}

async function bodyJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

async function createRepository(
  app: Hono<{ Bindings: ApplicationBindings }>,
  slug: string,
  visibility?: "public" | "private",
): Promise<RepositoryRecord> {
  const response = await jsonRequest(app, "POST", "/api/v1/repositories", {
    slug,
    displayName: slug,
    ...(visibility === undefined ? {} : { visibility }),
    versionPolicy: "release",
    allowRedeploy: false,
  });
  expect(response.status, await response.clone().text()).toBe(201);
  return bodyJson<RepositoryRecord>(response);
}

async function countRows(table: "audit_events" | "transaction_guards"): Promise<number> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS count FROM ${table}`).first<{
    count: number;
  }>();
  return row?.count ?? 0;
}

async function responseWithinDeadline(
  response: Response | Promise<Response>,
  label: string,
): Promise<Response> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(response),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} exceeded the fixed response deadline`));
        }, 250);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function expectNoRepositoryMutation(): Promise<void> {
  const repositoryCount = await env.DB.prepare("SELECT COUNT(*) AS count FROM repositories").first<{
    count: number;
  }>();
  expect(repositoryCount?.count).toBe(0);
  expect(await countRows("audit_events")).toBe(0);
  expect(await countRows("transaction_guards")).toBe(0);
}

describe("repository management API and D1 adapter", () => {
  beforeEach(async () => {
    await cleanupCatalog();
  });

  it("projects visible repositories before pagination and hides inactive status from users", async () => {
    const admin = await insertToken("admin");
    const service = await insertToken("service");
    const adminApp = createApp(admin.principal);
    const serviceApp = createApp(service.principal);
    const anonymous = { kind: "anonymous", tokenId: null, role: null } as const;
    const anonymousApp = createApp(anonymous);

    const alpha = await createRepository(adminApp, "alpha", "public");
    const beta = await createRepository(adminApp, "beta", "private");
    const hidden = await createRepository(adminApp, "hidden", "private");
    await grantRead(service.tokenId, beta.id);

    const disabledResponse = await jsonRequest(
      adminApp,
      "PATCH",
      `/api/v1/repositories/${hidden.id}`,
      { status: "disabled" },
      { "If-Match": '"repo-r1"' },
    );
    expect(disabledResponse.status).toBe(200);

    const anonymousFirst = await anonymousApp.request(`${origin}/api/v1/repositories?limit=1`);
    expect(anonymousFirst.status).toBe(200);
    const anonymousPage = await bodyJson<{
      items: readonly RepositoryRecord[];
      nextCursor: string | null;
    }>(anonymousFirst);
    expect(anonymousPage.items.map((item) => item.slug)).toEqual(["alpha"]);
    expect(anonymousPage.nextCursor).toBeNull();

    const serviceResponse = await serviceApp.request(`${origin}/api/v1/repositories?limit=50`);
    expect(serviceResponse.status).toBe(200);
    const servicePage = await bodyJson<{
      items: readonly RepositoryRecord[];
    }>(serviceResponse);
    expect(servicePage.items.map((item) => item.slug)).toEqual(["alpha", "beta"]);
    expect(JSON.stringify(servicePage)).not.toContain("hidden");

    const forbidden = await serviceApp.request(
      `${origin}/api/v1/repositories?includeInactive=true`,
    );
    expect(forbidden.status).toBe(403);
    expect(await forbidden.text()).not.toContain("hidden");

    const adminPageResponse = await adminApp.request(
      `${origin}/api/v1/repositories?includeInactive=true`,
    );
    expect(adminPageResponse.status).toBe(200);
    const adminPage = await bodyJson<{
      items: readonly RepositoryRecord[];
    }>(adminPageResponse);
    expect(adminPage.items.map((item) => `${item.slug}:${item.status}`)).toEqual([
      "alpha:active",
      "beta:active",
      "hidden:disabled",
    ]);
    expect(alpha.visibility).toBe("public");
  });

  it("creates private repositories atomically with a root directory and audit, rejecting duplicate slug", async () => {
    const admin = await insertToken("admin");
    const service = await insertToken("service");
    const adminApp = createApp(admin.principal);
    const serviceApp = createApp(service.principal);

    const created = await createRepository(adminApp, "releases");
    expect(created).toMatchObject({
      slug: "releases",
      visibility: "private",
      status: "active",
      revision: 1,
    });
    const root = await env.DB.prepare(`
      SELECT path, parent_path, name
      FROM directories
      WHERE repository_id = ?
    `)
      .bind(created.id)
      .first<{ path: string; parent_path: string | null; name: string }>();
    expect(root).toEqual({ path: "", parent_path: null, name: "" });
    expect(await countRows("audit_events")).toBe(1);
    expect(await countRows("transaction_guards")).toBe(0);

    const duplicate = await jsonRequest(adminApp, "POST", "/api/v1/repositories", {
      slug: "releases",
      displayName: "Duplicate",
      visibility: "private",
      versionPolicy: "release",
      allowRedeploy: false,
    });
    expect(duplicate.status).toBe(409);
    expect(await countRows("audit_events")).toBe(1);
    expect(await countRows("transaction_guards")).toBe(0);

    const invalidIdentity = await jsonRequest(adminApp, "POST", "/api/v1/repositories", {
      id: created.id,
      slug: "another",
      displayName: "Another",
      versionPolicy: "release",
      allowRedeploy: false,
    });
    expect(invalidIdentity.status).toBe(400);

    const forbidden = await jsonRequest(serviceApp, "POST", "/api/v1/repositories", {
      slug: "forbidden",
      displayName: "Forbidden",
      versionPolicy: "release",
      allowRedeploy: false,
    });
    expect(forbidden.status).toBe(403);

    await env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE id = ?")
      .bind(NOW, ADMIN_TOKEN_ID)
      .run();
    const staleIdentity = await jsonRequest(adminApp, "POST", "/api/v1/repositories", {
      slug: "revoked",
      displayName: "Revoked",
      versionPolicy: "release",
      allowRedeploy: false,
    });
    expect(staleIdentity.status).toBe(403);
    const repositoryCount = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM repositories",
    ).first<{ count: number }>();
    expect(repositoryCount?.count).toBe(1);
    expect(await countRows("audit_events")).toBe(1);
    expect(await countRows("transaction_guards")).toBe(0);
  });

  it("applies revision If-Match semantics and updates only editable fields", async () => {
    const admin = await insertToken("admin");
    const app = createApp(admin.principal);
    const created = await createRepository(app, "releases");

    const missing = await jsonRequest(app, "PATCH", `/api/v1/repositories/${created.id}`, {
      displayName: "Stable",
    });
    expect(missing.status).toBe(428);

    const stale = await jsonRequest(
      app,
      "PATCH",
      `/api/v1/repositories/${created.id}`,
      { displayName: "Stable" },
      { "If-Match": '"repo-r2"' },
    );
    expect(stale.status).toBe(412);

    const immutable = await jsonRequest(
      app,
      "PATCH",
      `/api/v1/repositories/${created.id}`,
      { slug: "renamed" },
      { "If-Match": '"repo-r1"' },
    );
    expect(immutable.status).toBe(400);

    const updatedResponse = await jsonRequest(
      app,
      "PATCH",
      `/api/v1/repositories/${created.id}`,
      {
        displayName: "Stable",
        visibility: "public",
        versionPolicy: "mixed",
        allowRedeploy: true,
        status: "disabled",
      },
      { "If-Match": '"repo-r1"' },
    );
    expect(updatedResponse.status).toBe(200);
    expect(updatedResponse.headers.get("ETag")).toBe('"repo-r2"');
    const updated = await bodyJson<RepositoryRecord>(updatedResponse);
    expect(updated).toMatchObject({
      id: created.id,
      slug: "releases",
      displayName: "Stable",
      visibility: "public",
      versionPolicy: "mixed",
      allowRedeploy: true,
      status: "disabled",
      revision: 2,
    });

    const nowStale = await jsonRequest(
      app,
      "PATCH",
      `/api/v1/repositories/${created.id}`,
      { displayName: "Lost" },
      { "If-Match": '"repo-r1"' },
    );
    expect(nowStale.status).toBe(412);

    const row = await env.DB.prepare(`
      SELECT id, slug, display_name, revision
      FROM repositories
      WHERE id = ?
    `)
      .bind(created.id)
      .first<{ id: string; slug: string; display_name: string; revision: number }>();
    expect(row).toEqual({
      id: created.id,
      slug: "releases",
      display_name: "Stable",
      revision: 2,
    });
    expect(await countRows("audit_events")).toBe(2);
    expect(await countRows("transaction_guards")).toBe(0);
  });

  it("returns a stable size error without waiting for a hostile cancel promise", async () => {
    const admin = await insertToken("admin");
    const app = createApp(admin.principal);
    let cancelCalls = 0;
    const oversizedSource = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(16_385).fill(0x20));
      },
      cancel() {
        cancelCalls += 1;
        return new Promise<void>(() => undefined);
      },
    });

    const oversized = await responseWithinDeadline(
      app.request(
        `${origin}/api/v1/repositories`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: oversizedSource,
        },
        env,
      ),
      "oversized body",
    );
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toMatchObject({
      error: { code: "BODY_TOO_LARGE" },
    });
    expect(cancelCalls).toBe(1);
    expect(oversizedSource.locked).toBe(false);
    await expectNoRepositoryMutation();
  });

  it("returns a stable invalid-body error without waiting for a pending reader cancellation", async () => {
    const admin = await insertToken("admin");
    const app = createApp(admin.principal);
    let cancelCalls = 0;
    let lockReleased = false;
    const reader = {
      read: async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
        throw new Error("client disconnected");
      },
      cancel: (): Promise<void> => {
        cancelCalls += 1;
        return new Promise<void>(() => undefined);
      },
      releaseLock: (): void => {
        lockReleased = true;
      },
      closed: new Promise<void>(() => undefined),
    } as unknown as ReadableStreamDefaultReader<Uint8Array>;
    const disconnectedSource = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });
    Object.defineProperty(disconnectedSource, "getReader", {
      value: () => reader,
    });

    const disconnected = await responseWithinDeadline(
      app.request(
        `${origin}/api/v1/repositories`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: disconnectedSource,
        },
        env,
      ),
      "reader failure",
    );
    expect(disconnected.status).toBe(400);
    expect(await disconnected.json()).toMatchObject({
      error: { code: "INVALID_INPUT" },
    });
    expect(cancelCalls).toBe(1);
    expect(lockReleased).toBe(true);
    await expectNoRepositoryMutation();
  });

  it("returns 404 instead of leaking inaccessible or inactive repository names", async () => {
    const admin = await insertToken("admin");
    const service = await insertToken("service");
    const adminApp = createApp(admin.principal);
    const serviceApp = createApp(service.principal);
    const anonymous = { kind: "anonymous", tokenId: null, role: null } as const;
    const anonymousApp = createApp(anonymous);

    const privateRepository = await createRepository(adminApp, "private-repo");
    const publicRepository = await createRepository(adminApp, "public-repo", "public");

    expect(
      (await serviceApp.request(`${origin}/api/v1/repositories/${privateRepository.id}`)).status,
    ).toBe(404);

    await grantRead(service.tokenId, privateRepository.id);
    const visibleService = await serviceApp.request(
      `${origin}/api/v1/repositories/${privateRepository.id}`,
    );
    expect(visibleService.status).toBe(200);
    expect((await bodyJson<RepositoryRecord>(visibleService)).slug).toBe("private-repo");

    expect(
      (await anonymousApp.request(`${origin}/api/v1/repositories/${publicRepository.id}`)).status,
    ).toBe(200);
    expect(
      (await anonymousApp.request(`${origin}/api/v1/repositories/${privateRepository.id}`)).status,
    ).toBe(404);

    const archived = await jsonRequest(
      adminApp,
      "PATCH",
      `/api/v1/repositories/${publicRepository.id}`,
      { status: "archived" },
      { "If-Match": '"repo-r1"' },
    );
    expect(archived.status).toBe(200);
    expect(
      (await adminApp.request(`${origin}/api/v1/repositories/${publicRepository.id}`)).status,
    ).toBe(200);
    const hidden = await anonymousApp.request(
      `${origin}/api/v1/repositories/${publicRepository.id}`,
    );
    expect(hidden.status).toBe(404);
    expect(await hidden.text()).not.toContain("public-repo");
  });

  it("allows only one concurrent PATCH for the same revision", async () => {
    const admin = await insertToken("admin");
    const app = createApp(admin.principal);
    const created = await createRepository(app, "concurrent");

    const responses = await Promise.all([
      jsonRequest(
        app,
        "PATCH",
        `/api/v1/repositories/${created.id}`,
        { status: "disabled" },
        { "If-Match": '"repo-r1"' },
      ),
      jsonRequest(
        app,
        "PATCH",
        `/api/v1/repositories/${created.id}`,
        { displayName: "Racing update" },
        { "If-Match": '"repo-r1"' },
      ),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 412]);

    const row = await env.DB.prepare(`
      SELECT display_name, status, revision
      FROM repositories
      WHERE id = ?
    `)
      .bind(created.id)
      .first<{ display_name: string; status: string; revision: number }>();
    expect(row?.revision).toBe(2);
    expect(
      (row?.status === "disabled" && row.display_name === "concurrent") ||
        (row?.status === "active" && row.display_name === "Racing update"),
    ).toBe(true);
    expect(await countRows("audit_events")).toBe(2);
    expect(await countRows("transaction_guards")).toBe(0);
  });

  it("pages visible repositories with a stable opaque cursor and no duplicate rows", async () => {
    const admin = await insertToken("admin");
    const app = createApp(admin.principal);
    const anonymous = { kind: "anonymous", tokenId: null, role: null } as const;
    const anonymousApp = createApp(anonymous);

    for (const slug of ["bravo", "alpha", "charlie"]) {
      await createRepository(app, slug, "public");
    }
    await createRepository(app, "secret", "private");

    const firstResponse = await anonymousApp.request(`${origin}/api/v1/repositories?limit=2`);
    expect(firstResponse.status).toBe(200);
    const first = await bodyJson<{
      items: readonly RepositoryRecord[];
      nextCursor: string | null;
    }>(firstResponse);
    expect(first.items.map((item) => item.slug)).toEqual(["alpha", "bravo"]);
    expect(first.nextCursor).not.toBeNull();

    const secondResponse = await anonymousApp.request(
      `${origin}/api/v1/repositories?limit=2&cursor=${encodeURIComponent(first.nextCursor ?? "")}`,
    );
    expect(secondResponse.status).toBe(200);
    const second = await bodyJson<{
      items: readonly RepositoryRecord[];
      nextCursor: string | null;
    }>(secondResponse);
    expect(second.items.map((item) => item.slug)).toEqual(["charlie"]);
    expect(second.nextCursor).toBeNull();
    expect(JSON.stringify([...first.items, ...second.items])).not.toContain("secret");

    const tampered = await anonymousApp.request(
      `${origin}/api/v1/repositories?limit=2&cursor=not-a-valid-cursor`,
    );
    expect(tampered.status, "tampered cursor").toBe(400);

    const validCursor = first.nextCursor ?? "";
    const replacement = validCursor.startsWith("A") ? "B" : "A";
    const forgedCursor = `${replacement}${validCursor.slice(1)}`;
    const forged = await anonymousApp.request(
      `${origin}/api/v1/repositories?limit=2&cursor=${encodeURIComponent(forgedCursor)}`,
    );
    expect(forged.status, "forged cursor").toBe(400);
  });
});
