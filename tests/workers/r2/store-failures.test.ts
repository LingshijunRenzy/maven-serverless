import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";

import { UnknownMultipartAdmission } from "../../../src/adapters/r2/multipart";
import { R2ArtifactStore } from "../../../src/adapters/r2/store";
import { fillPattern } from "../../fixtures/r2-digests";
import { blockingStream, bytesStream, FaultBucket, MiB, patternStream, waitFor } from "./helpers";

const namespace = `cp04-failures-${crypto.randomUUID()}`;
const trackedKeys = new Set<string>();

function key(label: string): string {
  const value = `${namespace}/${label}-${crypto.randomUUID()}`;
  trackedKeys.add(value);
  return value;
}

function unknownInput(
  objectKey: string,
  body: ReadableStream<Uint8Array>,
  callback: (multipartId: string) => Promise<void>,
  maxBytes = 64 * MiB,
) {
  return {
    key: objectKey,
    body,
    contentLength: null,
    maxBytes,
    signal: new AbortController().signal,
    onMultipartCreated: callback,
  };
}

describe("R2ArtifactStore multipart failure cleanup", { concurrent: false }, () => {
  afterEach(async () => {
    for (const objectKey of trackedKeys) {
      await env.R2_ARTIFACTS.delete(objectKey);
    }
    trackedKeys.clear();
  });

  it("maps create failure without callback, part, complete, or object", async () => {
    const bucket = new FaultBucket({ failCreate: true });
    const store = new R2ArtifactStore(bucket);
    const objectKey = key("create-failure");
    const source = patternStream(1, [1]);
    let callbacks = 0;

    await expect(
      store.write(
        unknownInput(objectKey, source.stream, async () => {
          callbacks += 1;
        }),
      ),
    ).rejects.toMatchObject({ code: "MULTIPART_CREATE_FAILED" });

    expect(callbacks).toBe(0);
    expect(bucket.events).toEqual(["create"]);
    expect(await env.R2_ARTIFACTS.head(objectKey)).toBeNull();
  });

  it("aborts immediately when onMultipartCreated fails", async () => {
    const bucket = new FaultBucket();
    const store = new R2ArtifactStore(bucket);
    const objectKey = key("callback-failure");
    const source = patternStream(1, [1]);

    await expect(
      store.write(
        unknownInput(objectKey, source.stream, async () => {
          throw new Error("journal write failed");
        }),
      ),
    ).rejects.toMatchObject({ code: "MULTIPART_CALLBACK_FAILED" });

    expect(bucket.events).toEqual(["create", "abort"]);
    expect(bucket.partSizes).toEqual([]);
    expect(source.stream.locked).toBe(false);
    expect(await env.R2_ARTIFACTS.head(objectKey)).toBeNull();
  });

  it("aborts after uploadPart failure and never completes an object", async () => {
    const bucket = new FaultBucket({ failPartNumber: 2 });
    const store = new R2ArtifactStore(bucket);
    const objectKey = key("part-failure");
    const source = patternStream(5 * MiB + 1, [5 * MiB - 1, 2]);

    await expect(
      store.write(unknownInput(objectKey, source.stream, async () => undefined)),
    ).rejects.toMatchObject({ code: "MULTIPART_PART_FAILED" });

    expect(bucket.partSizes).toEqual([5 * MiB, 1]);
    expect(bucket.completeCount).toBe(0);
    expect(bucket.abortCount).toBeGreaterThanOrEqual(1);
    expect(source.stream.locked).toBe(false);
    expect(await env.R2_ARTIFACTS.head(objectKey)).toBeNull();
  });

  it("aborts an existing multipart when the reader fails after the first part", async () => {
    const bucket = new FaultBucket();
    const store = new R2ArtifactStore(bucket);
    const objectKey = key("reader-after-part");
    let pulled = false;
    const source = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (!pulled) {
            pulled = true;
            const chunk = new Uint8Array(5 * MiB + 1);
            fillPattern(chunk, 0);
            controller.enqueue(chunk);
            return;
          }
          controller.error(new Error("reader failed after multipart started"));
        },
      },
      { highWaterMark: 0 },
    );

    await expect(
      store.write(unknownInput(objectKey, source, async () => undefined)),
    ).rejects.toMatchObject({ code: "READER_ERROR" });

    expect(bucket.partSizes).toEqual([5 * MiB]);
    expect(bucket.completeCount).toBe(0);
    expect(bucket.abortCount).toBe(1);
    expect(source.locked).toBe(false);
    expect(await env.R2_ARTIFACTS.head(objectKey)).toBeNull();
  });

  it("aborts after complete failure and never returns StoredObject", async () => {
    const bucket = new FaultBucket({ failComplete: true });
    const store = new R2ArtifactStore(bucket);
    const objectKey = key("complete-failure");
    const source = patternStream(1, [1]);

    await expect(
      store.write(unknownInput(objectKey, source.stream, async () => undefined)),
    ).rejects.toMatchObject({ code: "MULTIPART_COMPLETE_FAILED" });

    expect(bucket.completeCount).toBe(1);
    expect(bucket.abortCount).toBeGreaterThanOrEqual(1);
    expect(source.stream.locked).toBe(false);
    expect(await env.R2_ARTIFACTS.head(objectKey)).toBeNull();
  });

  it("preserves the primary failure when abort itself rejects", async () => {
    const bucket = new FaultBucket({ failAbortAfterDelegate: true });
    const store = new R2ArtifactStore(bucket);
    const objectKey = key("abort-failure");
    const source = patternStream(1, [1]);

    await expect(
      store.write(
        unknownInput(objectKey, source.stream, async () => {
          throw new Error("callback failed before abort");
        }),
      ),
    ).rejects.toMatchObject({ code: "MULTIPART_CALLBACK_FAILED" });

    expect(bucket.events).toEqual(["create", "abort"]);
    expect(await env.R2_ARTIFACTS.head(objectKey)).toBeNull();
  });

  it("rejects unknown data above the actual max and releases admission", async () => {
    const admission = new UnknownMultipartAdmission(1);
    const bucket = new FaultBucket();
    const store = new R2ArtifactStore(bucket, { admission });
    const objectKey = key("unknown-oversize");
    const size = 5 * MiB + 5;
    const source = patternStream(size, [5 * MiB + 4, 1]);

    await expect(
      store.write(unknownInput(objectKey, source.stream, async () => undefined, 5 * MiB + 4)),
    ).rejects.toMatchObject({ code: "BODY_TOO_LARGE" });

    expect(admission.activeCount).toBe(0);
    expect(bucket.completeCount).toBe(0);
    expect(bucket.abortCount).toBeGreaterThanOrEqual(1);
    expect(source.stream.locked).toBe(false);
    expect(await env.R2_ARTIFACTS.head(objectKey)).toBeNull();
  });

  it("cancels an in-flight multipart upload and cancels the source", async () => {
    const bucket = new FaultBucket();
    const admission = new UnknownMultipartAdmission(1);
    const store = new R2ArtifactStore(bucket, { admission });
    const objectKey = key("in-flight-cancel");
    const source = blockingStream();
    const controller = new AbortController();
    const write = store.write({
      ...unknownInput(objectKey, source.stream, async () => undefined),
      signal: controller.signal,
    });

    await waitFor(() => admission.activeCount === 1);
    controller.abort();
    await expect(write).rejects.toMatchObject({ code: "ABORTED" });

    expect(admission.activeCount).toBe(0);
    expect(bucket.abortCount).toBe(0);
    source.close();
    expect(await env.R2_ARTIFACTS.head(objectKey)).toBeNull();
  });

  it("aborts a multipart already created when cancellation occurs during a part", async () => {
    const gate = Promise.withResolvers<void>();
    const bucket = new FaultBucket();
    const originalCreate = bucket.createMultipartUpload.bind(bucket);
    bucket.createMultipartUpload = async (objectKey: string) => {
      const upload = await originalCreate(objectKey);
      const originalPart = upload.uploadPart.bind(upload);
      upload.uploadPart = async (partNumber: number, value: Uint8Array) => {
        bucket.events.push("part-gated");
        await gate.promise;
        return originalPart(partNumber, value);
      };
      return upload;
    };
    const store = new R2ArtifactStore(bucket);
    const objectKey = key("cancel-during-part");
    const source = patternStream(1, [1]);
    const controller = new AbortController();
    const write = store.write({
      ...unknownInput(objectKey, source.stream, async () => undefined),
      signal: controller.signal,
    });

    await waitFor(() => bucket.events.includes("part-gated"));
    controller.abort();
    gate.resolve();

    await expect(write).rejects.toMatchObject({ code: "ABORTED" });
    expect(bucket.abortCount).toBeGreaterThanOrEqual(1);
    expect(await env.R2_ARTIFACTS.head(objectKey)).toBeNull();
  });

  it("supports the explicit abortMultipart port for GC retries", async () => {
    const bucket = new FaultBucket();
    const store = new R2ArtifactStore(bucket);
    const objectKey = key("explicit-abort");
    const upload = await env.R2_ARTIFACTS.createMultipartUpload(objectKey);

    await store.abortMultipart(objectKey, upload.uploadId);

    expect(bucket.abortCount).toBe(1);
    expect(await env.R2_ARTIFACTS.head(objectKey)).toBeNull();
  });

  it("treats only a typed NoSuchUpload as a successful multipart abort", async () => {
    const bucket = new FaultBucket();
    bucket.resumeMultipartUpload = (objectKey: string, uploadId: string) => ({
      uploadId,
      async uploadPart() {
        throw new Error(`unexpected uploadPart for ${objectKey}`);
      },
      async complete() {
        throw new Error(`unexpected complete for ${objectKey}`);
      },
      async abort() {
        throw Object.assign(new Error("The specified multipart upload does not exist."), {
          code: "NoSuchUpload",
        });
      },
    });
    const store = new R2ArtifactStore(bucket);

    await expect(
      store.abortMultipart(key("confirmed-missing"), "missing-upload"),
    ).resolves.toBeUndefined();
  });

  it("propagates an untyped multipart abort failure", async () => {
    const bucket = new FaultBucket();
    bucket.resumeMultipartUpload = (objectKey: string, uploadId: string) => ({
      uploadId,
      async uploadPart() {
        throw new Error(`unexpected uploadPart for ${objectKey}`);
      },
      async complete() {
        throw new Error(`unexpected complete for ${objectKey}`);
      },
      async abort() {
        throw new Error("R2 permission denied");
      },
    });
    const store = new R2ArtifactStore(bucket);

    await expect(
      store.abortMultipart(key("untyped-abort-failure"), "failed-upload"),
    ).rejects.toMatchObject({
      code: "MULTIPART_ABORT_FAILED",
    });
  });

  it("rejects invalid keys and a null body with a positive known length", async () => {
    const store = new R2ArtifactStore(env.R2_ARTIFACTS);
    await expect(
      store.write({
        key: "",
        body: bytesStream(new Uint8Array()),
        contentLength: 0,
        maxBytes: 64 * MiB,
        signal: new AbortController().signal,
        onMultipartCreated: async () => undefined,
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

    await expect(
      store.write({
        key: key("null-positive"),
        body: null,
        contentLength: 1,
        maxBytes: 64 * MiB,
        signal: new AbortController().signal,
        onMultipartCreated: async () => undefined,
      }),
    ).rejects.toMatchObject({ code: "LENGTH_MISMATCH" });
  });
});
