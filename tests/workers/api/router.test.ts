import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

import { D1Catalog } from "../../../src/adapters/d1/catalog";
import { createApplication } from "../../../src/index";
import {
  bearerHeader,
  insertRepository,
  insertToken,
  resetAuthSchema,
  TEST_REPOSITORY_ID,
} from "../auth/fixtures";
import { authorizedUpload, DEFAULT_NOW, seedCatalogFixture, storedObject } from "../d1/fixtures";

const origin = "http://127.0.0.1:8787";

function request(path: string, init: RequestInit = {}): Promise<Response> {
  return Promise.resolve(createApplication().request(`${origin}${path}`, init, env));
}

function jsonRequest(method: string, body: unknown, headers: HeadersInit = {}): RequestInit {
  return {
    method,
    headers: {
      "Content-Type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  };
}

interface BlockingJsonBody {
  readonly body: ReadableStream<Uint8Array>;
  readonly firstPull: Promise<void>;
  readonly pulls: () => number;
  readonly release: () => void;
}

function blockingJsonBody(value: unknown): BlockingJsonBody {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let resolveFirstPull: (() => void) | null = null;
  let resolvePullTick: (() => void) | null = null;
  let pullCount = 0;
  const firstPull = new Promise<void>((resolve) => {
    resolveFirstPull = resolve;
  });
  const body = new ReadableStream<Uint8Array>(
    {
      pull(streamController) {
        pullCount += 1;
        controller = streamController;
        resolveFirstPull?.();
        resolveFirstPull = null;
        return new Promise<void>((resolve) => {
          resolvePullTick = resolve;
        });
      },
    },
    { highWaterMark: 0 },
  );

  return {
    body,
    firstPull,
    pulls: () => pullCount,
    release: () => {
      if (controller === null) {
        return;
      }
      controller.enqueue(bytes);
      controller.close();
      resolvePullTick?.();
      resolvePullTick = null;
    },
  };
}

async function observeFirstBodyBoundary(
  responsePromise: Promise<Response>,
  body: BlockingJsonBody,
): Promise<{
  readonly firstEvent: "response" | "body_pull";
  readonly pulls: number;
  readonly response: Response;
}> {
  const firstEvent = await Promise.race([
    responsePromise.then(() => "response" as const),
    body.firstPull.then(() => "body_pull" as const),
  ]);
  if (firstEvent === "body_pull") {
    body.release();
  }
  return {
    firstEvent,
    pulls: body.pulls(),
    response: await responsePromise,
  };
}

function sessionCookie(response: Response): string {
  const cookie = response.headers.get("Set-Cookie");
  expect(cookie).not.toBeNull();
  return cookie?.split(";", 1)[0] ?? "";
}

describe("integrated management API router", { concurrent: false }, () => {
  beforeEach(async () => {
    await resetAuthSchema(env.DB);
  });

  it("serves public repository reads anonymously while keeping admin APIs closed", async () => {
    await insertRepository(env.DB, {
      id: TEST_REPOSITORY_ID,
      slug: "public-router",
      visibility: "public",
    });
    const admin = await insertToken(env.DB, { role: "admin" });

    const anonymous = await request("/api/v1/repositories");
    expect(anonymous.status).toBe(200);
    const page = (await anonymous.json()) as {
      items: readonly { id: string; slug: string }[];
    };
    expect(page.items).toContainEqual(
      expect.objectContaining({ id: TEST_REPOSITORY_ID, slug: "public-router" }),
    );

    const anonymousTokens = await request("/api/v1/tokens");
    expect(anonymousTokens.status).toBe(401);
    expect(anonymousTokens.headers.get("Cache-Control")).toBe("no-store");

    const adminTokens = await request("/api/v1/tokens", {
      headers: { Authorization: bearerHeader(admin) },
    });
    expect(adminTokens.status).toBe(200);
    expect(adminTokens.headers.get("X-Request-ID")).toMatch(/^req_/u);

    const entries = await request(`/api/v1/repositories/${TEST_REPOSITORY_ID}/entries`);
    expect(entries.status).toBe(200);
    expect(entries.headers.get("X-Request-ID")).toMatch(/^req_/u);
    expect(await entries.json()).toEqual({ items: [], nextCursor: null });
  });

  it("uses a session cookie and CSRF for repository writes and token issuance", async () => {
    const admin = await insertToken(env.DB, { role: "admin" });
    const login = await request("/api/v1/session", {
      ...jsonRequest("POST", { tokenId: admin.tokenId, secret: admin.secret }),
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
        "CF-Connecting-IP": "127.0.0.1",
      },
    });
    expect(login.status).toBe(200);
    const cookie = sessionCookie(login);
    const loginBody = (await login.json()) as { csrfToken: string };
    expect(loginBody.csrfToken).toMatch(/^[A-Za-z0-9_-]{43}$/u);

    const current = await request("/api/v1/session", {
      headers: { Cookie: cookie, Origin: origin },
    });
    expect(current.status).toBe(200);
    const currentBody = (await current.json()) as { csrfToken: string };
    expect(currentBody.csrfToken).toBe(loginBody.csrfToken);

    const created = await request(
      "/api/v1/repositories",
      jsonRequest(
        "POST",
        {
          slug: "session-created",
          displayName: "Session Created",
          visibility: "private",
          versionPolicy: "mixed",
          allowRedeploy: false,
        },
        {
          Cookie: cookie,
          Origin: origin,
          "X-CSRF-Token": currentBody.csrfToken,
        },
      ),
    );
    expect(created.status).toBe(201);
    const repository = (await created.json()) as { id: string; etag: string };
    expect(repository.etag).toBe('"repo-r1"');

    const updated = await request(
      `/api/v1/repositories/${repository.id}`,
      jsonRequest(
        "PATCH",
        { displayName: "Session Updated" },
        {
          Cookie: cookie,
          Origin: origin,
          "If-Match": repository.etag,
          "X-CSRF-Token": currentBody.csrfToken,
        },
      ),
    );
    expect(updated.status).toBe(200);
    expect(updated.headers.get("ETag")).toBe('"repo-r2"');

    const issued = await request(
      "/api/v1/tokens",
      jsonRequest(
        "POST",
        { tag: "router token", role: "service", expiresIn: 30, expiresUnit: "day" },
        {
          Cookie: cookie,
          Origin: origin,
          "X-CSRF-Token": currentBody.csrfToken,
        },
      ),
    );
    expect(issued.status).toBe(201);
    expect(issued.headers.get("X-Request-ID")).toMatch(/^req_/u);
    const issuedBody = (await issued.json()) as {
      token: { tokenId: string };
      secret: string;
    };
    expect(issuedBody.token.tokenId).toMatch(/^t_[A-Za-z0-9_-]{16}$/u);
    expect(issuedBody.secret).toMatch(/^[A-Za-z0-9_-]{43}$/u);

    const audit = await request("/api/v1/audit", {
      headers: {
        Cookie: cookie,
        Origin: origin,
      },
    });
    expect(audit.status).toBe(200);
    expect(audit.headers.get("X-Request-ID")).toMatch(/^req_/u);
    const auditPage = (await audit.json()) as {
      items: readonly { action: string }[];
    };
    expect(auditPage.items.map((item) => item.action)).toEqual(
      expect.arrayContaining(["repository.create", "token.issue"]),
    );

    const rejected = await request(
      `/api/v1/repositories/${repository.id}`,
      jsonRequest(
        "PATCH",
        { displayName: "Must Be Rejected" },
        {
          Cookie: cookie,
          Origin: origin,
          "If-Match": repository.etag,
        },
      ),
    );
    expect(rejected.status).toBe(403);
  });

  it("rejects repository POST and PATCH before pulling the body when the principal is not an admin", async () => {
    const service = await insertToken(env.DB);
    const repositoryPath = "/api/v1/repositories/00000000-0000-4000-8000-000000000001";
    const cases = [
      {
        label: "service POST",
        method: "POST",
        path: "/api/v1/repositories",
        headers: { Authorization: bearerHeader(service) },
        status: 403,
      },
      {
        label: "service PATCH",
        method: "PATCH",
        path: repositoryPath,
        headers: { Authorization: bearerHeader(service), "If-Match": '"repo-r1"' },
        status: 403,
      },
      {
        label: "anonymous POST",
        method: "POST",
        path: "/api/v1/repositories",
        headers: {},
        status: 401,
      },
      {
        label: "anonymous PATCH",
        method: "PATCH",
        path: repositoryPath,
        headers: { "If-Match": '"repo-r1"' },
        status: 401,
      },
      {
        label: "invalid credential POST",
        method: "POST",
        path: "/api/v1/repositories",
        headers: { Authorization: "Bearer malformed" },
        status: 401,
      },
      {
        label: "invalid credential PATCH",
        method: "PATCH",
        path: repositoryPath,
        headers: { Authorization: "Bearer malformed", "If-Match": '"repo-r1"' },
        status: 401,
      },
    ] as const;

    for (const testCase of cases) {
      const body = blockingJsonBody({
        slug: "must-not-be-read",
        displayName: "Must Not Be Read",
        versionPolicy: "release",
        allowRedeploy: false,
      });
      const observed = await observeFirstBodyBoundary(
        request(testCase.path, {
          method: testCase.method,
          headers: {
            "Content-Type": "application/json",
            ...testCase.headers,
          },
          body: body.body,
        }),
        body,
      );
      expect(observed.firstEvent, testCase.label).toBe("response");
      expect(observed.pulls, testCase.label).toBe(0);
      expect(observed.response.status, testCase.label).toBe(testCase.status);
      expect(observed.response.headers.get("Cache-Control"), testCase.label).toBe("no-store");
      expect(observed.response.headers.get("X-Request-ID"), testCase.label).toMatch(/^req_/u);
    }

    expect(
      await env.DB.prepare("SELECT COUNT(*) AS count FROM repositories").first<{
        count: number;
      }>(),
    ).toEqual({ count: 0 });
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS count FROM audit_events").first<{
        count: number;
      }>(),
    ).toEqual({ count: 0 });
  });

  it("routes exact API file DELETE without deleting the retained R2 object", async () => {
    const fixture = await seedCatalogFixture();
    const now = Date.now();
    const catalog = new D1Catalog(env.DB, { now: () => now });
    const path = "com/acme/delete/1.0/delete-1.0.jar";
    const input = authorizedUpload(fixture, path);
    const operation = await catalog.reserve(input);
    await catalog.markUploading(operation.id, null);
    const stored = storedObject(operation.objectKey, "a");
    await env.R2_ARTIFACTS.put(operation.objectKey, new Uint8Array([1, 2, 3]));
    await catalog.markObjectReady(operation.id, stored);
    await catalog.publish(operation.id, input.conditions);
    const admin = await insertToken(env.DB, { role: "admin" });

    const target = `/api/v1/repositories/${fixture.repository.id}/files?path=${encodeURIComponent(path)}`;
    const missing = await request(
      `/api/v1/repositories/${fixture.repository.id}/files?path=${encodeURIComponent("com/acme/delete/1.0/missing.jar")}`,
      {
        method: "DELETE",
        headers: {
          Authorization: bearerHeader(admin),
          "If-Match": `"${"f".repeat(64)}"`,
        },
      },
    );
    expect(missing.status).toBe(404);

    const deleteRequest = {
      method: "DELETE",
      headers: {
        Authorization: bearerHeader(admin),
        "If-Match": `"${stored.digests.sha256}"`,
      },
    } satisfies RequestInit;
    const deleted = await request(target, deleteRequest);
    expect(deleted.status, await deleted.clone().text()).toBe(204);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS count FROM files WHERE repository_id = ?")
        .bind(fixture.repository.id)
        .first<{ count: number }>(),
    ).toEqual({ count: 0 });
    expect(await env.R2_ARTIFACTS.head(operation.objectKey)).not.toBeNull();

    const retried = await request(target, deleteRequest);
    expect(retried.status).toBe(204);
    const wrongTag = await request(target, {
      method: "DELETE",
      headers: {
        Authorization: bearerHeader(admin),
        "If-Match": `"${"f".repeat(64)}"`,
      },
    });
    expect(wrongTag.status).toBe(404);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS count FROM files WHERE repository_id = ?")
        .bind(fixture.repository.id)
        .first<{ count: number }>(),
    ).toEqual({ count: 0 });
    expect(await env.R2_ARTIFACTS.head(operation.objectKey)).not.toBeNull();
    await env.R2_ARTIFACTS.delete(operation.objectKey);
  });

  it("returns 404 from browse endpoints for disabled and archived repositories", async () => {
    const fixture = await seedCatalogFixture();
    const catalog = new D1Catalog(env.DB, { now: () => DEFAULT_NOW });
    const input = authorizedUpload(fixture, "com/acme/demo/1.0/demo.jar");
    const operation = await catalog.reserve(input);
    await catalog.markUploading(operation.id, null);
    await catalog.markObjectReady(operation.id, storedObject(operation.objectKey, "a"));
    await catalog.publish(operation.id, input.conditions);

    const admin = await insertToken(env.DB, { role: "admin" });
    const service = await insertToken(env.DB);
    await env.DB.prepare(`
      INSERT INTO grants (token_id, repository_id, prefix, capability, created_at)
      VALUES (?, ?, '', 'read', ?)
    `)
      .bind(service.tokenId, fixture.repository.id, DEFAULT_NOW)
      .run();

    for (const status of ["disabled", "archived"] as const) {
      await env.DB.prepare("UPDATE repositories SET status = ? WHERE id = ?")
        .bind(status, fixture.repository.id)
        .run();

      for (const identity of [admin, service]) {
        const headers = { Authorization: bearerHeader(identity) };
        const entries = await request(
          `/api/v1/repositories/${fixture.repository.id}/entries?prefix=com%2Facme`,
          { headers },
        );
        const file = await request(
          `/api/v1/repositories/${fixture.repository.id}/files?path=${encodeURIComponent("com/acme/demo/1.0/demo.jar")}`,
          { headers },
        );
        expect(entries.status, `${status} ${identity.tokenId} entries`).toBe(404);
        expect(file.status, `${status} ${identity.tokenId} file`).toBe(404);
      }
    }
  });
});
