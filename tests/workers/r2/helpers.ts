import { env } from "cloudflare:workers";

import type {
  ArtifactBucketPort,
  MultipartUploadPort,
  R2ReadObject,
  R2StoredObject,
} from "../../../src/adapters/r2/store";
import { fillPattern } from "../../fixtures/r2-digests";

export const MiB = 1024 * 1024;
export const PART_BYTES = 5 * MiB;

export interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

export function deferred<T>(): Deferred<T> {
  let resolvePromise: (value: T) => void = () => undefined;
  let rejectPromise: (reason?: unknown) => void = () => undefined;
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

export interface PatternStream {
  readonly stream: ReadableStream<Uint8Array>;
  readonly pulledChunks: number;
  readonly pulledBytes: number;
  readonly cancelled: boolean;
}

export function patternStream(size: number, chunkSizes: readonly number[]): PatternStream {
  let offset = 0;
  let chunkIndex = 0;
  let pulledChunks = 0;
  let pulledBytes = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (offset >= size) {
          controller.close();
          return;
        }
        const candidate = chunkSizes[chunkIndex % chunkSizes.length] ?? 65_536;
        chunkIndex += 1;
        const length = Math.min(candidate, size - offset);
        const chunk = new Uint8Array(length);
        fillPattern(chunk, offset);
        offset += length;
        pulledChunks += 1;
        pulledBytes += length;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return {
    stream,
    get pulledChunks() {
      return pulledChunks;
    },
    get pulledBytes() {
      return pulledBytes;
    },
    get cancelled() {
      return cancelled;
    },
  };
}

export function bytesStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

export interface BlockingStream {
  readonly stream: ReadableStream<Uint8Array>;
  readonly closed: boolean;
  readonly cancelled: boolean;
  close(): void;
  fail(reason: unknown): void;
}

export function blockingStream(initialBytes = new Uint8Array([0x41])): BlockingStream {
  let controllerReference: ReadableStreamDefaultController<Uint8Array> | null = null;
  let closed = false;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerReference = controller;
      if (initialBytes.byteLength > 0) {
        controller.enqueue(initialBytes);
      }
    },
    cancel() {
      cancelled = true;
      closed = true;
    },
  });
  return {
    stream,
    get closed() {
      return closed;
    },
    get cancelled() {
      return cancelled;
    },
    close() {
      if (!closed) {
        closed = true;
        controllerReference?.close();
      }
    },
    fail(reason: unknown) {
      if (!closed) {
        closed = true;
        controllerReference?.error(reason);
      }
    },
  };
}

export function readerErrorStream(
  firstChunk: Uint8Array,
  error: Error,
): { readonly stream: ReadableStream<Uint8Array>; readonly pulls: () => number } {
  let pulls = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      if (pulls === 1) {
        controller.enqueue(firstChunk);
        return;
      }
      controller.error(error);
    },
  });
  return { stream, pulls: () => pulls };
}

export interface FaultBucketOptions {
  readonly putGate?: Promise<void>;
  readonly failPut?: boolean;
  readonly failCreate?: boolean;
  readonly failPartNumber?: number;
  readonly failComplete?: boolean;
  readonly failAbortAfterDelegate?: boolean;
}

export class FaultBucket implements ArtifactBucketPort {
  readonly events: string[] = [];
  readonly partSizes: number[] = [];
  readonly deletedKeys: string[] = [];
  readonly #inner: R2Bucket;
  readonly #options: FaultBucketOptions;
  #activeParts = 0;
  #peakActiveParts = 0;
  #multipart: TrackingMultipart | null = null;

  constructor(options: FaultBucketOptions = {}, inner: R2Bucket = env.R2_ARTIFACTS) {
    this.#inner = inner;
    this.#options = options;
  }

  get peakActiveParts(): number {
    return this.#peakActiveParts;
  }

  get abortCount(): number {
    return this.events.filter((event) => event === "abort").length;
  }

  get completeCount(): number {
    return this.events.filter((event) => event === "complete").length;
  }

  get createCount(): number {
    return this.events.filter((event) => event === "create").length;
  }

  async put(key: string, value: ReadableStream<Uint8Array> | Uint8Array): Promise<R2StoredObject> {
    this.events.push("put");
    await this.#options.putGate;
    if (this.#options.failPut === true) {
      throw new Error("decorated put failure");
    }
    const object = await this.#inner.put(key, value);
    if (object === null) {
      throw new Error("decorated put unexpectedly returned null");
    }
    return object;
  }

  async head(key: string): Promise<R2StoredObject | null> {
    return this.#inner.head(key);
  }

  async get(
    key: string,
    options?: { readonly range?: { readonly offset: number; readonly length: number } },
  ): Promise<R2ReadObject | null> {
    const object = await this.#inner.get(key, options);
    if (object === null || !("body" in object)) {
      return null;
    }
    return object;
  }

  async delete(key: string): Promise<void> {
    this.deletedKeys.push(key);
    await this.#inner.delete(key);
  }

  async createMultipartUpload(key: string): Promise<MultipartUploadPort> {
    this.events.push("create");
    if (this.#options.failCreate === true) {
      throw new Error("decorated create failure");
    }
    const upload = await this.#inner.createMultipartUpload(key);
    this.#multipart = new TrackingMultipart(upload, this.#options, this);
    return this.#multipart;
  }

  resumeMultipartUpload(key: string, uploadId: string): MultipartUploadPort {
    return (
      this.#multipart ??
      new TrackingMultipart(this.#inner.resumeMultipartUpload(key, uploadId), this.#options, this)
    );
  }

  markPartStart(): void {
    this.events.push("part");
    this.#activeParts += 1;
    this.#peakActiveParts = Math.max(this.#peakActiveParts, this.#activeParts);
  }

  markPartEnd(): void {
    this.#activeParts -= 1;
  }
}

class TrackingMultipart implements MultipartUploadPort {
  readonly uploadId: string;
  readonly #inner: R2MultipartUpload;
  readonly #options: FaultBucketOptions;
  readonly #tracker: FaultBucket;

  constructor(inner: R2MultipartUpload, options: FaultBucketOptions, tracker: FaultBucket) {
    this.#inner = inner;
    this.#options = options;
    this.#tracker = tracker;
    this.uploadId = inner.uploadId;
  }

  async uploadPart(partNumber: number, value: Uint8Array): Promise<R2UploadedPart> {
    this.#tracker.markPartStart();
    this.#tracker.partSizes.push(value.byteLength);
    try {
      if (this.#options.failPartNumber === partNumber) {
        throw new Error(`decorated part ${partNumber} failure`);
      }
      return await this.#inner.uploadPart(partNumber, value);
    } finally {
      this.#tracker.markPartEnd();
    }
  }

  async complete(parts: readonly R2UploadedPart[]): Promise<R2StoredObject> {
    this.#tracker.events.push("complete");
    if (this.#options.failComplete === true) {
      throw new Error("decorated complete failure");
    }
    return this.#inner.complete([...parts]);
  }

  async abort(): Promise<void> {
    this.#tracker.events.push("abort");
    await this.#inner.abort();
    if (this.#options.failAbortAfterDelegate === true) {
      throw new Error("decorated abort failure");
    }
  }
}

export async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("condition was not reached");
}

export async function readR2Range(
  key: string,
  offset: number,
  length: number,
): Promise<Uint8Array> {
  const object = await env.R2_ARTIFACTS.get(key, { range: { offset, length } });
  if (object === null || !("body" in object)) {
    throw new Error("R2 range read did not return a body");
  }
  return new Uint8Array(await new Response(object.body).arrayBuffer());
}
