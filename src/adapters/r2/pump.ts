import type { Digests } from "../../domain/types";
import { ArtifactStoreError, artifactStoreError, isArtifactStoreError } from "./errors";
import type { RunningDigests } from "./hash";

type FixedLengthWriter = WritableStreamDefaultWriter<ArrayBuffer | ArrayBufferView>;

export interface KnownLengthPumpInput {
  readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly fixedLengthWriter: FixedLengthWriter;
  readonly digests: RunningDigests;
  readonly declaredLength: number;
  readonly signal: AbortSignal;
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error("Artifact upload was aborted");
}

function abortedError(cause?: unknown): ArtifactStoreError {
  return artifactStoreError("ABORTED", "Artifact upload was aborted", cause);
}

async function cancelReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  reason: unknown,
): Promise<boolean> {
  try {
    await reader.cancel(reason);
    return true;
  } catch {
    return false;
  }
}

async function abortFixedWriter(writer: FixedLengthWriter, reason: unknown): Promise<boolean> {
  try {
    await writer.abort(reason);
    return true;
  } catch {
    return false;
  }
}

async function readChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal.aborted) {
    throw abortedError(abortReason(signal));
  }
  try {
    return await reader.read();
  } catch (error) {
    if (signal.aborted) {
      throw abortedError(error);
    }
    throw artifactStoreError("READER_ERROR", "Request body reader failed", error);
  }
}

export async function pumpKnownLength(input: KnownLengthPumpInput): Promise<Digests> {
  const { reader, fixedLengthWriter, digests, declaredLength, signal } = input;
  let totalBytes = 0;
  let fixedWriterTerminal = false;
  let succeeded = false;

  const onAbort = (): void => {
    void cancelReader(reader, abortReason(signal));
    void abortFixedWriter(fixedLengthWriter, abortReason(signal));
    void digests.abort();
  };
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    if (signal.aborted) {
      throw abortedError(abortReason(signal));
    }
    while (true) {
      const result = await readChunk(reader, signal);
      if (result.done) {
        break;
      }
      const chunk = result.value;
      if (chunk.byteLength === 0) {
        continue;
      }
      if (totalBytes + chunk.byteLength > declaredLength) {
        throw artifactStoreError(
          "LENGTH_MISMATCH",
          "Request body exceeded the declared content length",
        );
      }
      try {
        await Promise.all([fixedLengthWriter.write(chunk), digests.write(chunk)]);
      } catch (error) {
        if (signal.aborted) {
          throw abortedError(error);
        }
        throw isArtifactStoreError(error)
          ? error
          : artifactStoreError("R2_WRITE_ERROR", "R2 rejected the request body", error);
      }
      totalBytes += chunk.byteLength;
    }

    if (totalBytes !== declaredLength) {
      throw artifactStoreError(
        "LENGTH_MISMATCH",
        "Request body did not match the declared content length",
      );
    }

    const [fixedResult, digestResult] = await Promise.all([
      fixedLengthWriter.close().then(
        () => ({ kind: "fulfilled" as const }),
        (reason: unknown) => ({ kind: "rejected" as const, reason }),
      ),
      digests.finish().then(
        (value) => ({ kind: "fulfilled" as const, value }),
        (reason: unknown) => ({ kind: "rejected" as const, reason }),
      ),
    ]);
    fixedWriterTerminal = fixedResult.kind === "fulfilled";
    if (digestResult.kind === "rejected") {
      throw artifactStoreError(
        "DIGEST_ERROR",
        "Could not finalize request digests",
        digestResult.reason,
      );
    }
    if (fixedResult.kind === "rejected") {
      throw signal.aborted
        ? abortedError(fixedResult.reason)
        : artifactStoreError(
            "R2_WRITE_ERROR",
            "R2 did not complete the fixed-length body",
            fixedResult.reason,
          );
    }
    succeeded = true;
    return digestResult.value;
  } catch (error) {
    if (signal.aborted && !(error instanceof ArtifactStoreError && error.code === "ABORTED")) {
      throw abortedError(error);
    }
    throw error;
  } finally {
    signal.removeEventListener("abort", onAbort);
    if (!succeeded) {
      await cancelReader(reader, new Error("Artifact upload cleanup"));
      if (!fixedWriterTerminal) {
        await abortFixedWriter(fixedLengthWriter, new Error("Artifact upload cleanup"));
      }
      await digests.abort();
    }
    try {
      fixedLengthWriter.releaseLock();
    } catch {
      // A failed stream may already have released the writer lock.
    }
    try {
      reader.releaseLock();
    } catch {
      // A failed read or cancellation may already have released the reader lock.
    }
  }
}
