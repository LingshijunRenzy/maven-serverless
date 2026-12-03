import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { D1Catalog } from "../../../src/adapters/d1/catalog";
import { CatalogError } from "../../../src/adapters/d1/errors";
import { ArtifactStoreError } from "../../../src/adapters/r2/errors";
import { R2ArtifactStore } from "../../../src/adapters/r2/store";
import type { ApplicationBindings } from "../../../src/application/tokens";
import { createMavenRouter } from "../../../src/http/maven";
import { createApplication } from "../../../src/index";
import { insertToken, resetAuthSchema } from "../auth/fixtures";
import { authorization, cleanupMaven, mavenUrl, seedMaven } from "../maven/helpers";

const origin = "http://127.0.0.1:8787";
const validMetadata = new TextEncoder().encode(
  "<metadata><groupId>com.acme</groupId><artifactId>demo</artifactId><versioning><versions><version>1.0</version></versions></versioning></metadata>",
);

interface BlockingBody {
  readonly body: ReadableStream<Uint8Array>;
  readonly firstPull: Promise<void>;
  readonly cancelled: () => boolean;
  readonly release: (value: Uint8Array, close?: boolean) => void;
}

function blockingBody(): BlockingBody {
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let resolveFirstPull: (() => void) | null = null;
  let pendingPull: (() => void) | null = null;
  let cancelled = false;
  const firstPull = new Promise<void>((resolve) => {
    resolveFirstPull = resolve;
  });
  const body = new ReadableStream<Uint8Array>(
    {
      pull(streamController) {
        controller = streamController;
        resolveFirstPull?.();
        resolveFirstPull = null;
        return new Promise<void>((resolve) => {
          pendingPull = resolve;
        });
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return {
    body,
    firstPull,
    cancelled: () => cancelled,
    release(value, close = true) {
      controller?.enqueue(value);
      if (close) {
        controller?.close();
      }
      pendingPull?.();
      pendingPull = null;
    },
  };
}

function bindings(overrides: Record<string, string>): ApplicationBindings {
  return { ...env, ...overrides } as ApplicationBindings;
}

async function bounded<T>(promise: Promise<T>, label: string): Promise<T> {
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

function jsonBody(body: Uint8Array): RequestInit {
  return {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: origin,
      "CF-Connecting-IP": "203.0.113.50",
    },
    body: body as unknown as BodyInit,
  };
}

describe("bounded request and metadata admission", { concurrent: false }, () => {
  beforeEach(async () => {
    await resetAuthSchema(env.DB);
    await cleanupMaven();
  });

  afterEach(async () => {
    await cleanupMaven();
    vi.restoreAllMocks();
  });

  it("rejects a stalled body at the configured deadline and recovers admission", async () => {
    const token = await insertToken(env.DB);
    const app = createApplication();
    const stalled = blockingBody();
    const boundedBindings = bindings({
      REQUEST_BODY_READ_DEADLINE_MS: "30",
      MAX_REQUEST_BODIES_PER_ISOLATE: "1",
    });

    const response = await bounded(
      Promise.resolve(
        app.request(
          `${origin}/api/v1/session`,
          {
            ...jsonBody(
              new TextEncoder().encode(
                JSON.stringify({ tokenId: token.tokenId, secret: token.secret }),
              ),
            ),
            body: stalled.body,
          },
          boundedBindings,
        ),
      ),
      "stalled login",
    );

    expect(response.status).toBe(408);
    expect(await response.json()).toMatchObject({
      error: { code: "BODY_READ_TIMEOUT" },
    });
    expect(stalled.cancelled()).toBe(true);

    const recovered = await app.request(
      `${origin}/api/v1/session`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: origin,
          "CF-Connecting-IP": "203.0.113.51",
        },
        body: JSON.stringify({ tokenId: token.tokenId, secret: token.secret }),
      },
      boundedBindings,
    );
    expect(recovered.status, await recovered.clone().text()).toBe(200);
  });

  it("rejects the second concurrent body before pulling it and releases capacity", async () => {
    const token = await insertToken(env.DB);
    const app = createApplication();
    const firstBody = blockingBody();
    const secondBody = blockingBody();
    const boundedBindings = bindings({
      REQUEST_BODY_READ_DEADLINE_MS: "5000",
      MAX_REQUEST_BODIES_PER_ISOLATE: "1",
    });
    const payload = new TextEncoder().encode(
      JSON.stringify({ tokenId: token.tokenId, secret: token.secret }),
    );

    const first = Promise.resolve(
      app.request(
        `${origin}/api/v1/session`,
        { ...jsonBody(payload), body: firstBody.body },
        boundedBindings,
      ),
    );
    await firstBody.firstPull;

    const second = await app.request(
      `${origin}/api/v1/session`,
      { ...jsonBody(payload), body: secondBody.body },
      boundedBindings,
    );
    expect(second.status).toBe(429);
    expect(await second.json()).toMatchObject({
      error: { code: "BODY_ADMISSION_EXCEEDED" },
    });
    expect(secondBody.cancelled()).toBe(true);

    firstBody.release(payload);
    expect((await bounded(first, "admitted login")).status).toBe(200);

    const recovered = await app.request(
      `${origin}/api/v1/session`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: origin,
          "CF-Connecting-IP": "203.0.113.52",
        },
        body: payload,
      },
      boundedBindings,
    );
    expect(recovered.status, await recovered.clone().text()).toBe(200);
  });

  it("bounds metadata preprocessing without reserving or publishing denied files", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const app = createApplication();
    const firstBody = blockingBody();
    const boundedBindings = bindings({
      MAX_METADATA_PREPROCESSING_PER_ISOLATE: "1",
      MAX_REQUEST_BODIES_PER_ISOLATE: "8",
      REQUEST_BODY_READ_DEADLINE_MS: "5000",
    });
    const firstPath = "com/acme/first/maven-metadata.xml";
    const deniedPath = "com/acme/denied/maven-metadata.xml";
    const upload = (path: string, body: ReadableStream<Uint8Array> | Uint8Array) =>
      Promise.resolve(
        app.request(
          mavenUrl(fixture, path),
          {
            method: "PUT",
            headers: { Authorization: authorization(fixture) },
            body,
          },
          boundedBindings,
        ),
      );

    const first = upload(firstPath, firstBody.body);
    await firstBody.firstPull;

    const denied = await upload(deniedPath, validMetadata);
    expect(denied.status).toBe(429);
    expect(await denied.text()).toMatch(/^METADATA_ADMISSION_EXCEEDED:/u);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS count FROM files WHERE path = ?")
        .bind(deniedPath)
        .first(),
    ).toEqual({ count: 0 });
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS count FROM upload_operations WHERE path = ?")
        .bind(deniedPath)
        .first(),
    ).toEqual({ count: 0 });

    firstBody.release(validMetadata);
    expect((await bounded(first, "metadata preprocessing")).status).toBe(201);

    const recoveredPath = "com/acme/recovered/maven-metadata.xml";
    expect((await upload(recoveredPath, validMetadata)).status).toBe(201);
  });

  it("releases metadata admission after a body timeout", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const app = createApplication();
    const stalled = blockingBody();
    const boundedBindings = bindings({
      MAX_METADATA_PREPROCESSING_PER_ISOLATE: "1",
      MAX_REQUEST_BODIES_PER_ISOLATE: "8",
      REQUEST_BODY_READ_DEADLINE_MS: "30",
    });
    const upload = (path: string, body: ReadableStream<Uint8Array> | Uint8Array) =>
      Promise.resolve(
        app.request(
          mavenUrl(fixture, path),
          {
            method: "PUT",
            headers: { Authorization: authorization(fixture) },
            body,
          },
          boundedBindings,
        ),
      );

    expect(
      (
        await bounded(
          upload("com/acme/timeout/current/maven-metadata.xml", stalled.body),
          "metadata body timeout",
        )
      ).status,
    ).toBe(408);
    expect(stalled.cancelled()).toBe(true);
    expect(
      (
        await bounded(
          upload("com/acme/timeout/recovered/maven-metadata.xml", validMetadata),
          "recovery",
        )
      ).status,
    ).toBe(201);
  });

  it("releases metadata admission after a storage failure without publishing", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const inner = new R2ArtifactStore(env.R2_ARTIFACTS);
    let failWrite = true;
    const failingStore = new Proxy(inner, {
      get(target, property) {
        if (property === "write") {
          return async (input: Parameters<typeof target.write>[0]) => {
            if (failWrite) {
              failWrite = false;
              throw new ArtifactStoreError("R2_WRITE_ERROR", "injected metadata write failure");
            }
            return target.write(input);
          };
        }
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const app = createApplication({
      mavenRouter: createMavenRouter({ store: () => failingStore }),
    });
    const boundedBindings = bindings({
      MAX_METADATA_PREPROCESSING_PER_ISOLATE: "1",
      MAX_REQUEST_BODIES_PER_ISOLATE: "8",
      REQUEST_BODY_READ_DEADLINE_MS: "5000",
    });
    const upload = (path: string) =>
      Promise.resolve(
        app.request(
          mavenUrl(fixture, path),
          {
            method: "PUT",
            headers: {
              Authorization: authorization(fixture),
              "Content-Length": String(validMetadata.byteLength),
            },
            body: validMetadata,
          },
          boundedBindings,
        ),
      );
    const failingPath = "com/acme/storage/failing/maven-metadata.xml";

    expect((await bounded(upload(failingPath), "metadata storage failure")).status).toBe(503);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS count FROM files WHERE path = ?")
        .bind(failingPath)
        .first(),
    ).toEqual({ count: 0 });
    expect(
      (
        await bounded(
          upload("com/acme/storage/recovered/maven-metadata.xml"),
          "metadata admission recovery after storage failure",
        )
      ).status,
    ).toBe(201);
  });

  it("holds metadata admission through a canceled gated reserve and recovers after it settles", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const reserveReached = Promise.withResolvers<void>();
    const releaseReserve = Promise.withResolvers<void>();
    let reserveCalls = 0;
    const inner = new D1Catalog(env.DB);
    const gatedCatalog = new Proxy(inner, {
      get(target, property) {
        if (property === "reserve") {
          return async (input: Parameters<D1Catalog["reserve"]>[0], signal?: AbortSignal) => {
            reserveCalls += 1;
            if (reserveCalls === 1) {
              reserveReached.resolve();
              await releaseReserve.promise;
            }
            return target.reserve(input, signal);
          };
        }
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const app = createApplication({
      mavenRouter: createMavenRouter({ catalog: () => gatedCatalog }),
    });
    const boundedBindings = bindings({
      MAX_METADATA_PREPROCESSING_PER_ISOLATE: "1",
      MAX_REQUEST_BODIES_PER_ISOLATE: "8",
      REQUEST_BODY_READ_DEADLINE_MS: "5000",
    });
    const upload = (path: string, signal?: AbortSignal) =>
      Promise.resolve(
        app.request(
          mavenUrl(fixture, path),
          {
            method: "PUT",
            headers: {
              Authorization: authorization(fixture),
              "Content-Length": String(validMetadata.byteLength),
            },
            body: validMetadata,
            ...(signal === undefined ? {} : { signal }),
          },
          boundedBindings,
        ),
      );
    const controller = new AbortController();
    const blockedPath = "com/acme/cancel/blocked/maven-metadata.xml";
    const deniedPath = "com/acme/cancel/denied/maven-metadata.xml";
    const recoveredPath = "com/acme/cancel/recovered/maven-metadata.xml";
    const cancelled = upload(blockedPath, controller.signal);

    try {
      await bounded(reserveReached.promise, "cancelled metadata reserve");
      controller.abort("client cancelled");
      const denied = await bounded(upload(deniedPath), "metadata admission after cancel");
      expect(denied.status).toBe(429);
      expect(await denied.text()).toMatch(/^METADATA_ADMISSION_EXCEEDED:/u);
      expect(reserveCalls).toBe(1);
      expect(
        await env.DB.prepare("SELECT COUNT(*) AS count FROM upload_operations WHERE path = ?")
          .bind(deniedPath)
          .first(),
      ).toEqual({ count: 0 });
    } finally {
      releaseReserve.resolve();
      await bounded(Promise.allSettled([cancelled]), "cancelled metadata reserve settlement");
    }

    expect(
      await env.DB.prepare("SELECT COUNT(*) AS count FROM files WHERE path = ?")
        .bind(blockedPath)
        .first(),
    ).toEqual({ count: 0 });
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS count FROM upload_operations WHERE path = ?")
        .bind(blockedPath)
        .first(),
    ).toEqual({ count: 0 });
    expect(
      (await bounded(upload(recoveredPath), "metadata admission recovery after cancel")).status,
    ).toBe(201);
  });

  it("holds metadata admission through reserve and releases it after success or failure", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const releaseReserve = Promise.withResolvers<void>();
    const firstWaveReached = Promise.withResolvers<void>();
    const unexpectedThirdReserve = Promise.withResolvers<void>();
    let reserveCalls = 0;
    const inner = new D1Catalog(env.DB);
    const gatedCatalog = new Proxy(inner, {
      get(target, property) {
        if (property === "reserve") {
          return async (input: Parameters<D1Catalog["reserve"]>[0], signal?: AbortSignal) => {
            reserveCalls += 1;
            const call = reserveCalls;
            if (call === 2) {
              firstWaveReached.resolve();
            }
            if (call === 3) {
              unexpectedThirdReserve.resolve();
            }
            if (call <= 2) {
              await releaseReserve.promise;
              if (call === 2) {
                throw new CatalogError("DATABASE_ERROR");
              }
            }
            return target.reserve(input, signal);
          };
        }
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const app = createApplication({
      mavenRouter: createMavenRouter({ catalog: () => gatedCatalog }),
    });
    const boundedBindings = bindings({
      MAX_METADATA_PREPROCESSING_PER_ISOLATE: "2",
      MAX_REQUEST_BODIES_PER_ISOLATE: "8",
      REQUEST_BODY_READ_DEADLINE_MS: "5000",
    });
    const upload = (path: string, bytes: Uint8Array = validMetadata) =>
      Promise.resolve(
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
          boundedBindings,
        ),
      );

    const firstPath = "com/acme/admission/first/maven-metadata.xml";
    const failingPath = "com/acme/admission/failing/maven-metadata.xml";
    const deniedPath = "com/acme/admission/denied/maven-metadata.xml";
    const recoveredPath = "com/acme/admission/recovered/maven-metadata.xml";
    const first = upload(firstPath);
    const failing = upload(failingPath);

    try {
      await bounded(firstWaveReached.promise, "metadata reserve wave");
      const denied = upload(deniedPath);
      const deniedOutcome = await Promise.race([
        denied.then((response) => ({ kind: "response" as const, response })),
        unexpectedThirdReserve.promise.then(() => ({ kind: "third-reserve" as const })),
      ]);
      expect(deniedOutcome.kind).toBe("response");
      if (deniedOutcome.kind !== "response") {
        throw new Error("metadata request bypassed the exhausted admission pool");
      }
      expect(deniedOutcome.response.status).toBe(429);
      expect(await deniedOutcome.response.text()).toMatch(/^METADATA_ADMISSION_EXCEEDED:/u);
      expect(reserveCalls).toBe(2);
      expect(
        await env.DB.prepare("SELECT COUNT(*) AS count FROM upload_operations WHERE path = ?")
          .bind(deniedPath)
          .first(),
      ).toEqual({ count: 0 });
    } finally {
      releaseReserve.resolve();
      await Promise.allSettled([first, failing]);
    }

    expect((await bounded(first, "successful metadata reserve")).status).toBe(201);
    expect((await bounded(failing, "failed metadata reserve")).status).toBe(503);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS count FROM upload_operations WHERE path = ?")
        .bind(failingPath)
        .first(),
    ).toEqual({ count: 0 });

    expect((await bounded(upload(recoveredPath), "recovered metadata admission")).status).toBe(201);
    expect(
      (
        await bounded(
          upload(
            "com/acme/admission/invalid/maven-metadata.xml",
            new TextEncoder().encode("<metadata>"),
          ),
          "invalid metadata",
        )
      ).status,
    ).toBe(422);
    expect(
      (await bounded(upload("com/acme/admission/after-error/maven-metadata.xml"), "error recovery"))
        .status,
    ).toBe(201);
  });
});
