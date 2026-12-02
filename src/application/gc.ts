export const GC_BATCH_LIMIT = 49;
export const GC_DEFAULT_BATCH_LIMIT = 40;
export const GC_CONCURRENCY_LIMIT = 4;

export const GC_SERVICE_ERROR_CODES = ["INVALID_ARGUMENT"] as const;
export type GcServiceErrorCode = (typeof GC_SERVICE_ERROR_CODES)[number];

export class GarbageCollectionServiceError extends Error {
  readonly code: GcServiceErrorCode;

  constructor(code: GcServiceErrorCode, message: string) {
    super(message);
    this.name = "GarbageCollectionServiceError";
    this.code = code;
  }
}

export interface GarbageClaim {
  readonly operationId: string;
  readonly objectKey: string;
  readonly claimId: string;
  readonly cleanupMode: "abort-multipart" | "delete-object";
  readonly multipartId: string | null;
  readonly attempts: number;
  readonly storageCleaned: boolean;
  readonly leaseUntil: number | null;
  readonly quarantineUntil: number | null;
}

export interface GcRetryResult {
  readonly attempts: number;
  readonly retryAt: number | null;
  readonly exhaustedAt: number | null;
}

export interface GarbageCatalogPort {
  claimGarbage(input: {
    readonly now: number;
    readonly limit: number;
  }): Promise<readonly GarbageClaim[]>;
  markStorageCleaned(claim: GarbageClaim, now: number): Promise<boolean>;
  markCollected(claim: GarbageClaim, now: number): Promise<boolean>;
  markRetry(claim: GarbageClaim, now: number, errorCode: string): Promise<GcRetryResult | null>;
}

export interface GarbageObjectStore {
  head(key: string): Promise<{ readonly size: number; readonly r2Etag: string } | null>;
  delete(key: string): Promise<void>;
  abortMultipart(key: string, multipartId: string): Promise<void>;
}

export interface GarbageRunResult {
  readonly claimed: number;
  readonly collected: number;
  readonly retryScheduled: number;
  readonly exhausted: number;
  readonly claimLost: number;
  readonly quarantined: number;
}

export interface GarbageRunner {
  run(now: number): Promise<GarbageRunResult>;
}

export interface ScheduledGcController {
  readonly scheduledTime: number;
}

export type ScheduledGcHandler = (controller: ScheduledGcController) => Promise<GarbageRunResult>;

export interface GarbageCollectionServiceOptions {
  readonly catalog: GarbageCatalogPort;
  readonly store: GarbageObjectStore;
  readonly batchLimit?: number;
  readonly concurrency?: number;
}

type RunItemResult = "collected" | "quarantined" | "retry" | "exhausted" | "claim-lost";

const SAFE_ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/u;

function serviceError(code: GcServiceErrorCode, message: string): never {
  throw new GarbageCollectionServiceError(code, message);
}

function validBoundedInteger(value: number, maximum: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    serviceError("INVALID_ARGUMENT", `${field} is outside its allowed range`);
  }
}

function validTimestamp(now: number): void {
  if (!Number.isSafeInteger(now) || now < 0) {
    serviceError("INVALID_ARGUMENT", "GC timestamp is invalid");
  }
}

function safeErrorCode(error: unknown): string {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return "UNKNOWN";
  }
  const code = error.code;
  return typeof code === "string" && SAFE_ERROR_CODE.test(code) ? code : "UNKNOWN";
}

async function mapWithConcurrency<T, R>(
  values: readonly T[],
  concurrency: number,
  mapper: (value: T) => Promise<R>,
): Promise<readonly R[]> {
  const results = new Array<R>(values.length);
  let nextIndex = 0;

  const runner = async (): Promise<void> => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      const value = values[index];
      if (value === undefined) {
        return;
      }
      results[index] = await mapper(value);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, values.length) }, async () => runner()),
  );
  return results;
}

export class GarbageCollectionService implements GarbageRunner {
  readonly #catalog: GarbageCatalogPort;
  readonly #store: GarbageObjectStore;
  readonly #batchLimit: number;
  readonly #concurrency: number;

  constructor(options: GarbageCollectionServiceOptions) {
    const batchLimit = options.batchLimit ?? GC_DEFAULT_BATCH_LIMIT;
    const concurrency = options.concurrency ?? GC_CONCURRENCY_LIMIT;
    validBoundedInteger(batchLimit, GC_BATCH_LIMIT, "GC batch limit");
    validBoundedInteger(concurrency, GC_CONCURRENCY_LIMIT, "GC concurrency");
    this.#catalog = options.catalog;
    this.#store = options.store;
    this.#batchLimit = batchLimit;
    this.#concurrency = concurrency;
  }

  async run(now: number): Promise<GarbageRunResult> {
    validTimestamp(now);
    const claims = await this.#catalog.claimGarbage({
      now,
      limit: this.#batchLimit,
    });
    const results = await mapWithConcurrency(claims, this.#concurrency, (claim) =>
      this.#collectClaim(claim, now),
    );
    return {
      claimed: claims.length,
      collected: results.filter((result) => result === "collected").length,
      retryScheduled: results.filter((result) => result === "retry").length,
      exhausted: results.filter((result) => result === "exhausted").length,
      claimLost: results.filter((result) => result === "claim-lost").length,
      quarantined: results.filter((result) => result === "quarantined").length,
    };
  }

  async #collectClaim(claim: GarbageClaim, now: number): Promise<RunItemResult> {
    if (!claim.storageCleaned) {
      try {
        await this.#cleanStorage(claim);
      } catch (error) {
        const retry = await this.#catalog.markRetry(claim, now, safeErrorCode(error));
        if (retry === null) {
          return "claim-lost";
        }
        return retry.retryAt === null ? "exhausted" : "retry";
      }
      if (!(await this.#catalog.markStorageCleaned(claim, now))) {
        return "claim-lost";
      }
      return "quarantined";
    }
    if (claim.quarantineUntil === null || now < claim.quarantineUntil) {
      return "quarantined";
    }
    try {
      await this.#verifyStorageStable(claim);
    } catch (error) {
      const retry = await this.#catalog.markRetry(claim, now, safeErrorCode(error));
      if (retry === null) {
        return "claim-lost";
      }
      return retry.retryAt === null ? "exhausted" : "retry";
    }
    return (await this.#catalog.markCollected(claim, now)) ? "collected" : "claim-lost";
  }

  async #verifyStorageStable(claim: GarbageClaim): Promise<void> {
    if (claim.cleanupMode === "abort-multipart") {
      await this.#abortMultipartIfKnown(claim);
    }
    const first = await this.#store.head(claim.objectKey);
    if (first !== null) {
      await this.#store.delete(claim.objectKey);
    }
    const second = await this.#store.head(claim.objectKey);
    if (second !== null) {
      throw Object.assign(new Error("A late R2 completion remains after quarantine"), {
        code: "R2_LATE_OBJECT_PRESENT",
      });
    }
  }

  async #cleanStorage(claim: GarbageClaim): Promise<void> {
    if (claim.cleanupMode === "abort-multipart") {
      await this.#abortMultipartIfKnown(claim);

      const completed = await this.#store.head(claim.objectKey);
      if (completed !== null) {
        await this.#store.delete(claim.objectKey);
      }
      return;
    }
    await this.#store.delete(claim.objectKey);
  }

  async #abortMultipartIfKnown(claim: GarbageClaim): Promise<void> {
    const multipartId = claim.multipartId;
    if (multipartId === null) {
      throw new Error("Multipart claim has no multipart identifier");
    }
    await this.#store.abortMultipart(claim.objectKey, multipartId);
  }
}

export function createScheduledGcHandler(service: GarbageRunner): ScheduledGcHandler {
  return (controller) => service.run(controller.scheduledTime);
}
