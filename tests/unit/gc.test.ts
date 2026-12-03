import { describe, expect, it } from "vitest";

import {
  createScheduledGcHandler,
  type GarbageCatalogPort,
  type GarbageClaim,
  GarbageCollectionService,
  type GarbageObjectStore,
  GC_BATCH_LIMIT,
  GC_CONCURRENCY_LIMIT,
  GC_DEFAULT_BATCH_LIMIT,
  type GcRetryResult,
} from "../../src/application/gc";

const NOW = 1_800_000_000_000;

function claim(index: number, overrides: Partial<GarbageClaim> = {}): GarbageClaim {
  return {
    operationId: `operation-${index.toString().padStart(2, "0")}`,
    objectKey: `repositories/repo/objects/operation-${index}`,
    claimId: `claim-${index.toString().padStart(2, "0")}`,
    cleanupMode: "delete-object",
    multipartId: null,
    attempts: 0,
    storageCleaned: false,
    leaseUntil: NOW + 60_000,
    quarantineUntil: null,
    ...overrides,
  };
}

class FakeCatalog implements GarbageCatalogPort {
  readonly cleaned: string[] = [];
  readonly collected: string[] = [];
  readonly retried: Array<{ readonly operationId: string; readonly code: string }> = [];
  claimInput: Parameters<GarbageCatalogPort["claimGarbage"]>[0] | null = null;
  retryResult: GcRetryResult | null = null;

  constructor(readonly claims: readonly GarbageClaim[]) {}

  async claimGarbage(
    input: Parameters<GarbageCatalogPort["claimGarbage"]>[0],
  ): Promise<readonly GarbageClaim[]> {
    this.claimInput = input;
    return this.claims.slice(0, input.limit);
  }

  async markStorageCleaned(claimed: GarbageClaim): Promise<boolean> {
    this.cleaned.push(claimed.operationId);
    return true;
  }

  async markCollected(claimed: GarbageClaim): Promise<boolean> {
    this.collected.push(claimed.operationId);
    return true;
  }

  async markRetry(
    claimed: GarbageClaim,
    _now: number,
    code: string,
  ): Promise<GcRetryResult | null> {
    this.retried.push({ operationId: claimed.operationId, code });
    return (
      this.retryResult ?? {
        attempts: claimed.attempts + 1,
        retryAt: NOW + 1_000,
        exhaustedAt: null,
      }
    );
  }
}

class FakeStore implements GarbageObjectStore {
  readonly deleted: string[] = [];
  readonly aborted: Array<{ readonly key: string; readonly multipartId: string }> = [];
  readonly events: string[] = [];
  readonly headValues = new Map<string, { readonly size: number; readonly r2Etag: string }>();
  failure: Error | null = null;
  abortFailure: Error | null = null;
  gate: Promise<void> | null = null;
  active = 0;
  peak = 0;

  async head(key: string): Promise<{ size: number; r2Etag: string } | null> {
    this.events.push(`head:${key}`);
    return this.headValues.get(key) ?? null;
  }

  async delete(key: string): Promise<void> {
    this.events.push(`delete:${key}`);
    this.active += 1;
    this.peak = Math.max(this.peak, this.active);
    try {
      await this.gate;
      if (this.failure !== null) {
        throw this.failure;
      }
      this.deleted.push(key);
      this.headValues.delete(key);
    } finally {
      this.active -= 1;
    }
  }

  async abortMultipart(key: string, multipartId: string): Promise<void> {
    this.events.push(`abort:${key}:${multipartId}`);
    this.aborted.push({ key, multipartId });
    if (this.abortFailure !== null) {
      throw this.abortFailure;
    }
  }
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("condition was not reached");
}

describe("GarbageCollectionService", () => {
  it("runs exact-object cleanup with at most four operations in flight", async () => {
    const claims = Array.from({ length: 10 }, (_, index) => claim(index));
    const catalog = new FakeCatalog(claims);
    const store = new FakeStore();
    const gate = Promise.withResolvers<void>();
    store.gate = gate.promise;
    const service = new GarbageCollectionService({ catalog, store });

    const run = service.run(NOW);
    await waitFor(() => store.active === GC_CONCURRENCY_LIMIT);
    gate.resolve();
    const result = await run;

    expect(store.peak).toBe(GC_CONCURRENCY_LIMIT);
    expect(store.deleted.sort()).toEqual(claims.map((item) => item.objectKey).sort());
    expect(catalog.collected).toEqual([]);
    expect(result.collected).toBe(0);
    expect(result.quarantined).toBe(10);
    expect(catalog.claimInput).toMatchObject({
      now: NOW,
      limit: GC_DEFAULT_BATCH_LIMIT,
    });
  });

  it("aborts an incomplete multipart before deleting any completed object that exists", async () => {
    const multipartClaim = claim(1, {
      cleanupMode: "abort-multipart",
      multipartId: "multipart-one",
    });
    const catalog = new FakeCatalog([multipartClaim]);
    const store = new FakeStore();
    store.headValues.set(multipartClaim.objectKey, { size: 3, r2Etag: "complete" });
    const service = new GarbageCollectionService({ catalog, store });

    await service.run(NOW);

    expect(store.events).toEqual([
      `abort:${multipartClaim.objectKey}:multipart-one`,
      `head:${multipartClaim.objectKey}`,
      `delete:${multipartClaim.objectKey}`,
    ]);
    expect(catalog.cleaned).toEqual([multipartClaim.operationId]);
    expect(catalog.collected).toEqual([]);
  });

  it("does not collect a storage-cleaned claim before quarantine expires", async () => {
    const quarantinedClaim = claim(2, {
      attempts: 1,
      storageCleaned: true,
      quarantineUntil: NOW + 1_000,
      leaseUntil: null,
    });
    const catalog = new FakeCatalog([quarantinedClaim]);
    const store = new FakeStore();
    const service = new GarbageCollectionService({ catalog, store });

    const result = await service.run(NOW);

    expect(result.quarantined).toBe(1);
    expect(result.collected).toBe(0);
    expect(store.events).toEqual([]);
    expect(catalog.collected).toEqual([]);
  });

  it("rechecks a quarantined object, deletes a late completion, and only then collects", async () => {
    const stableClaim = claim(2, {
      attempts: 1,
      storageCleaned: true,
      quarantineUntil: NOW,
      leaseUntil: NOW + 60_000,
    });
    const catalog = new FakeCatalog([stableClaim]);
    const store = new FakeStore();
    store.headValues.set(stableClaim.objectKey, { size: 3, r2Etag: "late-complete" });
    const service = new GarbageCollectionService({ catalog, store });

    const result = await service.run(NOW);

    expect(store.events).toEqual([
      `head:${stableClaim.objectKey}`,
      `delete:${stableClaim.objectKey}`,
      `head:${stableClaim.objectKey}`,
    ]);
    expect(result.collected).toBe(1);
    expect(catalog.collected).toEqual([stableClaim.operationId]);
  });

  it("retries a genuine multipart abort failure instead of treating it as stable absence", async () => {
    const operationId = "operation-uncertain";
    const objectKey = "repositories/repo/objects/operation-uncertain";
    const firstClaim = claim(1, {
      operationId,
      objectKey,
      cleanupMode: "abort-multipart",
      multipartId: "missing-upload",
    });
    const store = new FakeStore();
    store.abortFailure = Object.assign(new Error("R2 permission denied"), {
      code: "MULTIPART_ABORT_FAILED",
    });

    const catalog = new FakeCatalog([firstClaim]);
    const result = await new GarbageCollectionService({
      catalog,
      store,
    }).run(NOW);
    expect(result).toMatchObject({
      retryScheduled: 1,
      exhausted: 0,
      quarantined: 0,
      collected: 0,
    });
    expect(catalog.retried).toEqual([{ operationId, code: "MULTIPART_ABORT_FAILED" }]);
    expect(catalog.cleaned).toEqual([]);
    expect(catalog.collected).toEqual([]);
    expect(store.events).toEqual([`abort:${objectKey}:missing-upload`]);
  });

  it("records a typed retry after R2 failure and never marks collected", async () => {
    const failedClaim = claim(2);
    const catalog = new FakeCatalog([failedClaim]);
    const store = new FakeStore();
    store.failure = Object.assign(new Error("delete failed"), { code: "R2_DELETE_ERROR" });
    const service = new GarbageCollectionService({ catalog, store });

    const result = await service.run(NOW);

    expect(catalog.retried).toEqual([
      { operationId: failedClaim.operationId, code: "R2_DELETE_ERROR" },
    ]);
    expect(catalog.cleaned).toEqual([]);
    expect(catalog.collected).toEqual([]);
    expect(result.retryScheduled).toBe(1);
    expect(result.exhausted).toBe(0);
  });

  it("reports exhausted retries without another R2 cleanup request", async () => {
    const exhaustedClaim = claim(3, { attempts: 2 });
    const catalog = new FakeCatalog([exhaustedClaim]);
    catalog.retryResult = { attempts: 3, retryAt: null, exhaustedAt: NOW };
    const store = new FakeStore();
    store.failure = Object.assign(new Error("delete failed"), { code: "R2_DELETE_ERROR" });
    const service = new GarbageCollectionService({ catalog, store });

    const result = await service.run(NOW);

    expect(result.retryScheduled).toBe(0);
    expect(result.exhausted).toBe(1);
    expect(catalog.collected).toEqual([]);
  });

  it("rejects limits above the frozen batch and concurrency maxima", () => {
    expect(GC_BATCH_LIMIT).toBe(49);
    expect(
      () =>
        new GarbageCollectionService({
          catalog: new FakeCatalog([]),
          store: new FakeStore(),
          batchLimit: GC_BATCH_LIMIT + 1,
        }),
    ).toThrow();
    expect(
      () =>
        new GarbageCollectionService({
          catalog: new FakeCatalog([]),
          store: new FakeStore(),
          concurrency: GC_CONCURRENCY_LIMIT + 1,
        }),
    ).toThrow();
  });

  it("defaults below the D1 query budget while allowing explicit batchLimit 49", async () => {
    expect(GC_DEFAULT_BATCH_LIMIT).toBe(40);
    expect(GC_BATCH_LIMIT).toBe(49);
    const catalog = new FakeCatalog([]);
    const service = new GarbageCollectionService({
      catalog,
      store: new FakeStore(),
      batchLimit: GC_BATCH_LIMIT,
    });

    await service.run(NOW);

    expect(catalog.claimInput?.limit).toBe(49);
  });

  it("exports a scheduled handler that uses the scheduled timestamp", async () => {
    const seen: number[] = [];
    const handler = createScheduledGcHandler({
      async run(now: number) {
        seen.push(now);
        return {
          claimed: 0,
          collected: 0,
          retryScheduled: 0,
          exhausted: 0,
          claimLost: 0,
          quarantined: 0,
        };
      },
    });

    await handler({ scheduledTime: NOW });
    expect(seen).toEqual([NOW]);
  });
});
