import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";

import { R2ArtifactStore } from "../../../src/adapters/r2/store";
import { R2_DIGEST_FIXTURES } from "../../fixtures/r2-digests";
import { blockingStream, bytesStream, deferred, FaultBucket, MiB, patternStream } from "./helpers";

const namespace = `cp04-known-${crypto.randomUUID()}`;
const trackedKeys = new Set<string>();

function key(label: string): string {
  const value = `${namespace}/${label}-${crypto.randomUUID()}`;
  trackedKeys.add(value);
  return value;
}

function input(
  objectKey: string,
  body: ReadableStream<Uint8Array> | null,
  contentLength: number | null,
  maxBytes = 64 * MiB,
) {
  return {
    key: objectKey,
    body,
    contentLength,
    maxBytes,
    signal: new AbortController().signal,
    onMultipartCreated: async () => {
      throw new Error("known-length upload created multipart");
    },
  };
}

describe("R2ArtifactStore known-length writes", { concurrent: false }, () => {
  afterEach(async () => {
    for (const objectKey of trackedKeys) {
      await env.R2_ARTIFACTS.delete(objectKey);
    }
    trackedKeys.clear();
  });

  it("stores an exact zero-byte body with standard empty digests", async () => {
    const bucket = new FaultBucket();
    const store = new R2ArtifactStore(bucket);
    const objectKey = key("zero");

    const stored = await store.write(input(objectKey, null, 0));
    const head = await env.R2_ARTIFACTS.head(objectKey);

    expect(stored.size).toBe(0);
    expect(stored.digests).toEqual(R2_DIGEST_FIXTURES.zero.digests);
    expect(head).toMatchObject({ size: 0 });
    expect(stored.r2Etag).toBe(head?.etag);
    expect(head?.httpEtag).toBe(`"${head?.etag}"`);
    expect(bucket.events).toEqual(["put"]);
    expect(bucket.createCount).toBe(0);
  });

  it("stores varied small chunks and finalizes all four digests", async () => {
    const store = new R2ArtifactStore(env.R2_ARTIFACTS);
    const objectKey = key("small");
    const source = patternStream(R2_DIGEST_FIXTURES.knownSmall.size, [1, 3, 64, 1_023, 257]);

    const stored = await store.write(
      input(objectKey, source.stream, R2_DIGEST_FIXTURES.knownSmall.size),
    );
    const head = await env.R2_ARTIFACTS.head(objectKey);

    expect(stored.key).toBe(objectKey);
    expect(stored.size).toBe(R2_DIGEST_FIXTURES.knownSmall.size);
    expect(stored.digests).toEqual(R2_DIGEST_FIXTURES.knownSmall.digests);
    expect(stored.r2Etag).toBe(head?.etag);
    expect(stored.r2Etag).not.toBe(head?.httpEtag);
    expect(source.pulledBytes).toBe(R2_DIGEST_FIXTURES.knownSmall.size);
    expect(source.stream.locked).toBe(false);
  }, 30_000);

  it("stores a 64 MiB stream without whole-artifact buffering", async () => {
    const bucket = new FaultBucket();
    const store = new R2ArtifactStore(bucket);
    const objectKey = key("max");
    const source = patternStream(R2_DIGEST_FIXTURES.maxArtifact.size, [65_537]);

    const stored = await store.write(
      input(objectKey, source.stream, R2_DIGEST_FIXTURES.maxArtifact.size),
    );
    const head = await env.R2_ARTIFACTS.head(objectKey);

    expect(stored.size).toBe(R2_DIGEST_FIXTURES.maxArtifact.size);
    expect(stored.digests).toEqual(R2_DIGEST_FIXTURES.maxArtifact.digests);
    expect(stored.r2Etag).toBe(head?.etag);
    expect(stored.r2Etag).not.toBe(head?.httpEtag);
    expect(bucket.createCount).toBe(0);
    expect(source.pulledBytes).toBe(R2_DIGEST_FIXTURES.maxArtifact.size);
    expect(source.stream.locked).toBe(false);
  }, 60_000);

  it("applies backpressure while the R2 consumer is gated", async () => {
    const gate = deferred<void>();
    const bucket = new FaultBucket({ putGate: gate.promise });
    const store = new R2ArtifactStore(bucket);
    const objectKey = key("backpressure");
    const source = patternStream(256 * 1024, [8_192]);

    const writePromise = store.write(input(objectKey, source.stream, 256 * 1024));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(source.pulledBytes).toBeGreaterThan(0);
    expect(source.pulledChunks).toBeLessThanOrEqual(1);
    expect(source.pulledBytes).toBeLessThan(256 * 1024);

    gate.resolve();
    await expect(writePromise).resolves.toMatchObject({ size: 256 * 1024 });
  });

  it("rejects short, long, invalid, oversize, and pre-cancelled declarations", async () => {
    const store = new R2ArtifactStore(env.R2_ARTIFACTS);
    const shortKey = key("short");
    const shortSource = patternStream(8, [4]);
    await expect(store.write(input(shortKey, shortSource.stream, 9))).rejects.toMatchObject({
      code: "LENGTH_MISMATCH",
    });

    const longKey = key("long");
    const longSource = patternStream(10, [8, 2]);
    await expect(store.write(input(longKey, longSource.stream, 9))).rejects.toMatchObject({
      code: "LENGTH_MISMATCH",
    });

    for (const invalidLength of [-1, Number.MAX_SAFE_INTEGER + 1, Number.NaN]) {
      const invalidSource = patternStream(1, [1]);
      await expect(
        store.write(input(key("invalid"), invalidSource.stream, invalidLength)),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      expect(invalidSource.pulledChunks).toBe(0);
    }

    const oversizeSource = patternStream(1, [1]);
    await expect(
      store.write(input(key("oversize"), oversizeSource.stream, 17, 16)),
    ).rejects.toMatchObject({ code: "BODY_TOO_LARGE" });
    expect(oversizeSource.pulledChunks).toBe(0);

    const controller = new AbortController();
    controller.abort();
    const preCancelledSource = patternStream(1, [1]);
    const preCancelledKey = key("pre-cancelled");
    await expect(
      store.write({
        ...input(preCancelledKey, preCancelledSource.stream, 1),
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: "ABORTED" });
    expect(preCancelledSource.pulledChunks).toBe(0);

    expect(await env.R2_ARTIFACTS.head(shortKey)).toBeNull();
    expect(await env.R2_ARTIFACTS.head(longKey)).toBeNull();
  });

  it("maps reader faults and decorated R2 put faults without returning an object", async () => {
    const objectKey = key("reader-fault");
    const error = new Error("source failure");
    const failingSource = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(error);
      },
    });
    const store = new R2ArtifactStore(env.R2_ARTIFACTS);
    await expect(store.write(input(objectKey, failingSource, 1))).rejects.toMatchObject({
      code: "READER_ERROR",
    });
    expect(await env.R2_ARTIFACTS.head(objectKey)).toBeNull();

    const putKey = key("put-fault");
    const failingBucket = new FaultBucket({ failPut: true });
    const failingStore = new R2ArtifactStore(failingBucket);
    await expect(
      failingStore.write(input(putKey, bytesStream(new Uint8Array([1, 2, 3])), 3)),
    ).rejects.toMatchObject({ code: "R2_WRITE_ERROR" });
    expect(await env.R2_ARTIFACTS.head(putKey)).toBeNull();
  });

  it("honors AbortSignal cancellation and cancels the source reader", async () => {
    const store = new R2ArtifactStore(env.R2_ARTIFACTS);
    const objectKey = key("cancel");
    const source = blockingStream();
    const controller = new AbortController();

    const writePromise = store.write({
      ...input(objectKey, source.stream, 1_000_000),
      signal: controller.signal,
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    controller.abort();

    await expect(writePromise).rejects.toMatchObject({ code: "ABORTED" });
    expect(source.cancelled).toBe(true);
    expect(source.stream.locked).toBe(false);
    expect(await env.R2_ARTIFACTS.head(objectKey)).toBeNull();
  });
});
