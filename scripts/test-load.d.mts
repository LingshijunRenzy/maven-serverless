export const READ_WARMUP_REQUESTS: 50;
export const READ_CONCURRENCY: 20;
export const READ_REQUEST_COUNT: 2_000;
export const READ_TTFB_P95_LIMIT_MS: 200;
export const UPLOAD_SIZES_BYTES: readonly [8_388_608, 33_554_432, 67_108_864];
export const UPLOAD_CONCURRENCY_LEVELS: readonly [1, 4];
export const STREAMING_OVERHEAD_BYTES: number;
export const CPU_PROFILE_MIN_COVERAGE_RATIO: 0.8;
export const CPU_PROFILE_MIN_SAMPLE_COUNT: 2;
export const REQUIRED_STREAMING_SOURCE_PATHS: readonly string[];

export interface ReadLoadInput {
  readonly warmupRequests: number;
  readonly concurrency: number;
  readonly requestedRequests: number;
  readonly completedRequests: number;
  readonly errors: number;
  readonly p95TtfbMs: number;
  readonly limitMs: number;
}

export interface GateResult {
  readonly passed: boolean;
  readonly reasons: readonly string[];
}

export interface CleanupOperation {
  readonly name: string;
  readonly run: () => void | Promise<void>;
}

export interface CleanupResult {
  readonly name: string;
  readonly success: boolean;
  readonly errorCode: string | null;
}

export interface SourceHashEntry {
  readonly path: string;
  readonly sha256: string;
}

export interface StreamingMemoryProfile {
  readonly artifactBytes: number;
  readonly lengthMode: "known" | "unknown";
  readonly concurrency: 1 | 4;
  readonly baselineBackingBytes: number;
  readonly peakBackingBytes: number;
}

export interface UploadMatrixScenario {
  readonly sizeBytes: number;
  readonly lengthMode: "known" | "unknown";
  readonly concurrency: 1 | 4;
  readonly status: "passed" | "failed";
  readonly requestCount?: number;
  readonly fifthUnknownStatus?: number | null;
  readonly slotReleaseProbeStatus?: number | null;
  readonly slotReleaseProbeVerification?: {
    readonly path: string;
    readonly sizeBytes: number;
    readonly sha256: string;
    readonly getVerified: true;
  } | null;
  readonly slotReleaseProbeAfterMainUploads?: boolean | null;
  readonly abortedUnknownUpload?: {
    readonly path: string;
    readonly outcome: string;
    readonly errorCode?: string;
    readonly sentBytes?: number;
  } | null;
  readonly rejectedUploadVerification?: {
    readonly path: string;
    readonly status: number;
    readonly published: false;
  } | null;
  readonly artifacts?: readonly {
    readonly path: string;
    readonly sizeBytes: number;
    readonly sha256: string;
    readonly getVerified: true;
  }[];
}

export function nearestRankPercentile(samples: readonly number[], percentile: number): number;
export function evaluateReadLoad(input: ReadLoadInput): GateResult;
export function evaluateStreamingMemory(profiles: readonly StreamingMemoryProfile[]): GateResult;
export function evaluateUploadMatrix(scenarios: readonly UploadMatrixScenario[]): GateResult;
export function runCleanupOperations(
  operations: readonly CleanupOperation[],
): Promise<readonly CleanupResult[]>;
export function redactKnownSecrets<T>(value: T, secrets: readonly string[]): T;

export interface WorkerHeapUsage {
  readonly usedSize: number;
  readonly totalSize: number;
  readonly embedderHeapUsedSize: number;
  readonly backingStorageSize: number;
  readonly mallocedMemory?: number;
  readonly peakMallocedMemory?: number;
  readonly externalMemory?: number;
}

export interface WorkerInspectorProfileSummary {
  readonly allocation: {
    readonly sampleCount: number;
    readonly validSampleCount: number;
    readonly invalidSampleCount: number;
    readonly samplesValid: boolean;
    readonly nodeCount: number;
    readonly largestSampledAllocationBytes: number;
    readonly largestAggregatedCallSiteSelfSizeBytes: number;
    readonly topCallSites: readonly {
      readonly functionName: string;
      readonly scriptName: string;
      readonly line: number;
      readonly column: number;
      readonly aggregatedSelfSizeBytes: number;
      readonly sampledAllocationCount: number;
    }[];
    readonly path: string;
  };
  readonly cpuProfile: {
    readonly nodeCount: number;
    readonly sampleCount: number;
    readonly timeDeltasValid: boolean;
    readonly wallDurationMs: number;
    readonly profileSampleCoverageMs: number;
    readonly profileSampleCoverageRatio: number;
    readonly topCallSites: readonly {
      readonly functionName: string;
      readonly scriptName: string;
      readonly line: number;
      readonly column: number;
      readonly hitCount: number;
    }[];
    readonly path: string;
  };
  readonly baseline: WorkerHeapUsage;
  readonly peak: WorkerHeapUsage;
  readonly final: WorkerHeapUsage;
}

export function maximumWorkerHeapUsage(...usages: readonly WorkerHeapUsage[]): WorkerHeapUsage;
export function summarizeAllocationProfile(profile: unknown): {
  readonly sampleCount: number;
  readonly validSampleCount: number;
  readonly invalidSampleCount: number;
  readonly samplesValid: boolean;
  readonly nodeCount: number;
  readonly largestSampledAllocationBytes: number;
  readonly largestAggregatedCallSiteSelfSizeBytes: number;
  readonly topCallSites: readonly {
    readonly functionName: string;
    readonly scriptName: string;
    readonly line: number;
    readonly column: number;
    readonly aggregatedSelfSizeBytes: number;
    readonly sampledAllocationCount: number;
  }[];
};
export function summarizeCpuProfile(profile: unknown): {
  readonly nodeCount: number;
  readonly sampleCount: number;
  readonly timeDeltasValid: boolean;
  readonly wallDurationMs: number;
  readonly profileSampleCoverageMs: number;
  readonly profileSampleCoverageRatio: number;
  readonly topCallSites: readonly {
    readonly functionName: string;
    readonly scriptName: string;
    readonly line: number;
    readonly column: number;
    readonly hitCount: number;
  }[];
};
export function evaluateInspectorProfileEvidence(
  summary: unknown,
  largestArtifactBytes: number,
): GateResult;
export function sourceManifest(): Promise<readonly string[]>;
export function evaluateSourceStability(
  before: readonly SourceHashEntry[],
  after: readonly SourceHashEntry[],
): GateResult;
export function loadReceiptExitCode(receipt: unknown): 0 | 1;

export interface LoadRunReceipt {
  readonly schemaVersion: 1;
  readonly format: "maven-serverless-load";
  readonly status: "passed" | "failed";
  readonly runId: string | null;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly versions: {
    readonly node: string;
    readonly pnpm: string | null;
    readonly wrangler: string | null;
  };
  readonly reads: {
    readonly warmupRequests: number;
    readonly concurrency: number;
    readonly requestedRequests: number;
    readonly completedRequests: number;
    readonly errors: number;
    readonly ttfbMs: {
      readonly p50: number;
      readonly p95: number;
      readonly p99: number;
      readonly max: number;
    } | null;
    readonly completeMs: {
      readonly p50: number;
      readonly p95: number;
      readonly p99: number;
      readonly max: number;
    } | null;
    readonly throughputRequestsPerSecond: number | null;
  } | null;
  readonly uploads: readonly Record<string, unknown>[];
  readonly uploadGate: GateResult;
  readonly slowConsumer: Record<string, unknown> | null;
  readonly memory: {
    readonly gate: GateResult;
    readonly profileGate: GateResult;
    readonly profiles: readonly StreamingMemoryProfile[];
    readonly evidence: {
      readonly largestArtifactBytes: number;
      readonly largestPhasePeakBackingStorageBytes: number;
      readonly largestPhaseBackingStorageIncreaseBytes: number;
      readonly comparison: string;
      readonly largestSampledAllocationBytes: number;
      readonly allocationSamplingScope: string;
      readonly allocationProfileMeaning: string;
      readonly cpuProfileMeaning: string;
      readonly cpuProfileMinimumCoverageRatio: number;
      readonly cpuProfileSampleCoverageMs: number | null;
      readonly cpuProfileSampleCoverageRatio: number | null;
    };
    readonly workerInspector: WorkerInspectorProfileSummary | null;
    readonly node: Record<string, unknown> | null;
    readonly workerdProcess: Record<string, unknown> | null;
  };
  readonly isolation: Record<string, unknown>;
  readonly sources: {
    readonly manifest: readonly string[];
    readonly afterManifest: readonly string[];
    readonly before: readonly SourceHashEntry[];
    readonly after: readonly SourceHashEntry[];
    readonly gate: GateResult;
  };
  readonly commands: readonly {
    readonly name: string;
    readonly success: boolean;
    readonly exitCode: number | null;
  }[];
  readonly limitations: readonly string[];
  readonly findings: readonly {
    readonly code: string;
    readonly message: string;
  }[];
  readonly paths: Record<string, string | null>;
}

export interface LoadTestCommandRecord {
  readonly name: string;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly success: boolean;
  readonly durationMs: number | null;
  readonly launchError?: string | null;
  readonly logCaptureError?: string | null;
  readonly healthCheck?: string;
  readonly stopSignal?: string | null;
  readonly forceStopSignal?: string | null;
  readonly portReleased?: boolean | null;
}

export interface LoadTestCommandOptions {
  readonly name: string;
  readonly logsDirectory: string;
  readonly [key: string]: unknown;
}

export interface LoadTestCommandResult {
  readonly record: LoadTestCommandRecord;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunLoadTestOptions {
  readonly loadRunsRoot?: string;
  readonly createRunDirectory?: () => Promise<{
    readonly runId: string;
    readonly runRoot: string;
  }>;
  readonly sourceManifest?: () => Promise<readonly string[]>;
  readonly sourceHashes?: (manifest: readonly string[]) => Promise<readonly SourceHashEntry[]>;
  readonly findAvailablePort?: () => Promise<number>;
  readonly loadLocalConfig?: () => unknown;
  readonly runCommand?: (
    commands: LoadTestCommandRecord[],
    options: LoadTestCommandOptions,
    secrets: readonly string[],
  ) => Promise<LoadTestCommandResult>;
  readonly startWorker?: (
    commands: LoadTestCommandRecord[],
    options: LoadTestCommandOptions,
    secrets: readonly string[],
  ) => unknown;
  readonly waitForHealthy?: (worker: unknown, origin: string) => Promise<void>;
  readonly stopWorker?: (worker: unknown, origin: string) => Promise<void>;
  readonly removePath?: (
    path: string,
    options: { readonly recursive?: boolean; readonly force?: boolean },
  ) => Promise<void>;
  readonly receiptWriter?: (path: string, contents: string) => Promise<void>;
}

export function runLoadTest(options?: RunLoadTestOptions): Promise<{
  readonly receipt: LoadRunReceipt;
  readonly receiptPath: string;
}>;
