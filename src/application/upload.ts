import { DomainError } from "../domain/errors";
import type { MavenStoredPathClassification } from "../domain/maven-path";
import { parseMavenMetadata } from "../domain/metadata";
import type {
  ArtifactStore,
  AuthorizedUpload,
  PublishOutcome,
  StoredObject,
  UploadOperation,
  WriteConditions,
} from "../domain/publication";
import { UPLOAD_SOURCE_LEASE_RENEWAL_MS, UPLOAD_SOURCE_LEASE_TTL_MS } from "../domain/publication";
import type { RepositoryAccessRecord, TokenRole } from "./tokens";

export const UPLOAD_SERVICE_ERROR_CODES = [
  "INVALID_ARGUMENT",
  "BODY_TOO_LARGE",
  "LENGTH_MISMATCH",
  "READER_ERROR",
  "STORAGE_UNAVAILABLE",
] as const;

export type UploadServiceErrorCode = (typeof UPLOAD_SERVICE_ERROR_CODES)[number];

export class UploadServiceError extends Error {
  readonly code: UploadServiceErrorCode;

  constructor(code: UploadServiceErrorCode, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "UploadServiceError";
    this.code = code;
  }
}

export interface UploadRequest {
  readonly repository: RepositoryAccessRecord;
  readonly actorTokenId: string;
  readonly actorRole: TokenRole;
  readonly path: MavenStoredPathClassification["path"];
  readonly classification: MavenStoredPathClassification;
  readonly body: ReadableStream<Uint8Array> | null;
  readonly contentLength: number | null;
  readonly maxBytes: number;
  readonly signal: AbortSignal;
  readonly ifMatch: string | null;
  readonly createOnly: boolean;
}

export interface UploadResult {
  readonly status: 201 | 204;
  readonly outcome: PublishOutcome;
}

export interface UploadServiceDependencies {
  readonly catalog: UploadCatalogPort;
  readonly store: ArtifactStore;
  readonly leaseScheduler?: UploadLeaseScheduler;
  readonly leaseRenewalMs?: number;
}

export interface UploadCatalogPort {
  reserve(input: AuthorizedUpload): Promise<UploadOperation>;
  markUploading(id: string, multipartId: string | null): Promise<void>;
  renewUploadLease(id: string): Promise<void>;
  recordMultipartId(id: string, multipartId: string): Promise<void>;
  markObjectReady(id: string, object: StoredObject): Promise<void>;
  markFailed(id: string): Promise<void>;
  publish(id: string, conditions: WriteConditions): Promise<PublishOutcome>;
  findOperation(id: string): Promise<UploadOperation | null>;
}

interface PreparedBody {
  readonly body: ReadableStream<Uint8Array> | null;
  readonly contentLength: number | null;
}

export interface UploadLeaseScheduler {
  wait(delayMs: number, signal: AbortSignal): Promise<void>;
}

const defaultLeaseScheduler: UploadLeaseScheduler = {
  wait(delayMs, signal) {
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, delayMs);
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
  },
};

function uploadError(
  code: UploadServiceErrorCode,
  message: string,
  cause?: unknown,
): UploadServiceError {
  return new UploadServiceError(code, message, cause);
}

function errorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return null;
  }
  return typeof error.code === "string" ? error.code : null;
}

function uploadResult(outcome: PublishOutcome): UploadResult {
  return {
    status: outcome.kind === "created" ? 201 : 204,
    outcome,
  };
}

function committedResult(operation: UploadOperation): UploadResult | null {
  return (operation.state === "published" || operation.state === "retired") &&
    operation.outcome !== null
    ? uploadResult(operation.outcome)
    : null;
}

function bytesStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

class UploadSourceLease {
  readonly #catalog: UploadCatalogPort;
  readonly #operationId: string;
  readonly #scheduler: UploadLeaseScheduler;
  readonly #renewalMs: number;
  readonly #sourceSignal: AbortSignal;
  readonly #controller = new AbortController();
  readonly #loop: Promise<void>;
  #failure: UploadServiceError | null = null;

  constructor(
    catalog: UploadCatalogPort,
    operationId: string,
    scheduler: UploadLeaseScheduler,
    renewalMs: number,
    sourceSignal: AbortSignal,
  ) {
    this.#catalog = catalog;
    this.#operationId = operationId;
    this.#scheduler = scheduler;
    this.#renewalMs = renewalMs;
    this.#sourceSignal = sourceSignal;
    this.#sourceSignal.addEventListener("abort", this.#abortFromSource, { once: true });
    if (this.#sourceSignal.aborted) {
      this.#controller.abort(this.#sourceSignal.reason);
    }
    this.#loop = this.#renewUntilStopped();
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  get failure(): UploadServiceError | null {
    return this.#failure;
  }

  async stop(): Promise<UploadServiceError | null> {
    this.#sourceSignal.removeEventListener("abort", this.#abortFromSource);
    if (!this.#controller.signal.aborted) {
      this.#controller.abort(new DOMException("Upload lease keeper stopped", "AbortError"));
    }
    await this.#loop;
    return this.#failure;
  }

  #abortFromSource = (): void => {
    this.#controller.abort(this.#sourceSignal.reason);
  };

  async #renewUntilStopped(): Promise<void> {
    while (!this.#controller.signal.aborted) {
      try {
        await this.#scheduler.wait(this.#renewalMs, this.#controller.signal);
      } catch (error) {
        if (this.#controller.signal.aborted) {
          return;
        }
        this.#fail(error);
        return;
      }
      if (this.#controller.signal.aborted) {
        return;
      }
      try {
        await this.#catalog.renewUploadLease(this.#operationId);
      } catch (error) {
        if (this.#controller.signal.aborted) {
          return;
        }
        this.#fail(error);
        return;
      }
    }
  }

  #fail(error: unknown): void {
    this.#failure = uploadError("STORAGE_UNAVAILABLE", "Upload source lease renewal failed", error);
    this.#controller.abort(this.#failure);
  }
}

async function prepareMetadataBody(
  body: ReadableStream<Uint8Array> | null,
  contentLength: number | null,
  maxBytes: number,
): Promise<PreparedBody> {
  if (contentLength !== null && contentLength > maxBytes) {
    throw uploadError("BODY_TOO_LARGE", "Maven metadata exceeds the byte limit");
  }
  if (body === null) {
    try {
      parseMavenMetadata(new Uint8Array());
    } catch (error) {
      if (error instanceof DomainError) {
        throw error;
      }
      throw uploadError("INVALID_ARGUMENT", "Maven metadata body is invalid", error);
    }
    throw uploadError("LENGTH_MISMATCH", "Maven metadata body is missing");
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      if (contentLength !== null && total > contentLength) {
        throw uploadError("LENGTH_MISMATCH", "Maven metadata exceeded Content-Length");
      }
      const result = await reader.read();
      if (result.done) {
        break;
      }
      if (result.value.byteLength === 0) {
        continue;
      }
      total += result.value.byteLength;
      if (total > maxBytes) {
        throw uploadError("BODY_TOO_LARGE", "Maven metadata exceeds the byte limit");
      }
      chunks.push(result.value.slice());
    }
  } catch (error) {
    await reader.cancel(error).catch(() => undefined);
    if (error instanceof UploadServiceError) {
      throw error;
    }
    throw uploadError("READER_ERROR", "Maven metadata reader failed", error);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The stream may already have released the reader lock after failure.
    }
  }

  if (contentLength !== null && total !== contentLength) {
    throw uploadError("LENGTH_MISMATCH", "Maven metadata did not match Content-Length");
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    parseMavenMetadata(bytes);
  } catch (error) {
    if (error instanceof DomainError) {
      throw error;
    }
    throw uploadError("INVALID_ARGUMENT", "Maven metadata body is invalid", error);
  }
  return { body: bytesStream(bytes), contentLength: bytes.byteLength };
}

export class UploadService {
  readonly #catalog: UploadCatalogPort;
  readonly #store: ArtifactStore;
  readonly #leaseScheduler: UploadLeaseScheduler;
  readonly #leaseRenewalMs: number;

  constructor(dependencies: UploadServiceDependencies) {
    this.#catalog = dependencies.catalog;
    this.#store = dependencies.store;
    this.#leaseScheduler = dependencies.leaseScheduler ?? defaultLeaseScheduler;
    this.#leaseRenewalMs = dependencies.leaseRenewalMs ?? UPLOAD_SOURCE_LEASE_RENEWAL_MS;
    if (
      !Number.isSafeInteger(this.#leaseRenewalMs) ||
      this.#leaseRenewalMs < 1 ||
      this.#leaseRenewalMs >= UPLOAD_SOURCE_LEASE_TTL_MS
    ) {
      throw uploadError("INVALID_ARGUMENT", "Upload source lease renewal interval is invalid");
    }
  }

  async upload(input: UploadRequest): Promise<UploadResult> {
    if (!Number.isSafeInteger(input.maxBytes) || input.maxBytes < 0) {
      throw uploadError("INVALID_ARGUMENT", "Upload byte limit is invalid");
    }
    const prepared =
      input.classification.kind === "metadata"
        ? await prepareMetadataBody(input.body, input.contentLength, input.maxBytes)
        : { body: input.body, contentLength: input.contentLength };
    const authorized: AuthorizedUpload = {
      actorTokenId: input.actorTokenId,
      actorRole: input.actorRole,
      repository: {
        id: input.repository.id,
        slug: input.repository.slug,
        visibility: input.repository.visibility,
        versionPolicy: input.repository.versionPolicy,
        allowRedeploy: input.repository.allowRedeploy,
        status: input.repository.status,
        revision: input.repository.revision,
      },
      path: input.path,
      conditions: {
        ifMatch: input.ifMatch,
        createOnly: input.createOnly,
      },
    };

    const operation = await this.#catalog.reserve(authorized);
    try {
      await this.#catalog.markUploading(operation.id, null);
    } catch (error) {
      const current = await this.#readOperation(operation.id);
      const committed = current === null ? null : committedResult(current);
      if (committed !== null) {
        return committed;
      }
      if (current?.state === "uploading" && current.multipartId === null) {
        // The guarded transition may have committed despite a lost response.
      } else {
        throw error;
      }
    }

    const sourceLease = new UploadSourceLease(
      this.#catalog,
      operation.id,
      this.#leaseScheduler,
      this.#leaseRenewalMs,
      input.signal,
    );
    let stored: StoredObject | undefined;
    let writeError: unknown = null;
    try {
      stored = await this.#store.write({
        key: operation.objectKey,
        body: prepared.body,
        contentLength: prepared.contentLength,
        maxBytes: input.maxBytes,
        signal: sourceLease.signal,
        onMultipartCreated: (multipartId) =>
          this.#catalog.recordMultipartId(operation.id, multipartId),
      });
      if (stored === undefined) {
        throw uploadError("STORAGE_UNAVAILABLE", "Artifact storage returned no object");
      }
    } catch (error) {
      writeError = error;
    }
    const leaseFailure = await sourceLease.stop();
    if (leaseFailure !== null) {
      if (stored !== undefined) {
        await this.#store.delete(stored.key).catch(() => undefined);
      }
      await this.#markFailedBestEffort(operation.id);
      throw leaseFailure;
    }
    if (writeError !== null) {
      const error = writeError;
      const current = await this.#readOperation(operation.id);
      const committed = current === null ? null : committedResult(current);
      if (committed !== null) {
        return committed;
      }
      if (current?.state === "object_ready" && current.storedObject !== null) {
        return await this.#publishCurrent(operation.id, current, authorized.conditions);
      }
      const code = errorCode(error);
      if (
        code !== null &&
        code.startsWith("MULTIPART_") === false &&
        code !== "R2_WRITE_ERROR" &&
        code !== "DIGEST_ERROR"
      ) {
        await this.#markFailedBestEffort(operation.id);
      } else if (
        code !== null &&
        !["MULTIPART_COMPLETE_FAILED", "MULTIPART_ABORT_FAILED"].includes(code)
      ) {
        await this.#markFailedBestEffort(operation.id);
      }
      throw error;
    }
    if (stored === undefined) {
      await this.#markFailedBestEffort(operation.id);
      throw uploadError("STORAGE_UNAVAILABLE", "Artifact storage returned no object");
    }

    try {
      await this.#catalog.markObjectReady(operation.id, stored);
    } catch (error) {
      const current = await this.#readOperation(operation.id);
      const committed = current === null ? null : committedResult(current);
      if (committed !== null) {
        return committed;
      }
      if (current?.state === "gc_claimed" || current?.state === "collected") {
        await this.#store.delete(stored.key).catch(() => undefined);
      }
      if (current?.state === "uploading" && errorCode(error) === "OPERATION_EXPIRED") {
        await this.#store.delete(stored.key).catch(() => undefined);
        await this.#markFailedBestEffort(operation.id);
      }
      if (current?.state !== "object_ready") {
        throw uploadError(
          "STORAGE_UNAVAILABLE",
          "Object-ready confirmation is uncertain; journal retained",
          error,
        );
      }
    }

    const current = await this.#readOperation(operation.id);
    if (current === null) {
      throw uploadError("STORAGE_UNAVAILABLE", "Upload operation disappeared");
    }
    return this.#publishCurrent(operation.id, current, authorized.conditions);
  }

  async #publishCurrent(
    operationId: string,
    operation: UploadOperation,
    conditions: WriteConditions,
  ): Promise<UploadResult> {
    const committed = committedResult(operation);
    if (committed !== null) {
      return committed;
    }
    try {
      return uploadResult(await this.#catalog.publish(operationId, conditions));
    } catch (error) {
      const current = await this.#readOperation(operationId);
      const reconciled = current === null ? null : committedResult(current);
      if (reconciled !== null) {
        return reconciled;
      }
      const code = errorCode(error);
      if (current?.state === "object_ready" && code !== null && code !== "DATABASE_ERROR") {
        await this.#markFailedBestEffort(operationId);
        throw error;
      }
      throw uploadError(
        "STORAGE_UNAVAILABLE",
        "Publication confirmation is uncertain; journal retained",
        error,
      );
    }
  }

  async #readOperation(operationId: string): Promise<UploadOperation | null> {
    try {
      return await this.#catalog.findOperation(operationId);
    } catch (error) {
      throw uploadError("STORAGE_UNAVAILABLE", "Could not reconcile upload operation", error);
    }
  }

  async #markFailedBestEffort(operationId: string): Promise<void> {
    await this.#catalog.markFailed(operationId).catch(() => undefined);
  }
}
