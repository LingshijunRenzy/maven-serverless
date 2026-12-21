import { env } from "cloudflare:workers";
import type { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";

import type { ApplicationBindings } from "../../../src/application/tokens";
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

describe("maven read-path storage counts", { concurrent: false }, () => {
  afterEach(cleanupMaven);

  it("drops the redundant R2 HEAD for complete Maven GETs and keeps conditional and range behavior", async () => {
    const fixture = await seedMaven({ visibility: "public", versionPolicy: "mixed" });
    const app = createApplication();
    const path = "com/acme/perf/1.0/perf-1.0.jar";
    const bytes = new TextEncoder().encode("0123456789abcdef");
    const upload = await app.request(
      `${origin}/maven/${fixture.slug}/${path}`,
      {
        method: "PUT",
        headers: { Authorization: `Bearer ${fixture.token.tokenId}.${fixture.token.secret}` },
        body: bytes,
      },
      env,
    );
    expect(upload.status).toBe(201);
    const digest = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    const etag = `"${digest}"`;
    const url = `${origin}/maven/${fixture.slug}/${path}`;
    const counting = createCountingStorage(env);

    const full = await countedRequest(app, url, {}, counting);
    expect(full.response.status).toBe(200);
    expect(full.response.headers.get("ETag")).toBe(etag);
    expect(new Uint8Array(await full.response.arrayBuffer())).toEqual(bytes);
    expect(full.counts).toMatchObject({ d1Calls: 2, d1Sql: 2, r2Head: 0, r2Get: 1 });

    const head = await countedRequest(app, url, { method: "HEAD" }, counting);
    expect(head.response.status).toBe(200);
    expect(await head.response.text()).toBe("");
    expect(head.counts).toMatchObject({ d1Calls: 2, r2Head: 1, r2Get: 0 });

    const notModified = await countedRequest(
      app,
      url,
      { headers: { "If-None-Match": etag } },
      counting,
    );
    expect(notModified.response.status).toBe(304);
    expect(notModified.counts).toMatchObject({ d1Calls: 2, r2Head: 1, r2Get: 0 });

    const preconditionFailed = await countedRequest(
      app,
      url,
      { headers: { "If-Match": `"${"f".repeat(64)}"` } },
      counting,
    );
    expect(preconditionFailed.response.status).toBe(412);
    expect(preconditionFailed.counts).toMatchObject({ d1Calls: 2, r2Head: 0, r2Get: 0 });

    const range = await countedRequest(app, url, { headers: { Range: "bytes=0-3" } }, counting);
    expect(range.response.status).toBe(206);
    expect(new TextDecoder().decode(await range.response.arrayBuffer())).toBe("0123");
    expect(range.counts).toMatchObject({ d1Calls: 2, r2Head: 2, r2Get: 1 });

    const unsatisfiable = await countedRequest(
      app,
      url,
      { headers: { Range: "bytes=99-" } },
      counting,
    );
    expect(unsatisfiable.response.status).toBe(416);
    expect(unsatisfiable.counts).toMatchObject({ d1Calls: 2, r2Head: 1, r2Get: 0 });

    const ifRangeMiss = await countedRequest(
      app,
      url,
      { headers: { Range: "bytes=0-1", "If-Range": `"${"f".repeat(64)}"` } },
      counting,
    );
    expect(ifRangeMiss.response.status).toBe(200);
    expect(new TextDecoder().decode(await ifRangeMiss.response.arrayBuffer())).toBe(
      "0123456789abcdef",
    );
    expect(ifRangeMiss.counts).toMatchObject({ d1Calls: 2, r2Head: 0, r2Get: 1 });

    const pointer = await env.DB.prepare(
      "SELECT object_key FROM files WHERE repository_id = ? AND path = ?",
    )
      .bind(fixture.repositoryId, path)
      .first<{ object_key: string }>();
    expect(pointer).not.toBeNull();
    const objectKey = pointer?.object_key ?? "";

    await env.R2_ARTIFACTS.delete(objectKey);
    const missing = await countedRequest(app, url, {}, counting);
    expect(missing.response.status).toBe(503);
    expect(await missing.response.text()).toContain("R2_OBJECT_MISSING");
    expect(missing.counts).toMatchObject({ d1Calls: 2, r2Head: 0, r2Get: 1 });

    const missingUnsatisfiable = await countedRequest(
      app,
      url,
      { headers: { Range: "bytes=99-" } },
      counting,
    );
    expect(missingUnsatisfiable.response.status).toBe(503);
    expect(await missingUnsatisfiable.response.text()).toContain("R2_OBJECT_MISSING");
    expect(missingUnsatisfiable.counts).toMatchObject({ d1Calls: 2, r2Head: 1, r2Get: 0 });

    await env.R2_ARTIFACTS.put(objectKey, new TextEncoder().encode("short"));
    const inconsistent = await countedRequest(app, url, {}, counting);
    expect(inconsistent.response.status).toBe(503);
    expect(await inconsistent.response.text()).toContain("R2_OBJECT_INCONSISTENT");
    expect(inconsistent.counts).toMatchObject({ d1Calls: 2, r2Head: 0, r2Get: 1 });
  });
});
