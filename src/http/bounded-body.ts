import type { AdmissionLease, IsolateAdmission } from "../application/admission";

export const BOUNDED_BODY_ERROR_CODES = [
  "BODY_INVALID",
  "BODY_TOO_LARGE",
  "BODY_READ_TIMEOUT",
  "BODY_ABORTED",
  "BODY_ADMISSION_EXCEEDED",
] as const;

export type BoundedBodyErrorCode = (typeof BOUNDED_BODY_ERROR_CODES)[number];

export class BoundedBodyError extends Error {
  readonly code: BoundedBodyErrorCode;

  constructor(code: BoundedBodyErrorCode, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "BoundedBodyError";
    this.code = code;
  }
}

export interface BoundedBodyReadOptions {
  readonly maxBytes: number;
  readonly deadlineMs: number;
  readonly admission?: IsolateAdmission;
  readonly admissionLease?: AdmissionLease;
}

interface BodySource {
  readonly body: ReadableStream<Uint8Array> | null;
  readonly headers: Headers;
  readonly signal: AbortSignal;
}

function cancelBestEffort(
  source: {
    cancel(reason?: unknown): Promise<void>;
  },
  reason: unknown,
): void {
  try {
    void source.cancel(reason).catch(() => undefined);
  } catch {
    // Cancellation is advisory; the stable typed failure remains authoritative.
  }
}

function parseDeclaredLength(headers: Headers): number | null {
  const value = headers.get("Content-Length");
  if (value === null) {
    return null;
  }
  if (!/^(0|[1-9][0-9]*)$/u.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new BoundedBodyError("BODY_INVALID", "Content-Length is invalid");
  }
  return Number(value);
}

export async function readBoundedBody(
  source: BodySource,
  options: BoundedBodyReadOptions,
): Promise<Uint8Array> {
  if (
    !Number.isSafeInteger(options.maxBytes) ||
    options.maxBytes < 1 ||
    !Number.isSafeInteger(options.deadlineMs) ||
    options.deadlineMs < 1
  ) {
    throw new BoundedBodyError("BODY_INVALID", "Bounded body configuration is invalid");
  }
  if (options.admission !== undefined && options.admissionLease !== undefined) {
    throw new BoundedBodyError("BODY_INVALID", "Bounded body admission is ambiguous");
  }

  const declaredLength = parseDeclaredLength(source.headers);
  if (declaredLength !== null && declaredLength > options.maxBytes) {
    cancelBestEffort(source.body ?? { cancel: async () => undefined }, "body too large");
    throw new BoundedBodyError("BODY_TOO_LARGE", "Request body exceeds the byte limit");
  }
  if (source.body === null) {
    throw new BoundedBodyError("BODY_INVALID", "Request body is missing");
  }

  let admissionLease = options.admissionLease ?? null;
  const ownsAdmissionLease = options.admissionLease === undefined;
  if (ownsAdmissionLease && options.admission !== undefined) {
    admissionLease = options.admission.tryAcquire();
    if (admissionLease === null) {
      cancelBestEffort(source.body, "body admission exceeded");
      throw new BoundedBodyError(
        "BODY_ADMISSION_EXCEEDED",
        "Too many request bodies are being read",
      );
    }
  }

  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = source.body.getReader();
  } catch (error) {
    admissionLease?.release();
    throw new BoundedBodyError("BODY_INVALID", "Request body reader is unavailable", error);
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | null = null;
  let rejectBoundary: ((error: BoundedBodyError) => void) | null = null;
  const boundary = new Promise<never>((_resolve, reject) => {
    rejectBoundary = reject;
  });
  const stop = (error: BoundedBodyError, cancelReason: unknown = error): void => {
    cancelBestEffort(reader, cancelReason);
    rejectBoundary?.(error);
  };

  try {
    if (source.signal.aborted) {
      cancelBestEffort(reader, source.signal.reason);
      throw new BoundedBodyError("BODY_ABORTED", "Request body read was aborted");
    }
    onAbort = () => {
      stop(
        new BoundedBodyError("BODY_ABORTED", "Request body read was aborted"),
        source.signal.reason,
      );
    };
    source.signal.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      stop(new BoundedBodyError("BODY_READ_TIMEOUT", "Request body read deadline exceeded"));
    }, options.deadlineMs);

    return await Promise.race([
      (async () => {
        const bytes = new Uint8Array(options.maxBytes);
        let total = 0;
        while (true) {
          const result = await reader.read();
          if (source.signal.aborted) {
            throw new BoundedBodyError("BODY_ABORTED", "Request body read was aborted");
          }
          if (result.done) {
            break;
          }
          if (result.value.byteLength > options.maxBytes - total) {
            cancelBestEffort(reader, "body too large");
            throw new BoundedBodyError("BODY_TOO_LARGE", "Request body exceeds the byte limit");
          }
          bytes.set(result.value, total);
          total += result.value.byteLength;
        }
        if (declaredLength !== null && total !== declaredLength) {
          throw new BoundedBodyError(
            "BODY_INVALID",
            "Request body did not match the declared Content-Length",
          );
        }
        return bytes.byteLength === total ? bytes : bytes.slice(0, total);
      })(),
      boundary,
    ]);
  } catch (error) {
    if (error instanceof BoundedBodyError) {
      throw error;
    }
    cancelBestEffort(reader, error);
    if (source.signal.aborted) {
      throw new BoundedBodyError("BODY_ABORTED", "Request body read was aborted", error);
    }
    throw new BoundedBodyError("BODY_INVALID", "Request body reader failed", error);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (onAbort !== null) {
      source.signal.removeEventListener("abort", onAbort);
    }
    try {
      reader.releaseLock();
    } catch {
      // A failed or cancelled read can release the reader before this cleanup.
    }
    if (ownsAdmissionLease) {
      admissionLease?.release();
    }
  }
}

export function boundedBodySource(request: Request): BodySource {
  return {
    body: request.body,
    headers: request.headers,
    signal: request.signal,
  };
}
