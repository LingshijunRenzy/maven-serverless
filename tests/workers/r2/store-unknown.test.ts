import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";

import { UnknownMultipartAdmission } from "../../../src/adapters/r2/multipart";
import { R2ArtifactStore } from "../../../src/adapters/r2/store";
import { fillPattern, R2_DIGEST_FIXTURES } from "../../fixtures/r2-digests";
import {
  blockingStream,
  FaultBucket,
  MiB,
  PART_BYTES,
  patternStream,
  readR2Range,
  waitFor,
} from "./helpers";

const namespace = `cp04-unknown-${crypto.randomUUID()}`;
const trackedKeys = new Set<string>();

function key(label: string): string {
  const value = `${namespace}/${label}-${crypto.randomUUID()}`;
  trackedKeys.add(value);
  return value;
}

function input(
  objectKey: string,
  body: ReadableStream<Uint8Array>,
  onMultipartCreated: (multipartId: string) => Promise<void>,
  maxBytes = 64 * MiB,
) {
  return {
    key: objectKey,
    body,
    contentLength: null,
    maxBytes,
    signal: new AbortController().signal,
    onMultipartCreated,
  };
}

describe("R2ArtifactStore unknown-length writes", { concurrent: false }, () => {
  afterEach(async () => {
    for (const objectKey of trackedKeys) {
      await env.R2_ARTIFACTS.delete(objectKey);
    }
    trackedKeys.clear();
  });

  it("stores an unknown empty stream with one put and no multipart callback", async () => {
    const bucket = new FaultBucket();
    const store = new R2ArtifactStore(bucket);
    const objectKey = key("empty");
    const source = patternStream(0, [1]);
    let callbacks = 0;

    const stored = await store.write(
      input(objectKey, source.stream, async () => {
        callbacks += 1;
      }),
    );

    expect(stored.size).toBe(0);
    expect(stored.digests).toEqual(R2_DIGEST_FIXTURES.zero.digests);
    expect(callbacks).toBe(0);
    expect(bucket.createCount).toBe(0);
    expect(bucket.events.filter((event) => event === "put")).toHaveLength(1);
  });

  it("journals uploading-null to uploading-uploadId before the first 5 MiB part", async () => {
    const bucket = new FaultBucket();
    const store = new R2ArtifactStore(bucket);
    const objectKey = key("cp05-transport-handoff");
    const transport: {
      state: "reserved" | "uploading" | "object_ready";
      multipartId: string | null;
    } = { state: "reserved", multipartId: null };
    const source = patternStream(PART_BYTES, [PART_BYTES]);

    transport.state = "uploading";
    const stored = await store.write(
      input(objectKey, source.stream, async (multipartId) => {
        expect(transport).toEqual({ state: "uploading", multipartId: null });
        transport.multipartId = multipartId;
        bucket.events.push("callback");
      }),
    );
    transport.state = "object_ready";

    expect(transport.state).toBe("object_ready");
    expect(transport.multipartId?.length).toBeGreaterThan(0);
    expect(bucket.events).toEqual(["create", "callback", "part", "complete"]);
    expect(bucket.partSizes).toEqual([PART_BYTES]);
    expect(stored.digests).toEqual(R2_DIGEST_FIXTURES.fiveMiB.digests);
  });

  it.each([
    {
      fixture: R2_DIGEST_FIXTURES.fiveMiBMinusOne,
      chunkSizes: [PART_BYTES - 1],
      expectedParts: [PART_BYTES - 1],
    },
    {
      fixture: R2_DIGEST_FIXTURES.fiveMiB,
      chunkSizes: [PART_BYTES],
      expectedParts: [PART_BYTES],
    },
    {
      fixture: R2_DIGEST_FIXTURES.fiveMiBPlusOne,
      chunkSizes: [PART_BYTES - 2, 3],
      expectedParts: [PART_BYTES, 1],
    },
    {
      fixture: R2_DIGEST_FIXTURES.twelveMiB,
      chunkSizes: [1_000_003, 65_537, 17],
      expectedParts: [PART_BYTES, PART_BYTES, 2 * MiB],
    },
    {
      fixture: R2_DIGEST_FIXTURES.maxArtifact,
      chunkSizes: [131_071],
      expectedParts: [...Array<number>(12).fill(PART_BYTES), 4 * MiB],
    },
  ])(
    "buffers one bounded part for $fixture.size bytes",
    async ({ fixture, chunkSizes, expectedParts }) => {
      const bucket = new FaultBucket();
      const store = new R2ArtifactStore(bucket);
      const objectKey = key(`size-${fixture.size}`);
      const source = patternStream(fixture.size, chunkSizes);
      const callbacks: string[] = [];

      const stored = await store.write(
        input(objectKey, source.stream, async (multipartId) => {
          callbacks.push(multipartId);
          bucket.events.push("callback");
        }),
      );
      const head = await env.R2_ARTIFACTS.head(objectKey);

      expect(stored.key).toBe(objectKey);
      expect(stored.size).toBe(fixture.size);
      expect(stored.digests).toEqual(fixture.digests);
      expect(stored.r2Etag).toBe(head?.etag);
      expect(stored.r2Etag).not.toBe(head?.httpEtag);
      expect(callbacks).toHaveLength(1);
      expect(callbacks[0]?.length).toBeGreaterThan(0);
      expect(bucket.partSizes).toEqual(expectedParts);
      expect(bucket.partSizes.filter((size) => size === 0)).toEqual([]);
      expect(bucket.peakActiveParts).toBe(1);
      expect(bucket.completeCount).toBe(1);
      expect(bucket.abortCount).toBe(0);
      expect(bucket.events.slice(0, 3)).toEqual(["create", "callback", "part"]);
      expect(source.pulledBytes).toBe(fixture.size);
      expect(source.stream.locked).toBe(false);

      const tailLength = Math.min(16, fixture.size);
      const expectedTail = new Uint8Array(tailLength);
      fillPattern(expectedTail, fixture.size - tailLength);
      expect(await readR2Range(objectKey, fixture.size - tailLength, tailLength)).toEqual(
        expectedTail,
      );
      if (fixture.size > PART_BYTES) {
        const boundaryLength = Math.min(16, fixture.size - (PART_BYTES - 8));
        const boundary = new Uint8Array(boundaryLength);
        fillPattern(boundary, PART_BYTES - 8);
        expect(await readR2Range(objectKey, PART_BYTES - 8, boundaryLength)).toEqual(boundary);
      }
    },
    60_000,
  );

  it("admits four unknown uploads and rejects the fifth immediately", async () => {
    const admission = new UnknownMultipartAdmission(4);
    const bucket = new FaultBucket();
    const store = new R2ArtifactStore(bucket, { admission });
    const streams = Array.from({ length: 4 }, () => blockingStream());
    const writes = streams.map((source, index) =>
      store.write(input(key(`admitted-${index}`), source.stream, async () => undefined)),
    );

    await waitFor(() => admission.activeCount === 4);
    const fifthKey = key("admission-failed");
    const fifthSource = blockingStream();
    await expect(
      store.write(input(fifthKey, fifthSource.stream, async () => undefined)),
    ).rejects.toMatchObject({ code: "ADMISSION_EXCEEDED" });
    expect(fifthSource.stream.locked).toBe(false);

    const knownKey = key("known-during-admission");
    await expect(
      store.write({
        key: knownKey,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([1]));
            controller.close();
          },
        }),
        contentLength: 1,
        maxBytes: 64 * MiB,
        signal: new AbortController().signal,
        onMultipartCreated: async () => undefined,
      }),
    ).resolves.toMatchObject({ size: 1 });

    for (const source of streams) {
      source.close();
    }
    const results = await Promise.all(writes);
    expect(results.map((result) => result.size)).toEqual([1, 1, 1, 1]);
    expect(bucket.peakActiveParts).toBe(4);
    expect(streams.every((source) => !source.stream.locked)).toBe(true);
    expect(admission.activeCount).toBe(0);
    fifthSource.close();
  });

  it("releases admission after an unknown reader failure and cancellation", async () => {
    const admission = new UnknownMultipartAdmission(1);
    const store = new R2ArtifactStore(env.R2_ARTIFACTS, { admission });
    const failing = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("unknown reader failure"));
      },
    });
    await expect(
      store.write(input(key("unknown-reader-error"), failing, async () => undefined)),
    ).rejects.toMatchObject({ code: "READER_ERROR" });
    expect(failing.locked).toBe(false);
    expect(admission.activeCount).toBe(0);

    const controller = new AbortController();
    const source = blockingStream();
    const cancelledWrite = store.write({
      ...input(key("unknown-cancel"), source.stream, async () => undefined),
      signal: controller.signal,
    });
    await waitFor(() => admission.activeCount === 1);
    controller.abort();
    await expect(cancelledWrite).rejects.toMatchObject({ code: "ABORTED" });
    expect(admission.activeCount).toBe(0);
    expect(source.stream.locked).toBe(false);
    source.close();

    const success = patternStream(1, [1]);
    await expect(
      store.write(input(key("after-slot-release"), success.stream, async () => undefined)),
    ).resolves.toMatchObject({ size: 1 });
  });
});
