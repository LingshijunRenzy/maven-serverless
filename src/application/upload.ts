import { DomainError } from "../domain/errors";
import type { MavenStoredPathClassification } from "../domain/maven-path";
import { parseMavenMetadata } from "../domain/metadata";
import type {
  ArtifactStore,
  AuthorizedUpload,
  PublishOutcome,
  StoredObject,
  UploadAdmission,
  UploadOperation,
  WriteConditions,
} from "../domain/publication";
import { UPLOAD_SOURCE_LEASE_RENEWAL_MS, UPLOAD_SOURCE_LEASE_TTL_MS } from "../domain/publication";
import { BoundedBodyError, readBoundedBody } from "../http/bounded-body";
import { type AdmissionLease, getIsolateAdmission, type IsolateAdmission } from "./admission";
import type { RepositoryAccessRecord, TokenRole } from "./tokens";
import {
  type UploadBudgetClaim,
  type UploadBudgetPort,
  UploadBudgetRejectedError,
} from "./upload-budget";

export const UPLOAD_SERVICE_ERROR_CODES = [
  "INVALID_ARGUMENT",
  "BODY_TOO_LARGE",
  "BODY_TIMEOUT",
  "BODY_READ_ABORTED",
  "METADATA_ADMISSION_EXCEEDED",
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
  readonly gcBacklogLimit: number;
}

export interface UploadResult {
  readonly status: 201 | 204;
  readonly outcome: PublishOutcome;
}

export interface UploadServiceDependencies {
  readonly catalog: UploadCatalogPort;
  readonly store: ArtifactStore;
  readonly budget?: UploadBudgetPort;
  readonly metadataAdmission?: IsolateAdmission;
  readonly requestBodyReadDeadlineMs?: number;
  readonly leaseScheduler?: UploadLeaseScheduler;
  readonly leaseRenewalMs?: number;
}

export interface UploadCatalogPort {
  reserve(
    input: AuthorizedUpload,
    signal?: AbortSignal,
    admission?: UploadAdmission,
  ): Promise<UploadOperation>;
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
  readonly release: () => void;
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
  signal: AbortSignal,
  deadlineMs: number,
  admission: IsolateAdmission,
): Promise<PreparedBody> {
  if (body === null && contentLength !== null && contentLength > maxBytes) {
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

  const admissionLease: AdmissionLease | null = admission.tryAcquire();
  if (admissionLease === null) {
    try {
      void body.cancel("metadata admission exceeded").catch(() => undefined);
    } catch {
      // Cancellation is advisory; the admission rejection is deterministic.
    }
    throw uploadError(
      "METADATA_ADMISSION_EXCEEDED",
      "Too many metadata bodies are being preprocessed",
    );
  }

  const headers = new Headers();
  if (contentLength !== null) {
    headers.set("Content-Length", String(contentLength));
  }
  let exactBytes: Uint8Array;
  try {
    exactBytes = await readBoundedBody(
      { body, headers, signal },
      { maxBytes, deadlineMs, admissionLease },
    );
  } catch (error) {
    admissionLease.release();
    if (error instanceof BoundedBodyError) {
      switch (error.code) {
        case "BODY_TOO_LARGE":
          throw uploadError("BODY_TOO_LARGE", "Maven metadata exceeds the byte limit", error);
        case "BODY_READ_TIMEOUT":
          throw uploadError("BODY_TIMEOUT", "Maven metadata read deadline exceeded", error);
        case "BODY_ABORTED":
          throw uploadError("READER_ERROR", "Maven metadata reader failed", error);
        case "BODY_ADMISSION_EXCEEDED":
          throw uploadError(
            "METADATA_ADMISSION_EXCEEDED",
            "Too many metadata bodies are being preprocessed",
            error,
          );
        case "BODY_INVALID":
          if (contentLength !== null) {
            throw uploadError(
              "LENGTH_MISMATCH",
              "Maven metadata did not match Content-Length",
              error,
            );
          }
          throw uploadError("READER_ERROR", "Maven metadata reader failed", error);
      }
    }
    throw uploadError("READER_ERROR", "Maven metadata reader failed", error);
  }

  try {
    parseMavenMetadata(exactBytes);
  } catch (error) {
    admissionLease.release();
    if (error instanceof DomainError) {
      throw error;
    }
    throw uploadError("INVALID_ARGUMENT", "Maven metadata body is invalid", error);
  }
  let stream: ReadableStream<Uint8Array> | null = bytesStream(exactBytes);
  let released = false;
  return {
    get body() {
      return stream;
    },
    contentLength: exactBytes.byteLength,
    release: () => {
      if (released) {
        return;
      }
      released = true;
      const pending = stream;
      stream = null;
      if (pending !== null) {
        try {
          void pending
            .cancel("metadata request no longer owns the buffered body")
            .catch(() => undefined);
        } catch {
          // Cancellation is advisory; dropping the stream still releases its buffer reference.
        }
      }
      admissionLease.release();
    },
  };
}

export class UploadService {
  readonly #catalog: UploadCatalogPort;
  readonly #store: ArtifactStore;
  readonly #budget: UploadBudgetPort | null;
  readonly #metadataAdmission: IsolateAdmission;
  readonly #requestBodyReadDeadlineMs: number;
  readonly #leaseScheduler: UploadLeaseScheduler;
  readonly #leaseRenewalMs: number;

  constructor(dependencies: UploadServiceDependencies) {
    this.#catalog = dependencies.catalog;
    this.#store = dependencies.store;
    this.#budget = dependencies.budget ?? null;
    this.#metadataAdmission =
      dependencies.metadataAdmission ?? getIsolateAdmission("metadata-preprocessing", 2);
    this.#requestBodyReadDeadlineMs = dependencies.requestBodyReadDeadlineMs ?? 15_000;
    this.#leaseScheduler = dependencies.leaseScheduler ?? defaultLeaseScheduler;
    this.#leaseRenewalMs = dependencies.leaseRenewalMs ?? UPLOAD_SOURCE_LEASE_RENEWAL_MS;
    if (
      !Number.isSafeInteger(this.#leaseRenewalMs) ||
      this.#leaseRenewalMs < 1 ||
      this.#leaseRenewalMs >= UPLOAD_SOURCE_LEASE_TTL_MS
    ) {
      throw uploadError("INVALID_ARGUMENT", "Upload source lease renewal interval is invalid");
    }
    if (
      !Number.isSafeInteger(this.#requestBodyReadDeadlineMs) ||
      this.#requestBodyReadDeadlineMs < 1
    ) {
      throw uploadError("INVALID_ARGUMENT", "Request body read deadline is invalid");
    }
  }

  async upload(input: UploadRequest): Promise<UploadResult> {
    if (!Number.isSafeInteger(input.maxBytes) || input.maxBytes < 0) {
      throw uploadError("INVALID_ARGUMENT", "Upload byte limit is invalid");
    }
    if (!Number.isSafeInteger(input.gcBacklogLimit) || input.gcBacklogLimit < 1) {
      throw uploadError("INVALID_ARGUMENT", "Upload GC backlog limit is invalid");
    }
    const prepared =
      input.classification.kind === "metadata"
        ? await prepareMetadataBody(
            input.body,
            input.contentLength,
            input.maxBytes,
            input.signal,
            this.#requestBodyReadDeadlineMs,
            this.#metadataAdmission,
          )
        : {
            body: input.body,
            contentLength: input.contentLength,
            release: () => undefined,
          };
    try {
      if (input.signal.aborted) {
        throw uploadError("BODY_READ_ABORTED", "Upload body was aborted before reserve");
      }
      return await this.#uploadPrepared(input, prepared);
    } finally {
      prepared.release();
    }
  }

  async #uploadPrepared(input: UploadRequest, prepared: PreparedBody): Promise<UploadResult> {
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

    let operation: UploadOperation;
    try {
      operation = await this.#catalog.reserve(authorized, input.signal, {
        gcBacklogLimit: input.gcBacklogLimit,
      });
    } catch (error) {
      if (input.signal.aborted) {
        throw uploadError("BODY_READ_ABORTED", "Upload body was aborted during reserve", error);
      }
      throw error;
    }
    if (input.signal.aborted) {
      await this.#markFailedBestEffort(operation.id);
      throw uploadError("BODY_READ_ABORTED", "Upload body was aborted during reserve");
    }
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

    if (input.signal.aborted) {
      await this.#markFailedBestEffort(operation.id);
      throw uploadError("BODY_READ_ABORTED", "Upload body was aborted before storage");
    }

    let budgetClaim: UploadBudgetClaim | null = null;
    if (this.#budget !== null) {
      try {
        budgetClaim = await this.#budget.claim({
          operationId: operation.id,
          repositoryId: authorized.repository.id,
          tokenId: authorized.actorTokenId,
          reservedBytes: prepared.contentLength ?? input.maxBytes,
        });
      } catch (error) {
        await this.#markFailedBestEffort(operation.id);
        if (error instanceof UploadBudgetRejectedError) {
          throw error;
        }
        throw uploadError("STORAGE_UNAVAILABLE", "Upload resource budget is unavailable", error);
      }
    }
    if (input.signal.aborted) {
      if (budgetClaim !== null && this.#budget !== null) {
        try {
          await this.#budget.settle(budgetClaim, prepared.contentLength ?? input.maxBytes);
        } catch (error) {
          await this.#markFailedBestEffort(operation.id);
          throw uploadError(
            "STORAGE_UNAVAILABLE",
            "Upload resource budget settlement is uncertain",
            error,
          );
        }
      }
      await this.#markFailedBestEffort(operation.id);
      throw uploadError("BODY_READ_ABORTED", "Upload body was aborted before storage");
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
    } finally {
      prepared.release();
    }
    const leaseFailure = await sourceLease.stop();
    if (budgetClaim !== null && this.#budget !== null) {
      const actualBytes =
        stored?.size ?? prepared.contentLength ?? input.contentLength ?? input.maxBytes;
      try {
        await this.#budget.settle(budgetClaim, actualBytes);
      } catch (error) {
        if (stored !== undefined) {
          await this.#store.delete(stored.key).catch(() => undefined);
        }
        await this.#markFailedBestEffort(operation.id);
        throw uploadError(
          "STORAGE_UNAVAILABLE",
          "Upload resource budget settlement is uncertain",
          error,
        );
      }
    }
    if (leaseFailure !== null) {
      if (stored !== undefined) {
        await this.#store.delete(stored.key).catch(() => undefined);
      }
      await this.#markFailedBestEffort(operation.id);
      throw leaseFailure;
    }
    if (input.signal.aborted) {
      if (stored !== undefined) {
        await this.#store.delete(stored.key).catch(() => undefined);
      }
      await this.#markFailedBestEffort(operation.id);
      throw uploadError("BODY_READ_ABORTED", "Upload body was aborted during storage");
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

    if (input.signal.aborted) {
      await this.#store.delete(stored.key).catch(() => undefined);
      await this.#markFailedBestEffort(operation.id);
      throw uploadError("BODY_READ_ABORTED", "Upload body was aborted before publication");
    }
    const current = await this.#readOperation(operation.id);
    if (current === null) {
      throw uploadError("STORAGE_UNAVAILABLE", "Upload operation disappeared");
    }
    if (input.signal.aborted) {
      if (current.state === "object_ready") {
        await this.#store.delete(stored.key).catch(() => undefined);
        await this.#markFailedBestEffort(operation.id);
      }
      throw uploadError("BODY_READ_ABORTED", "Upload body was aborted before publication");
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
