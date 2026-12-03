import { setImmediate } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

import {
  type UploadCatalogPort,
  UploadService,
  type UploadServiceError,
} from "../../src/application/upload";
import { classifyMavenPath, type MavenMetadataClassification } from "../../src/domain/maven-path";
import { MAVEN_METADATA_MAX_BYTES } from "../../src/domain/metadata";
import { parseDecodedLogicalPath } from "../../src/domain/path";
import type {
  ArtifactStore,
  ArtifactStoreWriteInput,
  AuthorizedUpload,
  PublishOutcome,
  StoredObject,
  UploadOperation,
  WriteConditions,
} from "../../src/domain/publication";

const metadataPath = parseDecodedLogicalPath("com/acme/demo/maven-metadata.xml");
const classification = classifyMavenPath(metadataPath);

if (classification.kind !== "metadata") {
  throw new Error("Metadata test path must classify as metadata");
}
const metadataClassification: MavenMetadataClassification = classification;

class BoundaryCatalog implements UploadCatalogPort {
  reserveCalls = 0;

  constructor(readonly boundary: Error) {}

  async reserve(_input: AuthorizedUpload): Promise<UploadOperation> {
    this.reserveCalls += 1;
    throw this.boundary;
  }

  async markUploading(_id: string, _multipartId: string | null): Promise<void> {
    throw new Error("Unexpected markUploading call");
  }

  async renewUploadLease(_id: string): Promise<void> {
    throw new Error("Unexpected renewUploadLease call");
  }

  async recordMultipartId(_id: string, _multipartId: string): Promise<void> {
    throw new Error("Unexpected recordMultipartId call");
  }

  async markObjectReady(_id: string, _object: StoredObject): Promise<void> {
    throw new Error("Unexpected markObjectReady call");
  }

  async markFailed(_id: string): Promise<void> {
    throw new Error("Unexpected markFailed call");
  }

  async publish(_id: string, _conditions: WriteConditions): Promise<PublishOutcome> {
    throw new Error("Unexpected publish call");
  }

  async findOperation(_id: string): Promise<UploadOperation | null> {
    throw new Error("Unexpected findOperation call");
  }
}

class UnusedArtifactStore implements ArtifactStore {
  async write(_input: ArtifactStoreWriteInput): Promise<StoredObject> {
    throw new Error("Unexpected artifact write");
  }

  async head(_key: string): Promise<{ size: number; r2Etag: string } | null> {
    throw new Error("Unexpected artifact head");
  }

  async read(
    _key: string,
    _range?: { offset: number; length: number },
  ): Promise<{ body: ReadableStream<Uint8Array>; fullSize: number } | null> {
    throw new Error("Unexpected artifact read");
  }

  async delete(_key: string): Promise<void> {
    throw new Error("Unexpected artifact delete");
  }

  async abortMultipart(_key: string, _multipartId: string): Promise<void> {
    throw new Error("Unexpected multipart abort");
  }
}

function uploadMetadata(
  body: ReadableStream<Uint8Array> | null,
  contentLength: number | null,
  signal: AbortSignal,
  boundary: Error,
): { readonly catalog: BoundaryCatalog; readonly result: Promise<unknown> } {
  const catalog = new BoundaryCatalog(boundary);
  const result = new UploadService({
    catalog,
    store: new UnusedArtifactStore(),
    leaseScheduler: {
      wait(_delayMs: number, schedulerSignal: AbortSignal) {
        return new Promise<void>((_resolve, reject) => {
          if (schedulerSignal.aborted) {
            reject(schedulerSignal.reason);
          }
        });
      },
    },
  }).upload({
    actorRole: "service",
    actorTokenId: "t_0000000000000000",
    body,
    classification: metadataClassification,
    contentLength,
    createOnly: false,
    gcBacklogLimit: 1_000,
    ifMatch: null,
    maxBytes: MAVEN_METADATA_MAX_BYTES,
    path: metadataPath,
    repository: {
      allowRedeploy: true,
      id: "repository-id",
      revision: 1,
      slug: "metadata-test",
      status: "active",
      versionPolicy: "mixed",
      visibility: "private",
    },
    signal,
  });
  return { catalog, result };
}

function forceGarbageCollection(): () => void {
  setFlagsFromString("--expose-gc");
  const candidate: unknown = runInNewContext("gc");
  if (typeof candidate !== "function") {
    throw new Error("Could not expose garbage collection for the metadata retention probe");
  }
  return () => (candidate as () => void)();
}

async function settledHeapUsed(collectGarbage: () => void): Promise<number> {
  collectGarbage();
  await setImmediate();
  collectGarbage();
  await setImmediate();
  return process.memoryUsage().heapUsed;
}

function metadataFixtureBytes(): Uint8Array {
  const prefix = "<metadata><groupId>com.acme</groupId><artifactId>demo</artifactId><padding>";
  const suffix = "</padding></metadata>";
  const paddingLength = MAVEN_METADATA_MAX_BYTES - prefix.length - suffix.length;
  return new TextEncoder().encode(`${prefix}${"x".repeat(paddingLength)}${suffix}`);
}

describe("metadata preprocessing", () => {
  it("retains bounded storage for legal metadata delivered as one byte per chunk", async () => {
    const bytes = metadataFixtureBytes();
    const eofRead = Promise.withResolvers<void>();
    const eofRelease = Promise.withResolvers<void>();
    let offset = 0;
    let eofRequested = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (offset < bytes.byteLength) {
            const nextOffset = offset + 1;
            controller.enqueue(bytes.subarray(offset, nextOffset));
            offset = nextOffset;
            return;
          }
          if (!eofRequested) {
            eofRequested = true;
            eofRead.resolve();
          }
          return eofRelease.promise.then(() => controller.close());
        },
      },
      { highWaterMark: 0 },
    );
    const boundary = new Error("metadata resource boundary reached");
    const collectGarbage = forceGarbageCollection();
    const before = await settledHeapUsed(collectGarbage);
    const upload = uploadMetadata(body, bytes.byteLength, new AbortController().signal, boundary);
    const observedResult = upload.result.catch((error: unknown) => error);

    try {
      await eofRead.promise;
      expect(offset).toBe(bytes.byteLength);
      const retainedBytes = (await settledHeapUsed(collectGarbage)) - before;
      expect(retainedBytes).toBeLessThan(64 * 1024 * 1024);
    } finally {
      eofRelease.resolve();
    }

    await expect(observedResult).resolves.toBe(boundary);
  }, 30_000);

  it("cancels the source and releases the reader when the request signal aborts", async () => {
    const readBlocked = Promise.withResolvers<void>();
    const cancelled = Promise.withResolvers<unknown>();
    let sentFirstChunk = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (!sentFirstChunk) {
            sentFirstChunk = true;
            controller.enqueue(new TextEncoder().encode("<"));
            return;
          }
          readBlocked.resolve();
          return new Promise<void>(() => undefined);
        },
        cancel(reason) {
          cancelled.resolve(reason);
        },
      },
      { highWaterMark: 0 },
    );
    const controller = new AbortController();
    const failureReason = new Error("private client disconnect details");
    const boundary = new Error("metadata resource boundary reached");
    const upload = uploadMetadata(body, null, controller.signal, boundary);

    await readBlocked.promise;
    controller.abort(failureReason);

    await expect(upload.result).rejects.toMatchObject({
      code: "READER_ERROR",
      message: "Maven metadata reader failed",
    } satisfies Pick<UploadServiceError, "code" | "message">);
    await expect(cancelled.promise).resolves.toBe(failureReason);
    expect(body.locked).toBe(false);
    expect(upload.catalog.reserveCalls).toBe(0);
  });

  it("returns on abort when the reader read and cancel operations never settle", async () => {
    const cancelRelease = Promise.withResolvers<void>();
    let readStarted = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull() {
          readStarted = true;
          return new Promise<void>(() => undefined);
        },
        cancel() {
          return cancelRelease.promise;
        },
      },
      { highWaterMark: 0 },
    );
    const controller = new AbortController();
    const boundary = new Error("metadata resource boundary reached");
    const upload = uploadMetadata(body, null, controller.signal, boundary);

    while (!readStarted) {
      await Promise.resolve();
    }
    controller.abort(new Error("private client disconnect details"));

    const timeout = Promise.withResolvers<{ readonly kind: "timeout" }>();
    const timer = setTimeout(() => timeout.resolve({ kind: "timeout" }), 250);
    const outcome = await Promise.race([
      upload.result.then(
        (value) => ({ kind: "resolved" as const, value }),
        (error: unknown) => ({ kind: "rejected" as const, error }),
      ),
      timeout.promise,
    ]);
    clearTimeout(timer);
    cancelRelease.resolve();

    expect(outcome.kind).toBe("rejected");
    if (outcome.kind === "rejected") {
      expect(outcome.error).toMatchObject({
        code: "READER_ERROR",
        message: "Maven metadata reader failed",
      } satisfies Pick<UploadServiceError, "code" | "message">);
    }
    expect(upload.catalog.reserveCalls).toBe(0);
  });

  it("cancels and releases before reading when Content-Length already exceeds the limit", async () => {
    const cancelled = Promise.withResolvers<void>();
    let pullCalls = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull() {
          pullCalls += 1;
        },
        cancel() {
          cancelled.resolve();
        },
      },
      { highWaterMark: 0 },
    );
    const boundary = new Error("metadata resource boundary reached");
    const upload = uploadMetadata(
      body,
      MAVEN_METADATA_MAX_BYTES + 1,
      new AbortController().signal,
      boundary,
    );

    await expect(upload.result).rejects.toMatchObject({ code: "BODY_TOO_LARGE" });
    await expect(cancelled.promise).resolves.toBeUndefined();
    expect(pullCalls).toBe(0);
    expect(body.locked).toBe(false);
    expect(upload.catalog.reserveCalls).toBe(0);
  });

  it("keeps Content-Length oversized precedence when the body is absent", async () => {
    const boundary = new Error("metadata resource boundary reached");
    const upload = uploadMetadata(
      null,
      MAVEN_METADATA_MAX_BYTES + 1,
      new AbortController().signal,
      boundary,
    );

    await expect(upload.result).rejects.toMatchObject({ code: "BODY_TOO_LARGE" });
    expect(upload.catalog.reserveCalls).toBe(0);
  });

  it("maps a reader failure without exposing its details", async () => {
    const sensitiveFailure = new Error("reader secret must not reach the caller");
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          controller.error(sensitiveFailure);
        },
      },
      { highWaterMark: 0 },
    );
    const boundary = new Error("metadata resource boundary reached");
    const upload = uploadMetadata(body, null, new AbortController().signal, boundary);

    const error = await upload.result.catch((failure: unknown) => failure);
    expect(error).toMatchObject({
      code: "READER_ERROR",
      message: "Maven metadata reader failed",
    } satisfies Pick<UploadServiceError, "code" | "message">);
    expect(error).not.toBe(sensitiveFailure);
    expect((error as Error).message).not.toContain("reader secret");
    expect(body.locked).toBe(false);
    expect(upload.catalog.reserveCalls).toBe(0);
  });
});
