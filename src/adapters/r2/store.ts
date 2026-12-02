import type {
  ArtifactStore,
  ArtifactStoreWriteInput,
  StoredObject,
} from "../../domain/publication";
import type { Digests } from "../../domain/types";
import { artifactStoreError, isArtifactStoreError } from "./errors";
import { RunningDigests } from "./hash";
import {
  defaultUnknownMultipartAdmission,
  type MultipartCapableBucketPort,
  type MultipartUploadPort,
  type UnknownMultipartAdmission,
  writeUnknownLength,
} from "./multipart";
import { pumpKnownLength } from "./pump";

export type { ArtifactStoreError, ArtifactStoreErrorCode } from "./errors";
export type {
  MultipartUploadPort,
  UnknownMultipartAdmission,
} from "./multipart";

const textEncoder = new TextEncoder();
const MAX_KEY_BYTES = 1_024;

export interface R2StoredObject {
  readonly size: number;
  readonly etag: string;
}

export interface R2ReadObject extends R2StoredObject {
  readonly body: ReadableStream<Uint8Array>;
}

export interface ArtifactBucketPort extends MultipartCapableBucketPort {
  put(key: string, value: ReadableStream<Uint8Array> | Uint8Array): Promise<R2StoredObject>;
  head(key: string): Promise<R2StoredObject | null>;
  get(
    key: string,
    options?: {
      readonly range?: {
        readonly offset: number;
        readonly length: number;
      };
    },
  ): Promise<R2ReadObject | null>;
  delete(key: string): Promise<void>;
  resumeMultipartUpload(key: string, uploadId: string): MultipartUploadPort;
}

export interface R2ArtifactStoreOptions {
  readonly admission?: UnknownMultipartAdmission;
}

interface Settled<T> {
  readonly kind: "fulfilled" | "rejected";
  readonly value?: T;
  readonly reason?: unknown;
}

function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  return promise.then(
    (value) => ({ kind: "fulfilled", value }),
    (reason: unknown) => ({ kind: "rejected", reason }),
  );
}

function validKey(key: string): boolean {
  if (typeof key !== "string") {
    return false;
  }
  const byteLength = textEncoder.encode(key).byteLength;
  return byteLength >= 1 && byteLength <= MAX_KEY_BYTES;
}

function validLimit(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function validateWriteInput(input: ArtifactStoreWriteInput): void {
  if (
    input === null ||
    typeof input !== "object" ||
    !validKey(input.key) ||
    !validLimit(input.maxBytes) ||
    (input.contentLength !== null &&
      (!Number.isSafeInteger(input.contentLength) || input.contentLength < 0)) ||
    !(input.signal instanceof AbortSignal) ||
    typeof input.onMultipartCreated !== "function"
  ) {
    throw artifactStoreError("INVALID_ARGUMENT", "Artifact upload input is invalid");
  }
  if (input.contentLength !== null && input.contentLength > input.maxBytes) {
    throw artifactStoreError("BODY_TOO_LARGE", "Declared content length exceeds the byte limit");
  }
  if (input.signal.aborted) {
    throw artifactStoreError("ABORTED", "Artifact upload was aborted", input.signal.reason);
  }
}

function mapPutFailure(reason: unknown, signal: AbortSignal) {
  return signal.aborted
    ? artifactStoreError("ABORTED", "Artifact upload was aborted", reason)
    : artifactStoreError("R2_WRITE_ERROR", "R2 could not complete the object", reason);
}

function confirmedMissingMultipart(error: unknown): boolean {
  if (error === null || typeof error !== "object") {
    return false;
  }
  const code = Reflect.get(error, "code");
  const name = Reflect.get(error, "name");
  if (code === "NoSuchUpload" || name === "NoSuchUpload") {
    return true;
  }
  const message = error instanceof Error ? error.message.trim() : "";
  return /^the specified multipart upload does not exist\.?$/iu.test(message);
}

function toStoredObject(
  key: string,
  expectedSize: number,
  digests: Digests,
  object: R2StoredObject,
): StoredObject {
  if (object.size !== expectedSize) {
    throw artifactStoreError(
      "R2_SIZE_MISMATCH",
      "R2 stored a different byte count than the request body",
    );
  }
  return {
    key,
    size: expectedSize,
    digests,
    r2Etag: object.etag,
  };
}

export class R2ArtifactStore implements ArtifactStore {
  readonly #bucket: ArtifactBucketPort;
  readonly #admission: UnknownMultipartAdmission;

  constructor(bucket: ArtifactBucketPort, options: R2ArtifactStoreOptions = {}) {
    this.#bucket = bucket;
    this.#admission = options.admission ?? defaultUnknownMultipartAdmission;
  }

  async write(input: ArtifactStoreWriteInput): Promise<StoredObject> {
    validateWriteInput(input);
    if (input.body === null) {
      if (input.contentLength !== null && input.contentLength !== 0) {
        throw artifactStoreError(
          "LENGTH_MISMATCH",
          "A null request body requires a zero or absent content length",
        );
      }
      return this.#writeKnownLength(input, 0, null);
    }
    if (input.contentLength !== null) {
      return this.#writeKnownLength(input, input.contentLength, input.body);
    }

    const release = this.#admission.tryAcquire();
    if (release === null) {
      throw artifactStoreError("ADMISSION_EXCEEDED", "Too many unknown-length uploads are active");
    }
    try {
      let reader: ReadableStreamDefaultReader<Uint8Array>;
      try {
        reader = input.body.getReader();
      } catch (error) {
        throw artifactStoreError("READER_ERROR", "Request body stream could not be read", error);
      }
      return await writeUnknownLength(this.#bucket, input, reader);
    } finally {
      release();
    }
  }

  async head(key: string): Promise<{ size: number; r2Etag: string } | null> {
    if (!validKey(key)) {
      throw artifactStoreError("INVALID_ARGUMENT", "Artifact key is invalid");
    }
    try {
      const object = await this.#bucket.head(key);
      return object === null ? null : { size: object.size, r2Etag: object.etag };
    } catch (error) {
      throw artifactStoreError("R2_READ_ERROR", "Could not read R2 object metadata", error);
    }
  }

  async read(
    key: string,
    range?: { readonly offset: number; readonly length: number },
  ): Promise<{ body: ReadableStream<Uint8Array>; fullSize: number } | null> {
    if (
      !validKey(key) ||
      (range !== undefined &&
        (!Number.isSafeInteger(range.offset) ||
          range.offset < 0 ||
          !Number.isSafeInteger(range.length) ||
          range.length < 1))
    ) {
      throw artifactStoreError("INVALID_ARGUMENT", "Artifact read input is invalid");
    }
    try {
      const object = await this.#bucket.get(key, range === undefined ? undefined : { range });
      if (object === null) {
        return null;
      }
      if (range === undefined) {
        return { body: object.body, fullSize: object.size };
      }
      const head = await this.#bucket.head(key);
      if (head === null) {
        throw artifactStoreError("R2_READ_ERROR", "R2 object disappeared while reading a range");
      }
      return { body: object.body, fullSize: head.size };
    } catch (error) {
      if (isArtifactStoreError(error)) {
        throw error;
      }
      throw artifactStoreError("R2_READ_ERROR", "Could not read the R2 object", error);
    }
  }

  async delete(key: string): Promise<void> {
    if (!validKey(key)) {
      throw artifactStoreError("INVALID_ARGUMENT", "Artifact key is invalid");
    }
    try {
      await this.#bucket.delete(key);
    } catch (error) {
      throw artifactStoreError("R2_DELETE_ERROR", "Could not delete the R2 object", error);
    }
  }

  async abortMultipart(key: string, multipartId: string): Promise<void> {
    if (!validKey(key) || multipartId.length < 1 || multipartId.length > 1_024) {
      throw artifactStoreError("INVALID_ARGUMENT", "Multipart cleanup input is invalid");
    }
    try {
      await this.#bucket.resumeMultipartUpload(key, multipartId).abort();
    } catch (error) {
      if (confirmedMissingMultipart(error)) {
        return;
      }
      throw artifactStoreError(
        "MULTIPART_ABORT_FAILED",
        "Could not abort the R2 multipart upload",
        error,
      );
    }
  }

  async #writeKnownLength(
    input: ArtifactStoreWriteInput,
    contentLength: number,
    body: ReadableStream<Uint8Array> | null,
  ): Promise<StoredObject> {
    const fixedLength = new FixedLengthStream(contentLength);
    const fixedLengthWriter = fixedLength.writable.getWriter();
    const digests = RunningDigests.create();
    const reader =
      body?.getReader() ??
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      }).getReader();

    const putSettlement = settle(
      Promise.resolve().then(() => this.#bucket.put(input.key, fixedLength.readable)),
    );
    const monitorPut = putSettlement.then(async (outcome) => {
      if (outcome.kind === "rejected") {
        await reader.cancel(outcome.reason).catch(() => undefined);
        await fixedLengthWriter.abort(outcome.reason).catch(() => undefined);
        await digests.abort();
      }
    });
    const pumpSettlement = settle(
      pumpKnownLength({
        reader,
        fixedLengthWriter,
        digests,
        declaredLength: contentLength,
        signal: input.signal,
      }),
    );

    const [putOutcome, pumpOutcome] = await Promise.all([putSettlement, pumpSettlement]);
    await monitorPut;

    if (pumpOutcome.kind === "rejected") {
      throw pumpOutcome.reason;
    }
    if (putOutcome.kind === "rejected") {
      throw mapPutFailure(putOutcome.reason, input.signal);
    }
    const digestsValue = pumpOutcome.value;
    const object = putOutcome.value;
    if (digestsValue === undefined || object === undefined) {
      throw artifactStoreError("R2_WRITE_ERROR", "R2 write did not produce a completed object");
    }
    return toStoredObject(input.key, contentLength, digestsValue, object);
  }
}
