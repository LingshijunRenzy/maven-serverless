import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

import { D1Catalog } from "../../../src/adapters/d1/catalog";
import { R2ArtifactStore } from "../../../src/adapters/r2/store";
import type { ApplicationBindings } from "../../../src/application/tokens";
import { parseDecodedLogicalPath } from "../../../src/domain/path";
import type { AuthorizedUpload } from "../../../src/domain/publication";
import { createApplication } from "../../../src/index";
import {
  addMavenToken,
  authorization,
  cleanupMaven,
  mavenRequest,
  seedMaven,
  uploadBytes,
} from "../maven/helpers";

const TRANSACTION_NOW_MS_SQL = "CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER)";
const EXPIRY_DELAY_MS = 1_000;
const encoder = new TextEncoder();

function gatedDatabase(database: D1Database, beforeVersionPolicy: () => Promise<void>): D1Database {
  let armed = true;
  const wrapStatement = (statement: D1PreparedStatement, sql: string): D1PreparedStatement =>
    new Proxy(statement, {
      get(target, property) {
        if (property === "bind") {
          return (...values: unknown[]) => wrapStatement(target.bind(...values), sql);
        }
        if (
          property === "first" &&
          sql.includes("SELECT version_policy FROM repositories") &&
          armed
        ) {
          return async (columnName?: string) => {
            armed = false;
            await beforeVersionPolicy();
            return columnName === undefined ? target.first() : target.first(columnName);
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

async function databaseNow(): Promise<number> {
  const row = await env.DB.prepare(`SELECT ${TRANSACTION_NOW_MS_SQL} AS now_ms`).first<{
    now_ms: number;
  }>();
  if (row === null || !Number.isSafeInteger(row.now_ms)) {
    throw new Error("D1 did not return an integer millisecond clock");
  }
  return row.now_ms;
}

async function waitUntilDatabaseTimeAtLeast(target: number): Promise<void> {
  while ((await databaseNow()) < target) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

describe("permanent SR security regressions", { concurrent: false }, () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanupMaven();
  });

  it("SEC-SR-01 keeps required ancestor directories but hides ungranted file metadata", async () => {
    const owner = await seedMaven({ visibility: "private" });
    const app = createApplication();
    const path = "com/secret/private/1.0/private-1.0.jar";
    const bytes = encoder.encode("private ancestor metadata canary");
    expect((await uploadBytes(app, owner, path, bytes)).status).toBe(201);

    const narrower = await addMavenToken(owner.repositoryId, {
      capabilities: ["read"],
      grantPrefix: `${path}/future-child`,
    });
    const headers = { Authorization: `Bearer ${narrower.tokenId}.${narrower.secret}` };

    const direct = await mavenRequest(app, owner, path, { headers });
    expect(direct.status).toBe(403);
    await direct.arrayBuffer();

    const file = await app.request(
      `https://maven.test/api/v1/repositories/${owner.repositoryId}/files?path=${encodeURIComponent(path)}`,
      { headers },
      env,
    );
    expect(file.status).toBe(404);
    await file.arrayBuffer();

    const ancestor = await app.request(
      `https://maven.test/api/v1/repositories/${owner.repositoryId}/entries?prefix=com%2Fsecret%2Fprivate`,
      { headers },
      env,
    );
    expect(ancestor.status).toBe(200);
    expect(await ancestor.json()).toEqual({
      items: [
        {
          kind: "directory",
          name: "1.0",
          path: "com/secret/private/1.0",
          etag: expect.stringMatching(/^"dir-r[1-9][0-9]*-[0-9]+"$/u),
          updatedAt: expect.any(Number),
        },
      ],
      nextCursor: null,
    });

    const parent = await app.request(
      `https://maven.test/api/v1/repositories/${owner.repositoryId}/entries?prefix=com%2Fsecret%2Fprivate%2F1.0`,
      { headers },
      env,
    );
    const parentBody = await parent.text();
    expect(parent.status).toBe(200);
    expect(JSON.parse(parentBody)).toEqual({ items: [], nextCursor: null });
    expect(parentBody).not.toContain("private-1.0.jar");
    expect(parentBody).not.toContain("etag");
    expect(parentBody).not.toContain("size");
  });

  it("SEC-SR-02 checks token expiry using D1 transaction time after policy lookup", async () => {
    const initialNow = await databaseNow();
    const tokenExpiresAt = initialNow + EXPIRY_DELAY_MS;
    const fixture = await seedMaven({
      tokenRole: "service",
      capabilities: ["read", "deploy"],
      expiresAt: tokenExpiresAt,
    });
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const catalog = new D1Catalog(
      gatedDatabase(env.DB, async () => {
        reached.resolve();
        await release.promise;
      }),
      { now: () => initialNow },
    );
    const path = parseDecodedLogicalPath("com/security/expiry/1.0/expiry-1.0.jar");
    const input: AuthorizedUpload = {
      actorTokenId: fixture.token.tokenId,
      actorRole: "service",
      repository: {
        id: fixture.repositoryId,
        slug: fixture.slug,
        visibility: "private",
        versionPolicy: "mixed",
        allowRedeploy: false,
        status: "active",
        revision: 1,
      },
      path,
      conditions: { ifMatch: null, createOnly: false },
    };
    const operation = await catalog.reserve(input);
    await catalog.markUploading(operation.id, null);
    const bytes = encoder.encode("transaction time expiry canary");
    const stored = await new R2ArtifactStore(env.R2_ARTIFACTS).write({
      key: operation.objectKey,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
      contentLength: bytes.byteLength,
      maxBytes: 67_108_864,
      signal: new AbortController().signal,
      onMultipartCreated: async () => {
        throw new Error("Known-length upload unexpectedly used multipart");
      },
    });
    await catalog.markObjectReady(operation.id, stored);

    const publication = catalog.publish(operation.id, input.conditions);
    await reached.promise;
    await waitUntilDatabaseTimeAtLeast(tokenExpiresAt);
    release.resolve();

    await expect(publication).rejects.toMatchObject({ code: "TOKEN_INVALID" });
    expect(await catalog.findFile(fixture.repositoryId, path)).toBeNull();
    expect(await env.R2_ARTIFACTS.head(operation.objectKey)).not.toBeNull();
  });

  it.each(["POST", "PATCH"] as const)(
    "SEC-SR-03 denies non-admin %s before body pull with bounded cancellation",
    async (method) => {
      const fixture = await seedMaven({
        tokenRole: "service",
        capabilities: ["read"],
        grantPrefix: "com/allowed",
      });
      const app = createApplication();
      const pullStarted = Promise.withResolvers<void>();
      let cancelCalls = 0;
      const body = new ReadableStream<Uint8Array>(
        {
          pull() {
            pullStarted.resolve();
          },
          cancel() {
            cancelCalls += 1;
            return new Promise<void>(() => undefined);
          },
        },
        { highWaterMark: 0 },
      );
      const before = await env.DB.prepare(`
        SELECT revision, updated_at, status, display_name
        FROM repositories
        WHERE id = ?
      `)
        .bind(fixture.repositoryId)
        .first();
      const responseTask = Promise.resolve(
        app.request(
          method === "POST"
            ? "https://security.test/api/v1/repositories"
            : `https://security.test/api/v1/repositories/${fixture.repositoryId}`,
          {
            method,
            headers: {
              Authorization: authorization(fixture),
              "Content-Type": "application/json",
              "If-Match": '"repo-r1"',
            },
            body,
          },
          env as ApplicationBindings,
        ),
      );
      const first = await Promise.race([
        responseTask.then((response) => ({ kind: "response" as const, response })),
        pullStarted.promise.then(() => ({ kind: "body-pull" as const })),
      ]);
      if (first.kind !== "response") {
        throw new Error(`Denied ${method} pulled its body before returning 403`);
      }
      expect(first.response.status).toBe(403);
      await first.response.arrayBuffer();

      await vi.waitFor(() => expect(cancelCalls).toBe(1), { timeout: 250 });
      const after = await env.DB.prepare(`
        SELECT revision, updated_at, status, display_name
        FROM repositories
        WHERE id = ?
      `)
        .bind(fixture.repositoryId)
        .first();
      expect(after).toEqual(before);
      expect(
        await env.DB.prepare("SELECT COUNT(*) AS count FROM transaction_guards").first(),
      ).toEqual({ count: 0 });
    },
  );
});
