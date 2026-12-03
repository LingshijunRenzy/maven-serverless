import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

import { describe, expect, it } from "vitest";

import {
  CPU_PROFILE_MIN_COVERAGE_RATIO,
  STREAMING_OVERHEAD_BYTES,
  evaluateInspectorProfileEvidence,
  evaluateReadLoad,
  evaluateSourceStability,
  evaluateStreamingMemory,
  evaluateUploadMatrix,
  loadReceiptExitCode,
  maximumWorkerHeapUsage,
  nearestRankPercentile,
  redactKnownSecrets,
  runCleanupOperations,
  runLoadTest,
  sourceManifest,
  summarizeAllocationProfile,
  summarizeCpuProfile,
} from "../../scripts/test-load.mjs";

const MiB = 1024 * 1024;

const LOCAL_LOAD_CONFIG = {
  main: "src/index.tsx",
  assets: { directory: "dist/client" },
  d1_databases: [
    {
      binding: "DB",
      database_name: "maven-load-unit",
      database_id: "00000000-0000-0000-0000-000000000001",
      migrations_dir: "migrations",
    },
  ],
  r2_buckets: [{ binding: "R2_ARTIFACTS", bucket_name: "maven-load-unit" }],
  vars: {},
};

function successfulCommand(
  commands: Array<{
    name: string;
    exitCode: number | null;
    signal: string | null;
    success: boolean;
    durationMs: number | null;
    launchError?: string | null;
    logCaptureError?: string | null;
  }>,
  options: { readonly name: string },
) {
  const record = {
    name: options.name,
    exitCode: 0,
    signal: null,
    success: true,
    durationMs: 1,
    launchError: null,
    logCaptureError: null,
  };
  commands.push(record);
  return Promise.resolve({
    record,
    stdout: `${options.name} ok`,
    stderr: "",
  });
}

function memoryProfile(
  artifactBytes: number,
  lengthMode: "known" | "unknown",
  concurrency: 1 | 4,
  baselineBackingBytes: number,
  peakBackingBytes: number,
) {
  return {
    artifactBytes,
    lengthMode,
    concurrency,
    baselineBackingBytes,
    peakBackingBytes,
  };
}

function uploadScenario(
  artifactBytes: number,
  lengthMode: "known" | "unknown",
  concurrency: 1 | 4,
) {
  return {
    status: "passed" as const,
    sizeBytes: artifactBytes,
    lengthMode,
    concurrency,
    requestCount: concurrency,
    fifthUnknownStatus: lengthMode === "unknown" && concurrency === 4 ? 429 : null,
    slotReleaseProbeStatus: lengthMode === "unknown" && concurrency === 4 ? 201 : null,
    slotReleaseProbeVerification:
      lengthMode === "unknown" && concurrency === 4
        ? ({
            path: "com/load/probe.jar",
            sizeBytes: 64,
            sha256: "d".repeat(64),
            getVerified: true,
          } as const)
        : null,
    artifacts: Array.from(
      { length: concurrency },
      (_, index) =>
        ({
          path: `com/load/${lengthMode}/${artifactBytes}/${index}.jar`,
          sizeBytes: artifactBytes,
          sha256: "a".repeat(64),
          getVerified: true,
        }) as const,
    ),
    abortedUnknownUpload:
      lengthMode === "unknown" && concurrency === 4
        ? { path: "com/load/cancelled.jar", outcome: "client_aborted" }
        : null,
    rejectedUploadVerification:
      lengthMode === "unknown" && concurrency === 4
        ? ({ path: "com/load/cancelled.jar", status: 404, published: false } as const)
        : null,
  };
}

function completeUploadScenarios() {
  return (["known", "unknown"] as const).flatMap((lengthMode) =>
    ([8, 32, 64] as const).flatMap((mib) =>
      ([1, 4] as const).map((concurrency) => uploadScenario(mib * MiB, lengthMode, concurrency)),
    ),
  );
}

function completeMemoryProfiles() {
  return (["known", "unknown"] as const).flatMap((lengthMode) =>
    ([8, 32, 64] as const).flatMap((mib) =>
      ([1, 4] as const).map((concurrency) =>
        memoryProfile(mib * MiB, lengthMode, concurrency, 1 * MiB, 6 * MiB),
      ),
    ),
  );
}

function completeLoadReceipt() {
  return {
    status: "passed",
    findings: [],
    reads: {
      warmupRequests: 50,
      concurrency: 20,
      requestedRequests: 2_000,
      completedRequests: 2_000,
      errors: 0,
      ttfbMs: { p50: 1, p95: 10, p99: 20, max: 30 },
      completeMs: { p50: 1, p95: 10, p99: 20, max: 30 },
    },
    uploads: completeUploadScenarios(),
    uploadGate: { passed: true, reasons: [] },
    slowConsumer: {
      sizeBytes: 8 * MiB,
      cancellation: "after_2MiB",
      postCancelHeadStatus: 200,
      verifiedGet: { bytes: 8 * MiB, sha256: "b".repeat(64) },
    },
    memory: {
      gate: { passed: true, reasons: [] },
      profileGate: { passed: true, reasons: [] },
      profiles: completeMemoryProfiles(),
    },
    isolation: {
      loopbackOrigin: "http://127.0.0.1:8787",
      cloudCredentialsPresent: false,
      runDirectoryMode: "0700",
      profilesMode: "0700",
      persistenceRemoved: true,
      configRemoved: true,
      devVarsRemoved: true,
      cleanup: [
        "stop-worker-profiles",
        "close-worker-inspector",
        "stop-resource-sampler",
        "stop-wrangler",
        "remove-persistence",
        "remove-config",
        "remove-dev-vars",
      ].map((name) => ({ name, success: true, errorCode: null })),
    },
    sources: {
      gate: { passed: true, reasons: [] },
      before: [{ path: "scripts/test-load.mjs", sha256: "c".repeat(64) }],
      after: [{ path: "scripts/test-load.mjs", sha256: "c".repeat(64) }],
    },
    commands: [{ name: "test", success: true, exitCode: 0 }],
  };
}

describe("load receipt gates", () => {
  it("uses nearest-rank percentiles without mutating the samples", () => {
    const samples = [400, 1, 200, 2, 300];

    expect(nearestRankPercentile(samples, 50)).toBe(200);
    expect(nearestRankPercentile(samples, 95)).toBe(400);
    expect(samples).toEqual([400, 1, 200, 2, 300]);
    expect(() => nearestRankPercentile([], 95)).toThrowError(/non-empty/u);
    expect(() => nearestRankPercentile([1], 0)).toThrowError(/percentile/u);
  });

  it("requires the full 20-worker read matrix, zero errors, and TTFB p95 at or below 200 ms", () => {
    expect(
      evaluateReadLoad({
        warmupRequests: 50,
        concurrency: 20,
        requestedRequests: 2_000,
        completedRequests: 2_000,
        errors: 0,
        p95TtfbMs: 199.9,
        limitMs: 200,
      }),
    ).toEqual({ passed: true, reasons: [] });

    expect(
      evaluateReadLoad({
        warmupRequests: 50,
        concurrency: 20,
        requestedRequests: 2_000,
        completedRequests: 1_999,
        errors: 1,
        p95TtfbMs: 200.01,
        limitMs: 200,
      }),
    ).toMatchObject({
      passed: false,
      reasons: expect.arrayContaining([
        "completed request count was 1999 instead of 2000",
        "request errors were 1 instead of 0",
        "TTFB p95 was 200.01 ms, above 200 ms",
      ]),
    });
  });

  it("rejects memory evidence that grows with a 64 MiB artifact", () => {
    const profiles = [
      memoryProfile(8 * MiB, "known", 1, 1 * MiB, 6 * MiB),
      memoryProfile(32 * MiB, "known", 1, 1 * MiB, 6 * MiB),
      memoryProfile(64 * MiB, "known", 1, 1 * MiB, 65 * MiB),
      memoryProfile(8 * MiB, "unknown", 1, 1 * MiB, 6 * MiB),
      memoryProfile(32 * MiB, "unknown", 1, 1 * MiB, 6 * MiB),
      memoryProfile(64 * MiB, "unknown", 1, 1 * MiB, 6 * MiB),
      memoryProfile(8 * MiB, "known", 4, 1 * MiB, 20 * MiB),
      memoryProfile(32 * MiB, "known", 4, 1 * MiB, 20 * MiB),
      memoryProfile(64 * MiB, "known", 4, 1 * MiB, 20 * MiB),
      memoryProfile(8 * MiB, "unknown", 4, 1 * MiB, 24 * MiB),
      memoryProfile(32 * MiB, "unknown", 4, 1 * MiB, 24 * MiB),
      memoryProfile(64 * MiB, "unknown", 4, 1 * MiB, 24 * MiB),
    ];

    const result = evaluateStreamingMemory(profiles);

    expect(result.passed).toBe(false);
    expect(result.reasons).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          "known concurrency 1 at 67108864 bytes showed a 67108864-byte backing-store increase",
        ),
      ]),
    );
  });

  it("accepts a complete bounded profile and rejects missing mandatory scenarios", () => {
    const profiles = [
      memoryProfile(8 * MiB, "known", 1, 1 * MiB, 5 * MiB),
      memoryProfile(32 * MiB, "known", 1, 1 * MiB, 5 * MiB),
      memoryProfile(64 * MiB, "known", 1, 1 * MiB, 5 * MiB),
      memoryProfile(8 * MiB, "unknown", 1, 1 * MiB, 6 * MiB),
      memoryProfile(32 * MiB, "unknown", 1, 1 * MiB, 6 * MiB),
      memoryProfile(64 * MiB, "unknown", 1, 1 * MiB, 6 * MiB),
      memoryProfile(8 * MiB, "known", 4, 1 * MiB, 20 * MiB),
      memoryProfile(32 * MiB, "known", 4, 1 * MiB, 20 * MiB),
      memoryProfile(64 * MiB, "known", 4, 1 * MiB, 20 * MiB),
      memoryProfile(8 * MiB, "unknown", 4, 1 * MiB, 25 * MiB),
      memoryProfile(32 * MiB, "unknown", 4, 1 * MiB, 25 * MiB),
      memoryProfile(64 * MiB, "unknown", 4, 1 * MiB, 25 * MiB),
    ];

    expect(evaluateStreamingMemory(profiles)).toEqual({ passed: true, reasons: [] });
    expect(evaluateStreamingMemory(profiles.slice(0, -1))).toMatchObject({
      passed: false,
      reasons: expect.arrayContaining([
        "missing memory profile for unknown concurrency 4 at 67108864 bytes",
      ]),
    });
  });

  it("bounds unknown multipart backing storage by admission and operational overhead", () => {
    const bounded = completeMemoryProfiles().map((profile) =>
      profile.lengthMode === "unknown" && profile.concurrency === 4
        ? { ...profile, baselineBackingBytes: 1 * MiB, peakBackingBytes: 21 * MiB }
        : profile,
    );
    expect(evaluateStreamingMemory(bounded)).toEqual({ passed: true, reasons: [] });

    const oversized = bounded.map((profile) =>
      profile.lengthMode === "unknown" &&
      profile.concurrency === 4 &&
      profile.artifactBytes === 64 * MiB
        ? {
            ...profile,
            peakBackingBytes: 1 * MiB + 4 * 5 * MiB + STREAMING_OVERHEAD_BYTES,
          }
        : profile,
    );
    expect(evaluateStreamingMemory(oversized)).toMatchObject({
      passed: false,
      reasons: expect.arrayContaining([expect.stringContaining("bounded-stream threshold")]),
    });
  });

  it("requires all 12 upload matrix scenarios and rejects any failed scenario", () => {
    const scenarios = completeUploadScenarios();

    expect(evaluateUploadMatrix(scenarios)).toEqual({ passed: true, reasons: [] });
    const failedScenarios = scenarios.map((scenario, index) =>
      index === scenarios.length - 1 ? { ...scenario, status: "failed" as const } : scenario,
    );
    expect(evaluateUploadMatrix(failedScenarios)).toMatchObject({
      passed: false,
      reasons: expect.arrayContaining([
        "upload matrix scenario failed: unknown concurrency 4 at 67108864 bytes",
      ]),
    });
    expect(evaluateUploadMatrix(scenarios.slice(0, -1))).toMatchObject({
      passed: false,
      reasons: expect.arrayContaining([
        "missing upload matrix scenario: unknown concurrency 4 at 67108864 bytes",
      ]),
    });
    const incomplete = scenarios.map((scenario, index) =>
      index === scenarios.length - 1
        ? { ...scenario, artifacts: scenario.artifacts.slice(0, -1) }
        : scenario,
    );
    expect(evaluateUploadMatrix(incomplete)).toMatchObject({
      passed: false,
      reasons: expect.arrayContaining([
        "upload matrix scenario did not verify every request: unknown concurrency 4 at 67108864 bytes",
      ]),
    });
    const missingAdmission = scenarios.map((scenario, index) =>
      index === scenarios.length - 1 ? { ...scenario, fifthUnknownStatus: 201 } : scenario,
    );
    expect(evaluateUploadMatrix(missingAdmission)).toMatchObject({
      passed: false,
      reasons: expect.arrayContaining([
        "upload matrix scenario did not reject the fifth unknown request: unknown concurrency 4 at 67108864 bytes",
      ]),
    });
  });

  it("fails load receipt exit closed when mandatory evidence is incomplete", () => {
    const complete = completeLoadReceipt();
    expect(loadReceiptExitCode(complete)).toBe(0);
    expect(loadReceiptExitCode({ ...complete, uploads: complete.uploads.slice(0, -1) })).toBe(1);
    expect(
      loadReceiptExitCode({
        ...complete,
        sources: {
          ...complete.sources,
          gate: { passed: false, reasons: ["source changed"] },
        },
      }),
    ).toBe(1);
    expect(
      loadReceiptExitCode({
        ...complete,
        isolation: { ...complete.isolation, cleanup: complete.isolation.cleanup.slice(0, -1) },
      }),
    ).toBe(1);
  });

  it("tracks each worker heap metric independently so no phase peak falls below baseline", () => {
    const baseline = {
      usedSize: 100,
      totalSize: 200,
      embedderHeapUsedSize: 30,
      backingStorageSize: 40,
    };
    const usedHeapSpike = {
      usedSize: 140,
      totalSize: 210,
      embedderHeapUsedSize: 20,
      backingStorageSize: 35,
    };
    const backingStoreSpike = {
      usedSize: 80,
      totalSize: 190,
      embedderHeapUsedSize: 60,
      backingStorageSize: 70,
    };

    expect(maximumWorkerHeapUsage(baseline, usedHeapSpike, backingStoreSpike)).toEqual({
      usedSize: 140,
      totalSize: 210,
      embedderHeapUsedSize: 60,
      backingStorageSize: 70,
    });
  });

  it("fails closed for missing or invalid allocation and CPU profile evidence", () => {
    expect(evaluateInspectorProfileEvidence(null, 8 * MiB)).toMatchObject({
      passed: false,
      reasons: expect.arrayContaining(["worker inspector profile summary is missing"]),
    });

    const valid = {
      allocation: {
        path: "reports/profiles/worker-heap.allocation.heapprofile",
        sampleCount: 10,
        validSampleCount: 10,
        invalidSampleCount: 0,
        samplesValid: true,
        nodeCount: 4,
        largestSampledAllocationBytes: 5 * MiB,
        largestAggregatedCallSiteSelfSizeBytes: 6 * MiB,
        topCallSites: [],
      },
      cpuProfile: {
        path: "reports/profiles/worker.cpuprofile",
        sampleCount: 20,
        nodeCount: 4,
        timeDeltasValid: true,
        wallDurationMs: 250,
        profileSampleCoverageMs: 240,
        profileSampleCoverageRatio: 0.96,
        topCallSites: [],
      },
    };
    expect(evaluateInspectorProfileEvidence(valid, 8 * MiB)).toEqual({
      passed: true,
      reasons: [],
    });

    expect(
      evaluateInspectorProfileEvidence(
        {
          ...valid,
          allocation: {
            ...valid.allocation,
            path: "",
            sampleCount: 0,
            samplesValid: false,
          },
          cpuProfile: { ...valid.cpuProfile, profileSampleCoverageMs: Number.NaN },
        },
        8 * MiB,
      ),
    ).toMatchObject({
      passed: false,
      reasons: expect.arrayContaining([
        "allocation profile path is missing",
        "allocation profile sample count is invalid",
        "CPU profile sample coverage is invalid",
      ]),
    });
  });

  it("reports raw sampled allocation size separately from aggregated call-site totals", () => {
    const allocation = summarizeAllocationProfile({
      head: {
        id: 1,
        selfSize: 3 * MiB,
        callFrame: { functionName: "root", url: "worker.js", lineNumber: 1, columnNumber: 2 },
        children: [
          {
            id: 2,
            selfSize: 2 * MiB,
            callFrame: {
              functionName: "upload",
              url: "worker.js",
              lineNumber: 10,
              columnNumber: 4,
            },
            children: [],
          },
        ],
      },
      samples: [
        { size: 256 * 1024, nodeId: 2, ordinal: 3 },
        { size: 512 * 1024, nodeId: 2, ordinal: 2 },
        { size: 256 * 1024, nodeId: 1, ordinal: 1 },
      ],
    });
    expect(allocation).toMatchObject({
      sampleCount: 3,
      samplesValid: true,
      largestSampledAllocationBytes: 512 * 1024,
      largestAggregatedCallSiteSelfSizeBytes: 3 * MiB,
    });
    expect(allocation).not.toHaveProperty("largestAggregatedSelfSizeBytes");
    expect(allocation.topCallSites[0]).toMatchObject({
      functionName: "root",
      aggregatedSelfSizeBytes: 3 * MiB,
      sampledAllocationCount: 1,
    });
    expect(
      summarizeAllocationProfile({
        head: { id: 1, selfSize: 1, callFrame: {}, children: [] },
        samples: [
          { nodeId: 1, ordinal: 2 },
          { size: 0, nodeId: 1, ordinal: 1 },
        ],
      }),
    ).toMatchObject({
      sampleCount: 2,
      validSampleCount: 0,
      invalidSampleCount: 2,
      samplesValid: false,
    });

    const cpuProfile = summarizeCpuProfile({
      startTime: 0,
      endTime: 2_000,
      nodes: [
        {
          id: 1,
          hitCount: 2,
          callFrame: { functionName: "upload", url: "worker.js", lineNumber: 10, columnNumber: 4 },
        },
      ],
      samples: [1, 1],
      timeDeltas: [500, 1_500],
    });
    expect(cpuProfile).toMatchObject({
      sampleCount: 2,
      wallDurationMs: 2,
      profileSampleCoverageMs: 2,
    });
    expect(cpuProfile).not.toHaveProperty("sampledCpuTimeMs");
  });

  it("rejects a sampled allocation at or above the largest artifact", () => {
    const allocation = summarizeAllocationProfile({
      head: {
        id: 1,
        selfSize: 8 * MiB,
        callFrame: { functionName: "buffer", url: "worker.js", lineNumber: 10, columnNumber: 4 },
        children: [],
      },
      samples: [{ size: 8 * MiB, nodeId: 1, ordinal: 1 }],
    });
    const cpuProfile = summarizeCpuProfile({
      startTime: 0,
      endTime: 100_000,
      nodes: [
        {
          id: 1,
          hitCount: 2,
          callFrame: { functionName: "upload", url: "worker.js", lineNumber: 10, columnNumber: 4 },
        },
      ],
      samples: [1, 1],
      timeDeltas: [40_000, 40_000],
    });

    expect(
      evaluateInspectorProfileEvidence(
        {
          allocation: { ...allocation, path: "allocation.heapprofile" },
          cpuProfile: { ...cpuProfile, path: "worker.cpuprofile" },
        },
        8 * MiB,
      ),
    ).toMatchObject({
      passed: false,
      reasons: expect.arrayContaining([
        "largest sampled allocation 8388608 bytes reached or exceeded the 8388608-byte largest artifact",
      ]),
    });
  });

  it("requires finite CPU sample coverage of at least 80 percent of profile wall time", () => {
    const allocation = summarizeAllocationProfile({
      head: { id: 1, selfSize: 1, callFrame: {}, children: [] },
      samples: [{ size: 256 * 1024, nodeId: 1, ordinal: 1 }],
    });
    const profileAt = (coverageDeltas: readonly number[], sampleCount = 2) =>
      summarizeCpuProfile({
        startTime: 0,
        endTime: 100_000,
        nodes: [{ id: 1, hitCount: sampleCount, callFrame: { functionName: "upload" } }],
        samples: Array.from({ length: sampleCount }, () => 1),
        timeDeltas: coverageDeltas,
      });
    const summary = (cpuProfile: ReturnType<typeof summarizeCpuProfile>) => ({
      allocation: { ...allocation, path: "allocation.heapprofile" },
      cpuProfile: { ...cpuProfile, path: "worker.cpuprofile" },
    });

    expect(evaluateInspectorProfileEvidence(summary(profileAt([40_000, 40_000])), 8 * MiB)).toEqual(
      { passed: true, reasons: [] },
    );
    expect(
      evaluateInspectorProfileEvidence(summary(profileAt([20_000, 20_000])), 8 * MiB),
    ).toMatchObject({
      passed: false,
      reasons: expect.arrayContaining([
        `CPU profile sample coverage ratio 0.4 was below ${CPU_PROFILE_MIN_COVERAGE_RATIO}`,
      ]),
    });
    expect(evaluateInspectorProfileEvidence(summary(profileAt([1, 1])), 8 * MiB)).toMatchObject({
      passed: false,
      reasons: expect.arrayContaining([
        `CPU profile sample coverage ratio 0.00002 was below ${CPU_PROFILE_MIN_COVERAGE_RATIO}`,
      ]),
    });
    expect(evaluateInspectorProfileEvidence(summary(profileAt([], 0)), 8 * MiB)).toMatchObject({
      passed: false,
      reasons: expect.arrayContaining(["CPU profile sample count is invalid"]),
    });
  });

  it("includes the Worker streaming implementation in the source manifest", async () => {
    const manifest = await sourceManifest();

    expect(manifest).toEqual([...manifest].sort());
    expect(manifest).toEqual(
      expect.arrayContaining([
        "scripts/test-load.mjs",
        "scripts/test-load.d.mts",
        "tests/unit/test-load.test.ts",
        "src/http/maven.ts",
        "src/application/upload.ts",
        "src/adapters/r2/errors.ts",
        "src/adapters/r2/hash.ts",
        "src/adapters/r2/multipart.ts",
        "src/adapters/r2/pump.ts",
        "src/adapters/r2/store.ts",
      ]),
    );
  });

  it("fails source stability when load inputs change before and after execution", () => {
    const loadScript = { path: "scripts/test-load.mjs", sha256: "a".repeat(64) };
    const declarations = { path: "scripts/test-load.d.mts", sha256: "b".repeat(64) };
    const unitTest = { path: "tests/unit/test-load.test.ts", sha256: "c".repeat(64) };
    const before = [loadScript, declarations, unitTest];

    expect(evaluateSourceStability(before, before)).toEqual({ passed: true, reasons: [] });
    expect(
      evaluateSourceStability(before, [loadScript, { ...declarations, sha256: "d".repeat(64) }]),
    ).toMatchObject({
      passed: false,
      reasons: expect.arrayContaining([
        "source file changed during load run: scripts/test-load.d.mts",
        "source file missing after load run: tests/unit/test-load.test.ts",
      ]),
    });
  });

  it("attempts every cleanup operation and records individual failures", async () => {
    const attempted: string[] = [];
    const result = await runCleanupOperations([
      {
        name: "persistence",
        run: async () => {
          attempted.push("persistence");
          throw Object.assign(new Error("permission denied"), { code: "EACCES" });
        },
      },
      {
        name: "config",
        run: async () => {
          attempted.push("config");
        },
      },
    ]);

    expect(attempted).toEqual(["persistence", "config"]);
    expect(result).toEqual([
      { name: "persistence", success: false, errorCode: "EACCES" },
      { name: "config", success: true, errorCode: null },
    ]);
  });

  it("writes a private fallback failure receipt for a preflight error", async () => {
    const loadRunsRoot = await mkdtemp(join(tmpdir(), "maven-load-preflight-"));
    try {
      const receiptAttempts: string[] = [];
      const result = await runLoadTest({
        loadRunsRoot,
        loadLocalConfig: () => LOCAL_LOAD_CONFIG,
        runCommand: successfulCommand,
        sourceHashes: async () => {
          throw new Error("preflight source inspection failed");
        },
        receiptWriter: async (filePath, contents) => {
          receiptAttempts.push(filePath);
          if (filePath.includes("/reports/load-receipt.json")) {
            throw Object.assign(new Error("primary receipt path is unavailable"), {
              code: "EACCES",
            });
          }
          await writeFile(filePath, contents, { encoding: "utf8", mode: 0o600 });
        },
      });

      expect(result.receipt.status).toBe("failed");
      expect(result.receipt.findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: "LOAD_HARNESS_FAILURE" }),
          expect.objectContaining({ code: "SOURCE_CHANGED_DURING_LOAD" }),
        ]),
      );
      expect(receiptAttempts).toHaveLength(2);
      expect(dirname(result.receiptPath)).toBe(loadRunsRoot);
      expect(relative(loadRunsRoot, result.receiptPath)).not.toContain("/");
      const persisted = JSON.parse(await readFile(result.receiptPath, "utf8"));
      expect(persisted.status).toBe("failed");
      expect(persisted.paths.receipt).toBe(result.receipt.paths.receipt);
      expect(loadReceiptExitCode(result.receipt)).toBe(1);
      if (process.platform !== "win32") {
        expect((await stat(result.receiptPath)).mode & 0o777).toBe(0o600);
      }
    } finally {
      await rm(loadRunsRoot, { recursive: true, force: true });
    }
  });

  it("uses the load-runs root fallback when a private run directory cannot be allocated", async () => {
    const loadRunsRoot = await mkdtemp(join(tmpdir(), "maven-load-no-run-"));
    try {
      const result = await runLoadTest({
        loadRunsRoot,
        createRunDirectory: async () => {
          throw Object.assign(new Error("run directory allocation denied"), { code: "EACCES" });
        },
      });

      expect(result.receipt.status).toBe("failed");
      expect(result.receipt.paths.run).toBeNull();
      expect(result.receipt.paths.reports).toBeNull();
      expect(result.receipt.findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: "LOAD_HARNESS_FAILURE" }),
          expect.objectContaining({ code: "PRIMARY_RECEIPT_WRITE_FAILURE" }),
        ]),
      );
      expect(dirname(result.receiptPath)).toBe(loadRunsRoot);
      expect((await readFile(result.receiptPath, "utf8")).length).toBeGreaterThan(0);
      expect(loadReceiptExitCode(result.receipt)).toBe(1);
    } finally {
      await rm(loadRunsRoot, { recursive: true, force: true });
    }
  });

  it("writes a sanitized failed receipt when setup fails after the Worker starts", async () => {
    const loadRunsRoot = await mkdtemp(join(tmpdir(), "maven-load-started-"));
    let bootstrapSecret = "";
    let stopped = false;
    try {
      const result = await runLoadTest({
        loadRunsRoot,
        loadLocalConfig: () => LOCAL_LOAD_CONFIG,
        runCommand: successfulCommand,
        startWorker: (_commands, _options, secrets) => {
          bootstrapSecret = secrets[0] ?? "";
          return {};
        },
        waitForHealthy: async () => {
          throw new Error(`health check failed with ${bootstrapSecret}`);
        },
        stopWorker: async () => {
          stopped = true;
        },
      });

      expect(stopped).toBe(true);
      expect(bootstrapSecret).not.toBe("");
      expect(result.receipt.status).toBe("failed");
      expect(result.receipt.findings).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: "LOAD_HARNESS_FAILURE" })]),
      );
      const persistedText = await readFile(result.receiptPath, "utf8");
      expect(persistedText).not.toContain(bootstrapSecret);
      expect(JSON.parse(persistedText)).toMatchObject({
        status: "failed",
        reads: null,
        uploads: [],
      });
    } finally {
      await rm(loadRunsRoot, { recursive: true, force: true });
    }
  });

  it("attempts all cleanup after a cleanup failure and returns a failed receipt", async () => {
    const loadRunsRoot = await mkdtemp(join(tmpdir(), "maven-load-cleanup-"));
    const removed: string[] = [];
    try {
      const result = await runLoadTest({
        loadRunsRoot,
        loadLocalConfig: () => LOCAL_LOAD_CONFIG,
        runCommand: successfulCommand,
        startWorker: () => ({}),
        waitForHealthy: async () => {
          throw new Error("setup stopped before inspector startup");
        },
        stopWorker: async () => {},
        removePath: async (filePath, options) => {
          removed.push(filePath);
          if (filePath.endsWith("/persist")) {
            throw Object.assign(new Error("persistence cleanup denied"), { code: "EACCES" });
          }
          await rm(filePath, options);
        },
      });

      expect(result.receipt.status).toBe("failed");
      expect(result.receipt.isolation.cleanup).toHaveLength(7);
      expect(result.receipt.isolation.cleanup).toEqual(
        expect.arrayContaining([
          { name: "remove-persistence", success: false, errorCode: "EACCES" },
          { name: "remove-config", success: true, errorCode: null },
          { name: "remove-dev-vars", success: true, errorCode: null },
        ]),
      );
      expect(removed.some((filePath) => filePath.endsWith("/persist"))).toBe(true);
      expect(removed.some((filePath) => filePath.endsWith("/wrangler.jsonc"))).toBe(true);
      expect(removed.some((filePath) => filePath.endsWith("/.dev.vars"))).toBe(true);
      expect(result.receipt.findings).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: "REMOVE_PERSISTENCE_FAILURE" })]),
      );
    } finally {
      await rm(loadRunsRoot, { recursive: true, force: true });
    }
  });

  it("redacts generated secrets from strings and nested receipt data", () => {
    const secret = "generated-secret-that-must-not-appear";
    const input = {
      message: `request used ${secret}`,
      nested: [`Bearer ${secret}`, { value: secret }],
    };

    const redacted = redactKnownSecrets(input, [secret]);

    expect(JSON.stringify(redacted)).not.toContain(secret);
    expect(redacted).toEqual({
      message: "request used [redacted]",
      nested: ["Bearer [redacted]", { value: "[redacted]" }],
    });
  });
});
