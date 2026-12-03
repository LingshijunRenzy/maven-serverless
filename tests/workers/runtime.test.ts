import { env, exports } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

const FILE_NAMESPACE = `cp00-runtime-${crypto.randomUUID()}`;
const TEST_ORIGIN = `https://${FILE_NAMESPACE}.invalid`;
const TABLE_SUFFIX = FILE_NAMESPACE.replaceAll("-", "_");
const ROLLBACK_TABLE = `cp00_runtime_rollback_${TABLE_SUFFIX}`;
const PERSISTENCE_TABLE = `cp00_runtime_persistence_${TABLE_SUFFIX}`;
const MULTIPART_PART_BYTES = 5_242_880;
const trackedR2Keys = new Set<string>();

function objectKey(label: string): string {
  const key = `cp00/runtime/${FILE_NAMESPACE}/${label}-${crypto.randomUUID()}`;
  trackedR2Keys.add(key);
  return key;
}

function expectNoStore(response: Response): void {
  const cacheControl = response.headers.get("Cache-Control");
  expect(cacheControl).not.toBeNull();
  const directives = (cacheControl ?? "")
    .split(",")
    .map((directive) => directive.trim().toLowerCase());
  expect(directives).toContain("no-store");
}

async function readStreamBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function settle<T>(promise: Promise<T>) {
  return promise.then(
    (value) => ({ status: "fulfilled" as const, value }),
    (reason: unknown) => ({ status: "rejected" as const, reason }),
  );
}

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function digestWithNativeStream(algorithm: string, bytes: Uint8Array): Promise<string> {
  const digestStream = new crypto.DigestStream(algorithm);
  const writer = digestStream.getWriter();
  let closed = false;

  try {
    await writer.write(bytes);
    await writer.close();
    closed = true;
    const digest = await digestStream.digest;
    return toHex(new Uint8Array(digest));
  } finally {
    if (!closed) {
      await writer.abort(new Error("CP00 digest probe cleanup")).catch(() => {
        return undefined;
      });
    }
    writer.releaseLock();
  }
}

async function putFixedLength(key: string, bytes: Uint8Array, declaredLength: number) {
  const { readable, writable } = new FixedLengthStream(declaredLength);
  const writer = writable.getWriter();
  const putPromise = env.R2_ARTIFACTS.put(key, readable);
  const writePromise = writer.write(bytes).then(async () => {
    await writer.close();
  });

  const [putResult, writeResult] = await Promise.all([settle(putPromise), settle(writePromise)]);

  writer.releaseLock();

  return { putResult, writeResult };
}

describe("CP00 Workers runtime probes", { concurrent: false }, () => {
  beforeAll(async () => {
    await env.DB.batch([
      env.DB.prepare(`
        CREATE TABLE "${ROLLBACK_TABLE}" (
          id TEXT PRIMARY KEY,
          guard_value INTEGER NOT NULL CHECK (guard_value = 1)
        )
      `),
      env.DB.prepare(`
        CREATE TABLE "${PERSISTENCE_TABLE}" (
          id TEXT PRIMARY KEY,
          payload TEXT NOT NULL
        )
      `),
    ]);
  });

  afterEach(async () => {
    for (const key of trackedR2Keys) {
      await env.R2_ARTIFACTS.delete(key);
    }
    trackedR2Keys.clear();
  });

  afterAll(async () => {
    await env.DB.batch([
      env.DB.prepare(`DROP TABLE IF EXISTS "${ROLLBACK_TABLE}"`),
      env.DB.prepare(`DROP TABLE IF EXISTS "${PERSISTENCE_TABLE}"`),
    ]);
  });

  it("serves a no-store health response", async () => {
    const response = await exports.default.fetch(`${TEST_ORIGIN}/healthz`);

    expect(response.status).toBe(200);
    expectNoStore(response);
    const body = (await response.text()).trim();
    expect(body.length).toBeGreaterThan(0);
    expect(body.length).toBeLessThanOrEqual(256);
  });

  it("serves the minimal root page as HTML", async () => {
    const response = await exports.default.fetch(`${TEST_ORIGIN}/`);

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toMatch(/^text\/html\b/i);
    expectNoStore(response);
    const body = await response.text();
    expect(body).toMatch(/<main(?:\s|>)/i);
    expect(body).toMatch(/<\/main>/i);
  });

  it("returns short plain errors for missing Maven and ordinary routes", async () => {
    for (const path of [
      "/maven/releases/com/acme/demo/1.0/does-not-exist.jar",
      "/ordinary-missing-route",
    ]) {
      const response = await exports.default.fetch(`${TEST_ORIGIN}${path}`);
      const contentType = response.headers.get("Content-Type") ?? "";
      const body = await response.text();

      expect(response.status, path).toBe(404);
      expect(contentType, path).not.toMatch(/^text\/html\b/i);
      expect(body.trim().length, path).toBeGreaterThan(0);
      expect(body.length, path).toBeLessThanOrEqual(256);
      expect(body, path).not.toMatch(/<(?:!doctype html|html)\b/i);
      expectNoStore(response);
    }
  });

  it("serves the built baseline asset through the ASSETS binding", async () => {
    const response = await env.ASSETS.fetch(new Request(`${TEST_ORIGIN}/assets/baseline.txt`));

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toMatch(/^text\/plain\b/i);
    const body = await response.text();
    expect(body.trim().length).toBeGreaterThan(0);
    expect(body.length).toBeLessThanOrEqual(1_024);
  });

  it("routes the explicit asset prefix through the Worker", async () => {
    const response = await exports.default.fetch(`${TEST_ORIGIN}/assets/baseline.txt`);

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toMatch(/^text\/plain\b/i);
    expectNoStore(response);
    expect((await response.text()).trim()).toBe("maven-serverless asset baseline");
  });

  it("stores, heads, reads, and exposes exact small R2 object bytes", async () => {
    const key = objectKey("small-object");
    const bytes = new TextEncoder().encode("CP00 native R2 small object\n");

    const putObject = await env.R2_ARTIFACTS.put(key, bytes);
    expect(putObject?.size).toBe(bytes.byteLength);

    const headObject = await env.R2_ARTIFACTS.head(key);
    expect(headObject?.size).toBe(bytes.byteLength);

    const getObject = await env.R2_ARTIFACTS.get(key);
    expect(getObject).not.toBeNull();
    if (getObject === null || !("body" in getObject)) {
      throw new Error("R2 get did not return an object body");
    }

    expect(await readStreamBytes(getObject.body)).toEqual(bytes);
  });

  it.each([
    {
      algorithm: "MD5",
      expected: "900150983cd24fb0d6963f7d28e17f72",
    },
    {
      algorithm: "SHA-1",
      expected: "a9993e364706816aba3e25717850c26c9cd0d89d",
    },
    {
      algorithm: "SHA-256",
      expected: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    },
    {
      algorithm: "SHA-512",
      expected:
        "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f",
    },
  ])("computes the native $algorithm digest for abc", async ({ algorithm, expected }) => {
    const digest = await digestWithNativeStream(algorithm, new TextEncoder().encode("abc"));
    expect(digest).toBe(expected);
  });

  it("rejects an ordinary TransformStream because its length is unknown", async () => {
    const key = objectKey("transform-stream");
    const transform = new TransformStream<Uint8Array, Uint8Array>();
    const writer = transform.writable.getWriter();
    const putOutcomePromise = settle(env.R2_ARTIFACTS.put(key, transform.readable));

    const putOutcome = await putOutcomePromise;

    await writer.abort(new Error("CP00 transform cleanup")).catch(() => {
      return undefined;
    });
    writer.releaseLock();

    expect(putOutcome.status).toBe("rejected");
    if (putOutcome.status === "rejected") {
      expect(putOutcome.reason).toBeInstanceOf(TypeError);
      expect(String(putOutcome.reason)).toMatch(/known length/i);
    }
    expect(await env.R2_ARTIFACTS.head(key)).toBeNull();
  });

  it("accepts an exact FixedLengthStream and preserves its bytes", async () => {
    const key = objectKey("fixed-length-exact");
    const bytes = new TextEncoder().encode("CP00 exact fixed-length bytes");
    const { putResult, writeResult } = await putFixedLength(key, bytes, bytes.byteLength);

    expect(writeResult.status).toBe("fulfilled");
    expect(putResult.status).toBe("fulfilled");
    if (putResult.status === "fulfilled") {
      expect(putResult.value?.size).toBe(bytes.byteLength);
    }

    const stored = await env.R2_ARTIFACTS.get(key);
    if (stored === null || !("body" in stored)) {
      throw new Error("FixedLengthStream object was not readable");
    }
    expect(await readStreamBytes(stored.body)).toEqual(bytes);
  });

  it("rejects a FixedLengthStream that closes before its declared length", async () => {
    const key = objectKey("fixed-length-short");
    const bytes = new TextEncoder().encode("too short");
    const { putResult } = await putFixedLength(key, bytes, bytes.byteLength + 7);

    expect(putResult.status).toBe("rejected");
    expect(await env.R2_ARTIFACTS.head(key)).toBeNull();
  });

  it("supports a 5 MiB non-final part plus a smaller final part", async () => {
    const key = objectKey("multipart");
    const firstPart = new Uint8Array(MULTIPART_PART_BYTES);
    firstPart.fill(0x41);
    firstPart[firstPart.length - 1] = 0x5a;
    const finalPart = new TextEncoder().encode("CP00-final-part");
    const expectedSize = firstPart.byteLength + finalPart.byteLength;
    const multipart = await env.R2_ARTIFACTS.createMultipartUpload(key);
    let completed = false;

    try {
      const uploadedFirst = await multipart.uploadPart(1, firstPart);
      const uploadedFinal = await multipart.uploadPart(2, finalPart);
      const completedObject = await multipart.complete([uploadedFirst, uploadedFinal]);
      completed = true;

      expect(completedObject.size).toBe(expectedSize);
      const stored = await env.R2_ARTIFACTS.get(key);
      if (stored === null || !("body" in stored)) {
        throw new Error("Completed multipart object was not readable");
      }

      const bytes = await readStreamBytes(stored.body);
      expect(bytes.byteLength).toBe(expectedSize);
      expect(bytes[0]).toBe(0x41);
      expect(bytes[MULTIPART_PART_BYTES - 1]).toBe(0x5a);
      expect(bytes.slice(MULTIPART_PART_BYTES)).toEqual(finalPart);
    } finally {
      if (!completed) {
        await multipart.abort().catch(() => {
          return undefined;
        });
      }
    }
  });

  it("rolls back every write when a batch CHECK guard fails", async () => {
    const rollbackId = `${FILE_NAMESPACE}:rollback`;

    await expect(
      env.DB.batch([
        env.DB.prepare(`INSERT INTO "${ROLLBACK_TABLE}" (id, guard_value) VALUES (?, 1)`).bind(
          rollbackId,
        ),
        env.DB.prepare(`INSERT INTO "${ROLLBACK_TABLE}" (id, guard_value) VALUES (?, 0)`).bind(
          `${rollbackId}:invalid`,
        ),
      ]),
    ).rejects.toThrow();

    const survivingRow = await env.DB.prepare(`SELECT id FROM "${ROLLBACK_TABLE}" WHERE id = ?`)
      .bind(rollbackId)
      .first<{ id: string }>();
    expect(survivingRow).toBeNull();
  });

  it("commits a batch when a guarded UPDATE affects zero rows", async () => {
    const missingId = `${FILE_NAMESPACE}:missing`;
    const markerId = `${FILE_NAMESPACE}:zero-row-marker`;

    const [updateResult] = await env.DB.batch([
      env.DB.prepare(`UPDATE "${PERSISTENCE_TABLE}" SET payload = ? WHERE id = ?`).bind(
        "must-not-match",
        missingId,
      ),
      env.DB.prepare(`INSERT INTO "${PERSISTENCE_TABLE}" (id, payload) VALUES (?, ?)`).bind(
        markerId,
        "committed",
      ),
    ]);

    expect(updateResult?.meta.changes).toBe(0);
    expect(
      await env.DB.prepare(`SELECT payload FROM "${PERSISTENCE_TABLE}" WHERE id = ?`)
        .bind(markerId)
        .first<{ payload: string }>(),
    ).toEqual({ payload: "committed" });
  });

  it("keeps D1 state for later tests in the same Worker test file", async () => {
    const persistenceId = `${FILE_NAMESPACE}:persistence`;

    await env.DB.prepare(`INSERT INTO "${PERSISTENCE_TABLE}" (id, payload) VALUES (?, ?)`)
      .bind(persistenceId, "visible-to-next-test")
      .run();

    expect(
      await env.DB.prepare(`SELECT payload FROM "${PERSISTENCE_TABLE}" WHERE id = ?`)
        .bind(persistenceId)
        .first<{ payload: string }>(),
    ).toEqual({ payload: "visible-to-next-test" });
  });

  it("observes D1 state written by the preceding test", async () => {
    const persistenceId = `${FILE_NAMESPACE}:persistence`;

    expect(
      await env.DB.prepare(`SELECT payload FROM "${PERSISTENCE_TABLE}" WHERE id = ?`)
        .bind(persistenceId)
        .first<{ payload: string }>(),
    ).toEqual({ payload: "visible-to-next-test" });
  });
});
