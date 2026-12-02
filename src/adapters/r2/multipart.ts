import type { ArtifactStoreWriteInput, StoredObject } from "../../domain/publication";
import type { Digests } from "../../domain/types";
import { ArtifactStoreError, artifactStoreError, isArtifactStoreError } from "./errors";
import { RunningDigests } from "./hash";

export const MULTIPART_PART_BYTES = 5 * 1024 * 1024;
export const MAX_MULTIPARTS_PER_ISOLATE = 4;
const MAX_MULTIPART_PARTS = 10_000;

export interface MultipartUploadPort {
  readonly uploadId: string;
  uploadPart(partNumber: number, value: Uint8Array): Promise<R2UploadedPart>;
  complete(parts: readonly R2UploadedPart[]): Promise<{
    readonly size: number;
    readonly etag: string;
  }>;
  abort(): Promise<void>;
}

export interface MultipartCapableBucketPort {
  createMultipartUpload(key: string): Promise<MultipartUploadPort>;
}

export interface UnknownLengthBucketPort extends MultipartCapableBucketPort {
  put(
    key: string,
    value: ReadableStream<Uint8Array> | Uint8Array,
  ): Promise<{
    readonly size: number;
    readonly etag: string;
  }>;
}

export class UnknownMultipartAdmission {
  readonly #maximum: number;
  #active = 0;

  constructor(maximum = MAX_MULTIPARTS_PER_ISOLATE) {
    if (!Number.isSafeInteger(maximum) || maximum < 1) {
      throw artifactStoreError("INVALID_ARGUMENT", "Admission maximum must be a positive integer");
    }
    this.#maximum = maximum;
  }

  get activeCount(): number {
    return this.#active;
  }

  tryAcquire(): (() => void) | null {
    if (this.#active >= this.#maximum) {
      return null;
    }
    this.#active += 1;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.#active -= 1;
      }
    };
  }
}

export const defaultUnknownMultipartAdmission = new UnknownMultipartAdmission();

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error("Artifact upload was aborted");
}

async function cancelReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  reason: unknown,
): Promise<void> {
  try {
    await reader.cancel(reason);
  } catch {
    // The reader may already be closed or errored.
  }
}

async function readNonEmptyChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<{ readonly done: true } | { readonly done: false; readonly value: Uint8Array }> {
  while (true) {
    if (signal.aborted) {
      throw artifactStoreError("ABORTED", "Artifact upload was aborted", abortReason(signal));
    }
    let result: ReadableStreamReadResult<Uint8Array>;
    try {
      result = await reader.read();
    } catch (error) {
      if (signal.aborted) {
        throw artifactStoreError("ABORTED", "Artifact upload was aborted", error);
      }
      throw artifactStoreError("READER_ERROR", "Request body reader failed", error);
    }
    if (result.done) {
      return { done: true };
    }
    if (result.value.byteLength > 0) {
      return { done: false, value: result.value };
    }
  }
}

export async function writeUnknownLength(
  bucket: UnknownLengthBucketPort,
  input: ArtifactStoreWriteInput,
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<StoredObject> {
  const { key, maxBytes, signal } = input;
  const digests = RunningDigests.create();
  const partBuffer = new Uint8Array(MULTIPART_PART_BYTES);
  const parts: R2UploadedPart[] = [];
  let fillBytes = 0;
  let totalBytes = 0;
  let pendingChunk: Uint8Array | null = null;
  let eof = false;
  let digestsFinished = false;
  const multipartState: { current: MultipartUploadPort | null } = { current: null };
  let multipartCompleted = false;
  let abortPromise: Promise<boolean> | null = null;

  const abortMultipart = (): Promise<boolean> => {
    if (multipartState.current === null || multipartCompleted) {
      return Promise.resolve(true);
    }
    if (abortPromise === null) {
      abortPromise = multipartState.current.abort().then(
        () => true,
        () => false,
      );
    }
    return abortPromise;
  };

  const onAbort = (): void => {
    void cancelReader(reader, abortReason(signal));
    void digests.abort();
    void abortMultipart();
  };

  const ensureMultipart = async (): Promise<MultipartUploadPort> => {
    if (multipartState.current !== null) {
      return multipartState.current;
    }
    try {
      multipartState.current = await bucket.createMultipartUpload(key);
    } catch (error) {
      throw artifactStoreError(
        "MULTIPART_CREATE_FAILED",
        "Could not create the internal multipart upload",
        error,
      );
    }
    try {
      await input.onMultipartCreated(multipartState.current.uploadId);
    } catch (error) {
      throw artifactStoreError(
        "MULTIPART_CALLBACK_FAILED",
        "Could not journal the internal multipart upload",
        error,
      );
    }
    return multipartState.current;
  };

  const uploadBufferedPart = async (length: number): Promise<void> => {
    const upload = await ensureMultipart();
    const partNumber = parts.length + 1;
    if (!Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > MAX_MULTIPART_PARTS) {
      throw artifactStoreError(
        "MULTIPART_PART_FAILED",
        "Internal multipart upload exceeded its part limit",
      );
    }
    try {
      parts.push(await upload.uploadPart(partNumber, partBuffer.subarray(0, length)));
    } catch (error) {
      throw signal.aborted
        ? artifactStoreError("ABORTED", "Artifact upload was aborted", error)
        : artifactStoreError(
            "MULTIPART_PART_FAILED",
            "R2 could not upload an internal multipart part",
            error,
          );
    }
  };

  signal.addEventListener("abort", onAbort, { once: true });

  try {
    if (signal.aborted) {
      throw artifactStoreError("ABORTED", "Artifact upload was aborted", abortReason(signal));
    }

    while (!eof) {
      if (fillBytes === MULTIPART_PART_BYTES) {
        const next =
          pendingChunk === null
            ? await readNonEmptyChunk(reader, signal)
            : { done: false as const, value: pendingChunk };
        pendingChunk = null;
        if (next.done) {
          await uploadBufferedPart(MULTIPART_PART_BYTES);
          fillBytes = 0;
          eof = true;
          break;
        }
        await uploadBufferedPart(MULTIPART_PART_BYTES);
        fillBytes = 0;
        pendingChunk = next.value;
      }

      const next =
        pendingChunk === null
          ? await readNonEmptyChunk(reader, signal)
          : { done: false as const, value: pendingChunk };
      pendingChunk = null;
      if (next.done) {
        eof = true;
        break;
      }
      const chunk = next.value;
      if (totalBytes + chunk.byteLength > maxBytes) {
        throw artifactStoreError("BODY_TOO_LARGE", "Request body exceeded the byte limit");
      }

      let cursor = 0;
      while (cursor < chunk.byteLength) {
        const length = Math.min(MULTIPART_PART_BYTES - fillBytes, chunk.byteLength - cursor);
        const value = chunk.subarray(cursor, cursor + length);
        await digests.write(value);
        partBuffer.set(value, fillBytes);
        fillBytes += length;
        totalBytes += length;
        cursor += length;

        if (fillBytes === MULTIPART_PART_BYTES && cursor < chunk.byteLength) {
          await uploadBufferedPart(MULTIPART_PART_BYTES);
          fillBytes = 0;
        }
      }
    }

    if (fillBytes > 0) {
      await uploadBufferedPart(fillBytes);
      fillBytes = 0;
    }

    let finalDigests: Digests;
    try {
      finalDigests = await digests.finish();
      digestsFinished = true;
    } catch (error) {
      throw isArtifactStoreError(error)
        ? error
        : artifactStoreError("DIGEST_ERROR", "Could not finalize request digests", error);
    }

    let object: { readonly size: number; readonly etag: string };
    if (multipartState.current === null) {
      try {
        object = await bucket.put(key, new Uint8Array(0));
      } catch (error) {
        throw signal.aborted
          ? artifactStoreError("ABORTED", "Artifact upload was aborted", error)
          : artifactStoreError("R2_WRITE_ERROR", "R2 could not store the empty object", error);
      }
    } else {
      try {
        object = await multipartState.current.complete(parts);
      } catch (error) {
        throw signal.aborted
          ? artifactStoreError("ABORTED", "Artifact upload was aborted", error)
          : artifactStoreError(
              "MULTIPART_COMPLETE_FAILED",
              "R2 could not complete the internal multipart upload",
              error,
            );
      }
    }
    multipartCompleted = multipartState.current !== null;
    if (object.size !== totalBytes) {
      throw artifactStoreError(
        "R2_SIZE_MISMATCH",
        "R2 stored a different byte count than the request body",
      );
    }
    return {
      key,
      size: totalBytes,
      digests: finalDigests,
      r2Etag: object.etag,
    };
  } catch (error) {
    const primary = signal.aborted
      ? artifactStoreError("ABORTED", "Artifact upload was aborted", error)
      : error;
    const cleanupSucceeded = await abortMultipart();
    if (!cleanupSucceeded && primary instanceof ArtifactStoreError) {
      throw new ArtifactStoreError(primary.code, primary.message, primary, true);
    }
    throw primary;
  } finally {
    signal.removeEventListener("abort", onAbort);
    if (!eof) {
      await cancelReader(reader, new Error("Artifact upload cleanup"));
    }
    if (!digestsFinished) {
      await digests.abort();
    }
    try {
      reader.releaseLock();
    } catch {
      // A failed read or cancellation may already have released the reader lock.
    }
  }
}
