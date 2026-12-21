import { env } from "cloudflare:workers";
import type { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";

import type { ApplicationBindings } from "../../../src/application/tokens";
import { createTokenMaterial } from "../../../src/application/tokens";
import { createApplication } from "../../../src/index";
import { cleanupMaven, seedMaven } from "../maven/helpers";
import { createCountingStorage, type StorageCounts } from "./storage-counters";

const origin = "https://maven.test";

async function countedRequest(
  app: Hono<{ Bindings: ApplicationBindings }>,
  url: string,
  init: RequestInit,
  counting: ReturnType<typeof createCountingStorage>,
): Promise<{
  readonly response: Response;
  readonly counts: StorageCounts;
  readonly sql: readonly string[];
}> {
  counting.reset();
  const response = await app.request(url, init, counting.bindings);
  return { response, counts: counting.counts(), sql: [...counting.sql] };
}

async function seedPublicRepositories(count: number, names: readonly string[]): Promise<void> {
  const now = 1_800_000_000_000;
  const statements: D1PreparedStatement[] = [];
  names.forEach((slug, index) => {
    const id = `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
    statements.push(
      env.DB.prepare(`
        INSERT INTO repositories (
          id, slug, display_name, visibility, version_policy, allow_redeploy,
          status, revision, created_at, updated_at
        ) VALUES (?, ?, ?, 'public', 'mixed', 0, 'active', 1, ?, ?)
      `).bind(id, slug, slug, now, now),
      env.DB.prepare(`
        INSERT INTO directories (repository_id, path, parent_path, name, created_at)
        VALUES (?, '', NULL, '', ?)
      `).bind(id, now),
    );
  });
  for (let index = count; index > 0; index -= 50) {
    await env.DB.batch(statements.splice(0, Math.min(index, 50) * 2));
  }
  await env.DB.prepare(`
    INSERT INTO cursor_signing_keys (id, key, created_at)
    VALUES (1, ?, ?)
    ON CONFLICT(id) DO NOTHING
  `)
    .bind(new Uint8Array(32).fill(7), now)
    .run();
}

function repositorySlugs(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `perf-repo-${String(index).padStart(3, "0")}`);
}

describe("read-path storage counts", { concurrent: false }, () => {
  afterEach(cleanupMaven);

  it("removes one serial D1 lookup from anonymous browse pages while keeping R2 at zero", async () => {
    const fixture = await seedMaven({ visibility: "public", versionPolicy: "mixed" });
    const app = createApplication();
    const filePath = "com/acme/demo/1.0.0/demo-1.0.0.jar";
    const uploaded = await app.request(
      `${origin}/maven/${fixture.slug}/${filePath}`,
      {
        method: "PUT",
        headers: { Authorization: `Bearer ${fixture.token.tokenId}.${fixture.token.secret}` },
        body: new TextEncoder().encode("browse count fixture"),
      },
      env,
    );
    expect(uploaded.status).toBe(201);

    const counting = createCountingStorage(env);

    const root = await countedRequest(app, `${origin}/browse/${fixture.slug}/`, {}, counting);
    expect(root.response.status).toBe(200);
    expect(root.counts).toMatchObject({ d1Calls: 2, d1Sql: 2, d1Exec: 0, r2Head: 0, r2Get: 0 });
    expect(await root.response.text()).toContain(fixture.slug);

    const directory = await countedRequest(
      app,
      `${origin}/browse/${fixture.slug}/com/acme/`,
      {},
      counting,
    );
    expect(directory.response.status).toBe(200);
    expect(directory.counts).toMatchObject({ d1Calls: 3, d1Sql: 3, r2Head: 0, r2Get: 0 });
    expect(await directory.response.text()).toContain("demo");

    const file = await countedRequest(
      app,
      `${origin}/browse/${fixture.slug}/${filePath}`,
      {},
      counting,
    );
    expect(file.response.status).toBe(200);
    expect(file.counts).toMatchObject({ d1Calls: 2, d1Sql: 2, r2Head: 0, r2Get: 0 });
    expect(await file.response.text()).toContain("demo-1.0.0.jar");
  });

  it("reuses the sidebar page and uses at most one slug point lookup outside it", async () => {
    const slugs = repositorySlugs(125);
    await seedPublicRepositories(125, slugs);
    const app = createApplication();
    const counting = createCountingStorage(env);

    const inSidebar = await countedRequest(app, `${origin}/browse/perf-repo-000/`, {}, counting);
    expect(inSidebar.response.status).toBe(200);
    expect(inSidebar.sql.some((query) => query.includes("WHERE slug = ?"))).toBe(false);
    expect(inSidebar.sql.some((query) => query.includes("slug COLLATE BINARY > ?"))).toBe(false);
    expect(inSidebar.sql.some((query) => query.includes("LIMIT 101"))).toBe(false);
    expect(await inSidebar.response.text()).toContain("perf-repo-000");

    const outsideSidebar = await countedRequest(
      app,
      `${origin}/browse/perf-repo-101/`,
      {},
      counting,
    );
    expect(outsideSidebar.response.status).toBe(200);
    expect(outsideSidebar.sql.filter((query) => query.includes("WHERE slug = ?"))).toHaveLength(1);
    expect(outsideSidebar.sql.some((query) => query.includes("slug COLLATE BINARY > ?"))).toBe(
      false,
    );
    expect(outsideSidebar.sql.some((query) => query.includes("LIMIT 101"))).toBe(false);
    expect(outsideSidebar.counts.r2Head).toBe(0);
    expect(outsideSidebar.counts.r2Get).toBe(0);
    const html = await outsideSidebar.response.text();
    expect(html).toContain("perf-repo-101");
    expect(html).toContain("perf-repo-000");

    const missing = await countedRequest(app, `${origin}/browse/perf-missing/`, {}, counting);
    expect(missing.response.status).toBe(404);
    expect(missing.sql.filter((query) => query.includes("WHERE slug = ?"))).toHaveLength(1);
    expect(await missing.response.text()).not.toContain("perf-repo-101");
  });

  it("keeps visibility, status, and grant predicates on slug point lookups", async () => {
    await seedPublicRepositories(60, repositorySlugs(60));
    const now = 1_800_000_000_000;
    const definitions = [
      { slug: "perf-z-private", visibility: "private", status: "active" },
      { slug: "perf-z-disabled", visibility: "public", status: "disabled" },
      { slug: "perf-z-archived", visibility: "public", status: "archived" },
      { slug: "perf-z-granted", visibility: "private", status: "active" },
    ] as const;
    const ids = new Map<string, string>();
    for (const [index, definition] of definitions.entries()) {
      const id = `00000000-0000-4000-9000-${String(index + 1).padStart(12, "0")}`;
      ids.set(definition.slug, id);
      await env.DB.batch([
        env.DB.prepare(`
          INSERT INTO repositories (
            id, slug, display_name, visibility, version_policy, allow_redeploy,
            status, revision, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 'mixed', 0, ?, 1, ?, ?)
        `).bind(
          id,
          definition.slug,
          definition.slug,
          definition.visibility,
          definition.status,
          now,
          now,
        ),
        env.DB.prepare(`
          INSERT INTO directories (repository_id, path, parent_path, name, created_at)
          VALUES (?, '', NULL, '', ?)
        `).bind(id, now),
      ]);
    }
    const admin = await createTokenMaterial();
    const reader = await createTokenMaterial();
    const outsider = await createTokenMaterial();
    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO tokens (id, label, secret_hash, role, expires_at, revoked_at, created_at)
        VALUES (?, 'perf admin', ?, 'admin', ?, NULL, ?)
      `).bind(admin.tokenId, admin.secretHash, now + 3_600_000, now),
      env.DB.prepare(`
        INSERT INTO tokens (id, label, secret_hash, role, expires_at, revoked_at, created_at)
        VALUES (?, 'perf reader', ?, 'service', ?, NULL, ?)
      `).bind(reader.tokenId, reader.secretHash, now + 3_600_000, now),
      env.DB.prepare(`
        INSERT INTO tokens (id, label, secret_hash, role, expires_at, revoked_at, created_at)
        VALUES (?, 'perf outsider', ?, 'service', ?, NULL, ?)
      `).bind(outsider.tokenId, outsider.secretHash, now + 3_600_000, now),
      env.DB.prepare(`
        INSERT INTO grants (token_id, repository_id, prefix, capability, created_at)
        VALUES (?, ?, 'com/acme', 'read', ?)
      `).bind(reader.tokenId, ids.get("perf-z-granted"), now),
    ]);
    const app = createApplication();
    const counting = createCountingStorage(env);
    const auth = (token: { tokenId: string; secret: string }) => ({
      Authorization: `Bearer ${token.tokenId}.${token.secret}`,
    });

    for (const slug of ["perf-z-private", "perf-z-disabled", "perf-z-archived", "perf-z-granted"]) {
      const anonymous = await countedRequest(app, `${origin}/browse/${slug}/`, {}, counting);
      expect(anonymous.response.status, `${slug} anonymous`).toBe(404);
      expect(await anonymous.response.text()).not.toContain(slug);
    }

    const adminPrivate = await countedRequest(
      app,
      `${origin}/browse/perf-z-private/`,
      { headers: auth(admin) },
      counting,
    );
    expect(adminPrivate.response.status).toBe(200);
    expect(adminPrivate.sql.filter((query) => query.includes("WHERE slug = ?"))).toHaveLength(1);

    for (const slug of ["perf-z-disabled", "perf-z-archived"]) {
      const adminInactive = await countedRequest(
        app,
        `${origin}/browse/${slug}/`,
        { headers: auth(admin) },
        counting,
      );
      expect(adminInactive.response.status, `${slug} admin`).toBe(404);
    }

    const granted = await countedRequest(
      app,
      `${origin}/browse/perf-z-granted/`,
      { headers: auth(reader) },
      counting,
    );
    expect(granted.response.status).toBe(200);

    const ungranted = await countedRequest(
      app,
      `${origin}/browse/perf-z-granted/`,
      { headers: auth(outsider) },
      counting,
    );
    expect(ungranted.response.status).toBe(404);
  });
});
