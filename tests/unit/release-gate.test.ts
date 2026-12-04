import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertSanitizedReceipt,
  evaluateGate,
  parseReleaseGateOutput,
  redactText,
  writeReleaseReceipt,
} from "../../scripts/release-gate.mjs";

const temporaryDirectories: string[] = [];

async function makeTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "maven-release-gate-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function loadUploadScenarios() {
  const sizes = [8 * 1024 * 1024, 32 * 1024 * 1024, 64 * 1024 * 1024];
  return sizes.flatMap((sizeBytes) =>
    ["known", "unknown"].flatMap((lengthMode) =>
      [1, 4].map((concurrency) => {
        const probe = lengthMode === "unknown" && concurrency === 4;
        return {
          status: "passed",
          sizeBytes,
          lengthMode,
          concurrency,
          requestCount: concurrency,
          fifthUnknownStatus: probe ? 429 : null,
          slotReleaseProbeStatus: probe ? 201 : null,
          slotReleaseProbeVerification: probe
            ? {
                path: "com/load/probe.jar",
                sizeBytes: 64,
                sha256: "d".repeat(64),
                getVerified: true,
              }
            : null,
          abortedUnknownUpload: probe
            ? { path: "com/load/cancelled.jar", outcome: "client_aborted" }
            : null,
          rejectedUploadVerification: probe
            ? { path: "com/load/cancelled.jar", status: 404, published: false }
            : null,
          artifacts: Array.from({ length: concurrency }, (_, index) => ({
            path: `com/load/${lengthMode}/${sizeBytes}/${index}.jar`,
            sizeBytes,
            sha256: "a".repeat(64),
            getVerified: true,
          })),
        };
      }),
    ),
  );
}

function loadMemoryProfiles() {
  const sizes = [8 * 1024 * 1024, 32 * 1024 * 1024, 64 * 1024 * 1024];
  return sizes.flatMap((artifactBytes) =>
    ["known", "unknown"].flatMap((lengthMode) =>
      [1, 4].map((concurrency) => ({
        artifactBytes,
        lengthMode,
        concurrency,
        baselineBackingBytes: 1024 * 1024,
        peakBackingBytes: 6 * 1024 * 1024,
      })),
    ),
  );
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("Vitest gate evaluation", () => {
  it("accepts one nonzero passing summary", async () => {
    const result = await evaluateGate({
      kind: "vitest",
      exitCode: 0,
      signal: null,
      output: `
 Test Files  17 passed (17)
      Tests  279 passed (279)
   Duration  544ms
`,
      repositoryRoot: process.cwd(),
    });

    expect(result.status).toBe("passed");
    expect(result.counts).toEqual({
      total: 279,
      passed: 279,
      failed: 0,
      skipped: 0,
      flaky: 0,
    });
    expect(result.reasons).toEqual([]);
  });

  it.each([
    ["failing child", { exitCode: 1, output: "Tests  2 passed (2)\n" }],
    ["skipped tests", { exitCode: 0, output: "Tests  1 skipped | 2 passed (3)\n" }],
    ["flaky tests", { exitCode: 0, output: "Tests  1 flaky | 2 passed (3)\n" }],
    ["failed tests", { exitCode: 0, output: "Tests  1 failed | 2 passed (3)\n" }],
    ["zero tests", { exitCode: 0, output: "Tests  0 passed (0)\n" }],
    ["missing summary", { exitCode: 0, output: "RUN v5.1.2\n" }],
    ["ambiguous summaries", { exitCode: 0, output: "Tests  1 passed (1)\nTests  1 passed (1)\n" }],
    ["inconsistent total", { exitCode: 0, output: "Tests  1 skipped | 2 passed (4)\n" }],
  ])("fails closed for %s", async (_label, fixture) => {
    const result = await evaluateGate({
      kind: "vitest",
      exitCode: fixture.exitCode,
      signal: null,
      output: fixture.output,
      repositoryRoot: process.cwd(),
    });

    expect(result.status).toBe("failed");
    expect(result.reasons.length).toBeGreaterThan(0);
  });

  it("retains bounded failing test names in the gate reasons", async () => {
    const result = await evaluateGate({
      kind: "vitest",
      exitCode: 1,
      signal: null,
      output:
        " × tests/example.test.ts > demonstrates a failure 8ms\nTests  1 failed | 2 passed (3)\n",
      repositoryRoot: process.cwd(),
    });

    expect(result.status).toBe("failed");
    expect(result.reasons.join("\n")).toContain("tests/example.test.ts > demonstrates a failure");
  });
});

describe("Workers inventory evidence gate", () => {
  const vitestSummary = "Tests  3 passed (3)\n";
  const inventorySummary = {
    seeded: {
      files: 101_001,
      operations: 101_001,
      directories: 15,
      grants: 9,
      tokens: 12,
      repositories: 3,
    },
    afterCleanup: {
      files: 0,
      operations: 0,
      directories: 0,
      grants: 0,
      tokens: 0,
      repositories: 0,
    },
    seed: { rows: 101_001, batches: 2_021, elapsedMs: 1234 },
    summaries: [
      {
        viewer: "anonymous",
        elapsedMs: 50,
        pages: 1_000,
        items: 100_000,
        minimumPageSize: 100,
        maximumPageSize: 100,
        p95PageMs: 0.25,
        rowsRead: 100_000,
        rowsWritten: 0,
        queryPlan: [
          "SEARCH d USING COVERING INDEX directories_parent_name_idx",
          "SEARCH f USING INDEX files_parent_name_idx",
          "USE TEMP B-TREE FOR ORDER BY",
        ],
      },
    ],
  };

  it("requires and retains the 100k inventory profile", async () => {
    const result = await evaluateGate({
      kind: "workers",
      exitCode: 0,
      signal: null,
      output: `${vitestSummary}[CP11 inventory] ${JSON.stringify(inventorySummary)}\n`,
      repositoryRoot: process.cwd(),
    });

    expect(result.status).toBe("passed");
    expect(result.counts.total).toBe(3);
    expect(result.summary).toMatchObject({
      inventory: {
        afterCleanup: { files: 0, operations: 0, repositories: 0 },
        seed: { rows: 101_001 },
        traversals: [
          {
            viewer: "anonymous",
            pages: 1_000,
            items: 100_000,
            rowsRead: 100_000,
            rowsWritten: 0,
          },
        ],
      },
    });
  });

  it("fails closed when Workers pass without inventory evidence", async () => {
    const result = await evaluateGate({
      kind: "workers",
      exitCode: 0,
      signal: null,
      output: vitestSummary,
      repositoryRoot: process.cwd(),
    });

    expect(result.status).toBe("failed");
    expect(result.reasons.join("\n")).toMatch(/inventory/iu);
  });

  it("fails closed when the 100k traversal does not use both directory indexes", async () => {
    const invalidInventory = structuredClone(inventorySummary);
    const invalidTraversal = invalidInventory.summaries[0];
    if (invalidTraversal === undefined) {
      throw new Error("Missing inventory traversal fixture");
    }
    invalidTraversal.queryPlan = ["SCAN f", "USE TEMP B-TREE FOR ORDER BY"];
    const result = await evaluateGate({
      kind: "workers",
      exitCode: 0,
      signal: null,
      output: `${vitestSummary}[CP11 inventory] ${JSON.stringify(invalidInventory)}\n`,
      repositoryRoot: process.cwd(),
    });

    expect(result.status).toBe("failed");
    expect(result.reasons.join("\n")).toMatch(/indexed 100k traversal/iu);
  });
});

describe("structured gate receipts", () => {
  it("validates both client receipts and hashes their reports", async () => {
    const repositoryRoot = await makeTemporaryDirectory();
    const mavenRoot = join(repositoryRoot, ".state/client-runs/maven");
    const gradleRoot = join(repositoryRoot, ".state/gradle-clients-gradle");
    const mavenReport = join(mavenRoot, "reports/summary.json");
    const mavenReceipt = join(mavenRoot, "reports/receipt.json");
    const gradleReport = join(gradleRoot, "reports/summary.json");
    await writeJson(mavenReport, {
      status: "passed",
      assertions: 123,
      counts: { requests: 237 },
      versions: { maven: "3.10.0", java: 21, gradle: "9.8.2" },
    });
    await writeJson(mavenReceipt, {
      status: "passed",
      assertions: 123,
      counts: { requests: 237 },
      report: mavenReport,
    });
    await writeJson(gradleReport, {
      status: "passed",
      assertions: { total: 288, passed: 288 },
      requests: { total: 355 },
      versions: { gradle: "9.8.2", maven: "3.10.0" },
    });

    const output = [
      JSON.stringify({
        status: "passed",
        report: mavenReport,
        assertions: 123,
        requests: 237,
      }),
      JSON.stringify({
        status: "passed",
        report: ".state/gradle-clients-gradle/reports/summary.json",
        assertions: { total: 288, passed: 288 },
        requests: 355,
      }),
    ].join("\n");

    const result = await evaluateGate({
      kind: "clients",
      exitCode: 0,
      signal: null,
      output,
      repositoryRoot,
    });

    expect(result.status).toBe("passed");
    expect(result.counts).toEqual({
      total: 411,
      passed: 411,
      failed: 0,
      skipped: 0,
      flaky: 0,
    });
    expect(result.references).toHaveLength(3);
    expect(result.references.every((reference) => /^[a-f0-9]{64}$/u.test(reference.sha256))).toBe(
      true,
    );
    expect(result.summary).toMatchObject({
      maven: { assertions: 123, requests: 237 },
      gradle: { assertions: 288, requests: 355 },
    });
  });

  it("fails when either client report or receipt is missing", async () => {
    const repositoryRoot = await makeTemporaryDirectory();
    const output = JSON.stringify({
      status: "passed",
      report: "missing/reports/summary.json",
      assertions: 1,
      requests: 1,
    });
    const result = await evaluateGate({
      kind: "clients",
      exitCode: 0,
      signal: null,
      output,
      repositoryRoot,
    });

    expect(result.status).toBe("failed");
    expect(result.reasons.join("\n")).toMatch(/client|report|receipt/iu);
  });

  it("requires the Maven client receipt in addition to its report", async () => {
    const repositoryRoot = await makeTemporaryDirectory();
    const mavenReport = join(repositoryRoot, ".state/client-runs/maven/reports/summary.json");
    const gradleReport = join(repositoryRoot, ".state/gradle-clients-gradle/reports/summary.json");
    await writeJson(mavenReport, { status: "passed", assertions: 1, requests: { total: 1 } });
    await writeJson(gradleReport, {
      status: "passed",
      assertions: { total: 1, passed: 1 },
      requests: { total: 1 },
    });
    const result = await evaluateGate({
      kind: "clients",
      exitCode: 0,
      signal: null,
      output: [
        JSON.stringify({
          status: "passed",
          report: ".state/client-runs/maven/reports/summary.json",
          assertions: 1,
          requests: 1,
        }),
        JSON.stringify({
          status: "passed",
          report: ".state/gradle-clients-gradle/reports/summary.json",
          assertions: { total: 1, passed: 1 },
          requests: 1,
        }),
      ].join("\n"),
      repositoryRoot,
    });

    expect(result.status).toBe("failed");
    expect(result.reasons.join("\n")).toMatch(/maven client receipt/iu);
  });

  it("retains the failed client report status and hash", async () => {
    const repositoryRoot = await makeTemporaryDirectory();
    const mavenReport = join(repositoryRoot, ".state/client-runs/maven/reports/summary.json");
    const mavenReceipt = join(repositoryRoot, ".state/client-runs/maven/reports/receipt.json");
    const gradleReport = join(repositoryRoot, ".state/gradle-clients-gradle/reports/summary.json");
    await writeJson(mavenReport, { status: "passed", assertions: 1, requests: { total: 1 } });
    await writeJson(mavenReceipt, { status: "passed", assertions: 1, requests: { total: 1 } });
    await writeJson(gradleReport, {
      status: "failed",
      assertions: { total: 1, passed: 0, failed: 1 },
      message: "bounded test failure",
    });
    const result = await evaluateGate({
      kind: "clients",
      exitCode: 1,
      signal: null,
      output: [
        JSON.stringify({
          status: "passed",
          report: ".state/client-runs/maven/reports/summary.json",
          assertions: 1,
          requests: 1,
        }),
        JSON.stringify({
          status: "failed",
          report: ".state/gradle-clients-gradle/reports/summary.json",
          message: "bounded test failure",
        }),
      ].join("\n"),
      repositoryRoot,
    });

    expect(result.status).toBe("failed");
    expect(result.reasons.join("\n")).toMatch(/gradle.*failed|failed.*gradle/iu);
    expect(result.references.some((reference) => reference.path.includes("gradle-clients"))).toBe(
      true,
    );
    expect(result.counts).toEqual({
      total: 2,
      passed: 1,
      failed: 1,
      skipped: 0,
      flaky: 0,
    });
  });

  it("validates recovery, browser, and budget outputs", async () => {
    const repositoryRoot = await makeTemporaryDirectory();
    const recoveryPath = join(repositoryRoot, ".state/recovery/recovery-receipt.json");
    const browserPath = join(repositoryRoot, ".state/browser/receipt.json");
    await writeJson(recoveryPath, {
      status: "passed",
      manifestVersion: 3,
      completeRestore: { objectCount: 2 },
      repeatedValidation: { objectCount: 2 },
      missingObjectRejected: "R2_OBJECT_MISSING",
      inconsistentObjectRejected: "R2_OBJECT_INCONSISTENT",
      commandCount: 19,
      paths: { receipt: ".state/recovery/recovery-receipt.json" },
    });
    await writeJson(browserPath, {
      status: "passed",
      versions: { playwright: "Version 1.65.1" },
      commands: [{ name: "pnpm exec playwright test", success: true }],
      tests: {
        total: 19,
        passed: 19,
        failed: 0,
        skipped: 0,
        flaky: 0,
        runnerErrors: 0,
        failuresTotal: 0,
      },
      files: { bootstrapSecretInLogsOrReports: false },
    });

    const recovery = await evaluateGate({
      kind: "recovery",
      exitCode: 0,
      signal: null,
      output: `pnpm header\n${JSON.stringify(
        {
          status: "passed",
          manifestVersion: 3,
          completeRestore: { objectCount: 2 },
          repeatedValidation: { objectCount: 2 },
          missingObjectRejected: "R2_OBJECT_MISSING",
          inconsistentObjectRejected: "R2_OBJECT_INCONSISTENT",
          commandCount: 19,
          paths: { receipt: ".state/recovery/recovery-receipt.json" },
        },
        null,
        2,
      )}\n`,
      repositoryRoot,
    });
    const browser = await evaluateGate({
      kind: "browser",
      exitCode: 0,
      signal: null,
      output: JSON.stringify({
        status: "passed",
        tests: { total: 19, passed: 19, skipped: 0, flaky: 0 },
        receipt: ".state/browser/receipt.json",
      }),
      repositoryRoot,
    });
    const budget = await evaluateGate({
      kind: "budget",
      exitCode: 0,
      signal: null,
      output: JSON.stringify({
        schemaVersion: 1,
        status: "pass",
        client: {
          entryCount: 1,
          assetReferenceCount: 2,
          js: { gzipBytes: 11_722, limitGzipBytes: 61_440 },
          css: { gzipBytes: 2_605, limitGzipBytes: 25_600 },
        },
        worker: { gzipBytes: 264_641 },
        findings: [],
      }),
      repositoryRoot,
    });

    expect(recovery.status).toBe("passed");
    expect(browser.status).toBe("passed");
    expect(budget.status).toBe("passed");
    expect(recovery.references).toHaveLength(1);
    expect(browser.references).toHaveLength(1);
    expect(budget.summary).toMatchObject({ jsGzipBytes: 11_722, cssGzipBytes: 2_605 });
  });

  it("validates the security receipt, Chromium evidence, audits, and ws resolution", async () => {
    const repositoryRoot = await makeTemporaryDirectory();
    const auditAllPath = join(repositoryRoot, ".state/security/audit-all.json");
    const auditProdPath = join(repositoryRoot, ".state/security/audit-prod.json");
    const wsPath = join(repositoryRoot, ".state/security/ws-paths.json");
    const browserPath = join(repositoryRoot, ".state/security/browser/receipt.json");
    const securityPath = join(repositoryRoot, ".state/security/security-receipt.json");
    const audit = {
      metadata: {
        vulnerabilities: {
          info: 0,
          low: 0,
          moderate: 0,
          high: 0,
          critical: 0,
        },
      },
      advisories: {},
    };
    const ws = [{ name: "ws", version: "8.23.0", path: "node_modules/.pnpm/ws@8.23.0" }];
    await writeJson(auditAllPath, audit);
    await writeJson(auditProdPath, audit);
    await writeJson(wsPath, ws);
    await writeJson(browserPath, {
      status: "passed",
      browser: { project: "chromium", suite: "security" },
      tests: { total: 1, passed: 1, failed: 0, skipped: 0, flaky: 0 },
      files: { bootstrapSecretInLogsOrReports: false },
    });
    const fileHash = async (path: string) =>
      createHash("sha256")
        .update(await readFile(path))
        .digest("hex");
    await writeJson(securityPath, {
      schemaVersion: 1,
      format: "maven-serverless-security",
      status: "passed",
      behaviors: Array.from({ length: 7 }, (_, index) => ({
        id: `SEC-${String(index + 1).padStart(2, "0")}`,
        status: "passed",
      })),
      workers: {
        status: "passed",
        counts: { total: 1, passed: 1, failed: 0, skipped: 0, flaky: 0 },
        reasons: [],
      },
      browser: {
        status: "passed",
        counts: { total: 1, passed: 1, failed: 0, skipped: 0, flaky: 0 },
        receipt: ".state/security/browser/receipt.json",
        reasons: [],
      },
      dependencies: {
        status: "passed",
        auditAll: {
          status: "passed",
          vulnerabilities: audit.metadata.vulnerabilities,
          advisoryCount: 0,
          advisories: [],
          path: ".state/security/audit-all.json",
          sha256: await fileHash(auditAllPath),
        },
        auditProd: {
          status: "passed",
          vulnerabilities: audit.metadata.vulnerabilities,
          advisoryCount: 0,
          advisories: [],
          path: ".state/security/audit-prod.json",
          sha256: await fileHash(auditProdPath),
        },
        wsResolution: {
          status: "passed",
          expectedVersion: "8.23.0",
          resolvedVersions: ["8.23.0"],
          path: ".state/security/ws-paths.json",
          sha256: await fileHash(wsPath),
        },
      },
      counts: { total: 5, passed: 5, failed: 0, skipped: 0, flaky: 0 },
      reasons: [],
    });
    const marker = {
      schemaVersion: 1,
      kind: "security-gate",
      status: "passed",
      receipt: ".state/security/security-receipt.json",
      counts: { total: 5, passed: 5, failed: 0, skipped: 0, flaky: 0 },
    };
    const result = await evaluateGate({
      kind: "security",
      exitCode: 0,
      signal: null,
      output: `SECURITY_GATE_RESULT:${JSON.stringify(marker)}\n`,
      repositoryRoot,
    });
    expect(result.status).toBe("passed");
    expect(result.references).toHaveLength(5);
    expect(result.summary).toMatchObject({
      behaviors: ["SEC-01", "SEC-02", "SEC-03", "SEC-04", "SEC-05", "SEC-06", "SEC-07"],
      audits: { wsVersions: ["8.23.0"] },
    });

    await writeFile(wsPath, `${JSON.stringify([{ name: "ws", version: "8.21.0" }])}\n`, "utf8");
    const tampered = await evaluateGate({
      kind: "security",
      exitCode: 0,
      signal: null,
      output: `SECURITY_GATE_RESULT:${JSON.stringify(marker)}\n`,
      repositoryRoot,
    });
    expect(tampered.status).toBe("failed");
    expect(tampered.reasons.join("\n")).toMatch(/hash does not match/iu);
  });

  it("rejects failed, skipped, malformed, and missing structured receipts", async () => {
    const repositoryRoot = await makeTemporaryDirectory();
    const browserPath = join(repositoryRoot, ".state/browser/receipt.json");
    await writeJson(browserPath, {
      status: "passed",
      tests: { total: 2, passed: 1, failed: 0, skipped: 1, flaky: 0 },
    });
    const browser = await evaluateGate({
      kind: "browser",
      exitCode: 0,
      signal: null,
      output: JSON.stringify({
        status: "passed",
        tests: { total: 2, passed: 1, skipped: 1, flaky: 0 },
        receipt: ".state/browser/receipt.json",
      }),
      repositoryRoot,
    });
    const recovery = await evaluateGate({
      kind: "recovery",
      exitCode: 0,
      signal: null,
      output: JSON.stringify({
        status: "passed",
        manifestVersion: 3,
        commandCount: 1,
        paths: { receipt: ".state/recovery/missing.json" },
      }),
      repositoryRoot,
    });
    const budget = await evaluateGate({
      kind: "budget",
      exitCode: 0,
      signal: null,
      output: JSON.stringify({
        schemaVersion: 1,
        status: "pass",
        client: { entryCount: 0, js: { gzipBytes: 0 }, css: { gzipBytes: 0 } },
        findings: [],
      }),
      repositoryRoot,
    });

    expect(browser.status).toBe("failed");
    expect(recovery.status).toBe("failed");
    expect(budget.status).toBe("failed");
  });

  it("requires and retains a complete load profile receipt", async () => {
    const repositoryRoot = await makeTemporaryDirectory();
    const loadPath = join(repositoryRoot, ".state/load-runs/run/reports/load-receipt.json");
    const sourcePath = join(repositoryRoot, "src/index.tsx");
    const sourceBytes = "export {};\n";
    await mkdir(join(sourcePath, ".."), { recursive: true });
    await writeFile(sourcePath, sourceBytes, "utf8");
    const sourceSha256 = createHash("sha256").update(sourceBytes).digest("hex");
    await writeJson(loadPath, {
      schemaVersion: 1,
      format: "maven-serverless-load",
      status: "passed",
      reads: {
        warmupRequests: 50,
        concurrency: 20,
        requestedRequests: 2_000,
        completedRequests: 2_000,
        errors: 0,
        ttfbMs: { p50: 20, p95: 100, p99: 150, max: 200 },
      },
      uploads: loadUploadScenarios(),
      uploadGate: { passed: true, reasons: [] },
      slowConsumer: {
        sizeBytes: 8 * 1024 * 1024,
        cancellation: "after_2MiB",
        postCancelHeadStatus: 200,
        verifiedGet: {
          bytes: 8 * 1024 * 1024,
          sha256: "a".repeat(64),
        },
        heap: { backingStorageIncreaseBytes: 2048 },
      },
      memory: {
        gate: { passed: true, reasons: [] },
        profileGate: { passed: true, reasons: [] },
        profiles: loadMemoryProfiles(),
        evidence: { largestArtifactBytes: 67_108_864 },
      },
      isolation: {
        cloudCredentialsPresent: false,
        persistenceRemoved: true,
        configRemoved: true,
        devVarsRemoved: true,
        cleanup: [{ name: "stop-worker", success: true, errorCode: null }],
      },
      sources: {
        before: [{ path: "src/index.tsx", sha256: sourceSha256 }],
        after: [{ path: "src/index.tsx", sha256: sourceSha256 }],
        gate: { passed: true, reasons: [] },
      },
      limitations: ["Local workerd only."],
      findings: [],
    });

    const output = JSON.stringify({
      status: "passed",
      receipt: ".state/load-runs/run/reports/load-receipt.json",
      reads: { errors: 0 },
      uploadScenarioCount: 12,
      findings: [],
      memoryGate: { passed: true },
    });
    const result = await evaluateGate({
      kind: "load",
      exitCode: 0,
      signal: null,
      output,
      repositoryRoot,
    });

    expect(result.status).toBe("passed");
    expect(result.counts).toEqual({
      total: 3,
      passed: 3,
      failed: 0,
      skipped: 0,
      flaky: 0,
    });
    expect(result.references).toHaveLength(1);
    expect(result.summary).toMatchObject({
      profile: {
        reads: { concurrency: 20, completedRequests: 2_000, errors: 0 },
        memory: { gate: { passed: true }, profileGate: { passed: true } },
        sources: { gate: { passed: true } },
      },
    });

    await writeFile(sourcePath, "export const changed = true;\n", "utf8");
    const stale = await evaluateGate({
      kind: "load",
      exitCode: 0,
      signal: null,
      output,
      repositoryRoot,
    });
    expect(stale.status).toBe("failed");
    expect(stale.reasons.join("\n")).toMatch(/source.*changed|hash/iu);
  });

  it("fails closed on missing or failed load receipts", async () => {
    const repositoryRoot = await makeTemporaryDirectory();
    const missing = await evaluateGate({
      kind: "load",
      exitCode: 0,
      signal: null,
      output: JSON.stringify({
        status: "passed",
        receipt: ".state/load-runs/missing/reports/load-receipt.json",
      }),
      repositoryRoot,
    });

    const failedPath = join(repositoryRoot, ".state/load-runs/failed/reports/load-receipt.json");
    await writeJson(failedPath, {
      schemaVersion: 1,
      format: "maven-serverless-load",
      status: "failed",
      findings: [{ code: "READ_LATENCY", message: "late" }],
      memory: { gate: { passed: false }, profiles: [] },
      uploads: [],
    });
    const failed = await evaluateGate({
      kind: "load",
      exitCode: 1,
      signal: null,
      output: JSON.stringify({
        status: "failed",
        receipt: ".state/load-runs/failed/reports/load-receipt.json",
        findings: [{ code: "READ_LATENCY" }],
        memoryGate: { passed: false },
      }),
      repositoryRoot,
    });

    expect(missing.status).toBe("failed");
    expect(failed.status).toBe("failed");
    expect(failed.reasons.join("\n")).toMatch(/receipt|load|memory|exited/iu);
  });

  it("rejects load receipts whose nested upload, profile, or source gates fail", async () => {
    const repositoryRoot = await makeTemporaryDirectory();
    const loadPath = join(repositoryRoot, ".state/load-runs/run/reports/load-receipt.json");
    await writeJson(loadPath, {
      schemaVersion: 1,
      format: "maven-serverless-load",
      status: "passed",
      reads: {
        warmupRequests: 50,
        concurrency: 20,
        requestedRequests: 2_000,
        completedRequests: 2_000,
        errors: 0,
        ttfbMs: { p95: 20 },
      },
      uploads: loadUploadScenarios(),
      uploadGate: { passed: false, reasons: ["upload failed"] },
      slowConsumer: {
        sizeBytes: 8 * 1024 * 1024,
        cancellation: "after_2MiB",
        postCancelHeadStatus: 200,
        verifiedGet: { bytes: 8 * 1024 * 1024, sha256: "a".repeat(64) },
        heap: {},
      },
      memory: {
        gate: { passed: true, reasons: [] },
        profileGate: { passed: false, reasons: ["profile coverage too low"] },
        profiles: loadMemoryProfiles(),
        evidence: { largestArtifactBytes: 67_108_864 },
      },
      isolation: {},
      sources: {
        before: [],
        after: [],
        gate: { passed: false, reasons: ["source hash changed"] },
      },
      limitations: ["Local only."],
      findings: [],
    });
    const result = await evaluateGate({
      kind: "load",
      exitCode: 0,
      signal: null,
      output: JSON.stringify({
        status: "passed",
        receipt: ".state/load-runs/run/reports/load-receipt.json",
        reads: { errors: 0 },
        uploadScenarioCount: 12,
        findings: [],
        memoryGate: { passed: true },
      }),
      repositoryRoot,
    });

    expect(result.status).toBe("failed");
    expect(result.reasons.join("\n")).toMatch(/upload gate|profile gate|source/iu);
  });
});

describe("sanitized release receipt", () => {
  it("accepts one coherent aggregate marker and rejects malformed duplicates", () => {
    const minimumCounts: Record<string, number> = {
      unit: 324,
      workers: 310,
      security: 88,
      clients: 412,
      recovery: 5,
      browser: 21,
      budget: 1,
    };
    const markerValue = {
      schemaVersion: 1,
      kind: "test-all",
      status: "passed",
      behaviorManifest: {
        status: "passed",
        manifestSha256: "f".repeat(64),
        groups: 9,
        behaviorIds: 62,
        files: 83,
      },
      gates: [
        "build",
        "typecheck",
        "lint",
        "format",
        "unit",
        "workers",
        "security",
        "clients",
        "recovery",
        "browser",
        "budget",
      ].map((id) => ({
        id,
        status: "passed",
        exitCode: 0,
        counts: {
          total: minimumCounts[id] ?? 0,
          passed: minimumCounts[id] ?? 0,
          failed: 0,
          skipped: 0,
          flaky: 0,
        },
        references: [],
      })),
    };
    const marker = `RELEASE_GATE_RESULT:${JSON.stringify(markerValue)}`;

    expect(parseReleaseGateOutput(`pnpm output\n${marker}\n`)).toMatchObject({
      status: "passed",
      kind: "test-all",
    });
    expect(() => parseReleaseGateOutput(`${marker}\n${marker}\n`)).toThrow(/exactly one/iu);
    expect(() =>
      parseReleaseGateOutput(
        `RELEASE_GATE_RESULT:${JSON.stringify({ ...markerValue, behaviorManifest: undefined })}\n`,
      ),
    ).toThrow(/behavior manifest/iu);
    expect(() =>
      parseReleaseGateOutput(
        `RELEASE_GATE_RESULT:${JSON.stringify({
          ...markerValue,
          behaviorManifest: { ...markerValue.behaviorManifest, files: 82 },
        })}\n`,
      ),
    ).toThrow(/behavior manifest/iu);
    expect(() =>
      parseReleaseGateOutput(
        `RELEASE_GATE_RESULT:${JSON.stringify({
          schemaVersion: 1,
          kind: "test-all",
          status: "passed",
          gates: [
            "build",
            "typecheck",
            "lint",
            "format",
            "unit",
            "workers",
            "security",
            "clients",
            "recovery",
            "browser",
            "budget",
          ].map((id) => ({
            id,
            status: "passed",
            exitCode: 0,
            counts: { total: 0, passed: 0, failed: 0, skipped: 0, flaky: 0 },
          })),
        })}\n`,
      ),
    ).toThrow(/mandatory checks/iu);
    expect(() =>
      parseReleaseGateOutput(
        'RELEASE_GATE_RESULT:{"schemaVersion":1,"kind":"test-all","status":"passed","gates":[]}\n',
      ),
    ).toThrow(/required/iu);
    expect(() =>
      parseReleaseGateOutput(
        `RELEASE_GATE_RESULT:${JSON.stringify({
          schemaVersion: 1,
          kind: "test-all",
          status: "passed",
          gates: [
            "build",
            "typecheck",
            "lint",
            "format",
            "unit",
            "workers",
            "security",
            "clients",
            "recovery",
            "browser",
            "budget",
          ].map((id) => ({
            id,
            status: id === "unit" ? "failed" : "passed",
            exitCode: id === "unit" ? 1 : 0,
            counts: { total: 0, passed: 0, failed: 0, skipped: 0, flaky: 0 },
          })),
        })}\n`,
      ),
    ).toThrow(/status/iu);
  });

  it("redacts credentials before writing one private receipt", async () => {
    const repositoryRoot = await makeTemporaryDirectory();
    const unsafe =
      "Authorization: Bearer t_example.secret\nCookie: __Host-session=value\npassword=hello";
    expect(redactText(unsafe)).not.toContain("t_example.secret");
    expect(redactText(unsafe)).not.toContain("hello");
    expect(() =>
      assertSanitizedReceipt({
        accessToken: "must-not-survive",
        nested: { clientSecret: "must-not-survive", secretHash: "must-not-survive" },
      }),
    ).toThrow(/forbidden credential key/iu);

    const receipt = {
      schemaVersion: 1,
      kind: "local-release-check",
      status: "passed",
      versions: { node: "26.13.0", pnpm: "10.32.1" },
      totals: {
        gates: { total: 11, passed: 11, failed: 0, skipped: 0 },
        tests: { total: 10, passed: 10, failed: 0, skipped: 0 },
      },
      clients: [],
      budget: { status: "passed" },
      load: { status: "passed", profile: {}, inventory: {} },
      limits: {
        localOnly: true,
        cloudVerified: false,
        statements: ["Local checks do not prove Cloudflare production limits."],
      },
      diagnostic: unsafe,
    };
    expect(() => assertSanitizedReceipt(receipt)).toThrow(/credential/iu);

    const path = await writeReleaseReceipt(repositoryRoot, receipt);
    const runDirectory = dirname(path);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await readdir(runDirectory)).toEqual(["release-receipt.json"]);
    const contents = JSON.parse(await readFile(path, "utf8"));
    expect(contents.diagnostic).not.toContain("t_example.secret");
    expect(contents.diagnostic).not.toContain("hello");
  });

  it("rejects receipt objects with forbidden credential keys", () => {
    expect(() => assertSanitizedReceipt({ authorization: "Bearer external" })).toThrow(
      /forbidden|sanitize/iu,
    );
    expect(() => assertSanitizedReceipt({ nested: { cookie: "session" } })).toThrow(
      /forbidden|sanitize/iu,
    );
  });
});
