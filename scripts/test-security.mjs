import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { redactText } from "./release-gate.mjs";
import { packageManagerInvocation, runPackageScript } from "./release-gate-child.mjs";
import { extractJsonObjects, parseVitestOutput } from "./release-gate-parsers.mjs";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const securityRunsRoot = resolve(repositoryRoot, ".state/security-runs");
const outputLimitBytes = 32 * 1024 * 1024;
const commandTimeoutMs = 30 * 60 * 1000;
const fixedWsVersion = "8.23.0";
const behaviorEvidence = new Map([
  ["SEC-01", ["tests/workers/security/sr-regressions.test.ts"]],
  [
    "SEC-02",
    ["tests/workers/security/sr-regressions.test.ts", "tests/workers/d1/publication-time.test.ts"],
  ],
  ["SEC-03", ["tests/workers/security/sr-regressions.test.ts"]],
  [
    "SEC-04",
    [
      "tests/workers/security/maven-corp.test.ts",
      "tests/browser/security.spec.ts",
      "tests/browser/support.ts",
    ],
  ],
  [
    "SEC-05",
    [
      "tests/workers/api/session.test.ts",
      "tests/workers/admission/resource-budgets.test.ts",
      "tests/workers/maven/upload-budgets.test.ts",
      "tests/workers/gc/maintenance-budgets.test.ts",
      "tests/workers/gc/backlog-admission.test.ts",
      "tests/workers/maven/failures-conditions.test.ts",
    ],
  ],
  ["SEC-06", ["tests/workers/security/transport.test.ts"]],
  ["SEC-07", ["scripts/test-security.mjs", "pnpm-lock.yaml"]],
]);

function emptyCounts() {
  return {
    total: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    flaky: 0,
  };
}

function addCounts(target, addition) {
  target.total += addition.total ?? 0;
  target.passed += addition.passed ?? 0;
  target.failed += addition.failed ?? 0;
  target.skipped += addition.skipped ?? 0;
  target.flaky += addition.flaky ?? 0;
}

function cleanReason(value) {
  return redactText(String(value ?? ""))
    .replaceAll(/\s+/gu, " ")
    .trim()
    .slice(0, 1_000);
}

function repositoryPath(path) {
  return relative(repositoryRoot, path).split(sep).join("/");
}

function sha256(contents) {
  return createHash("sha256").update(contents).digest("hex");
}

async function writePrivateFile(path, contents) {
  await writeFile(path, contents, { encoding: "utf8", mode: 0o600, flag: "wx" });
  if (process.platform !== "win32") {
    await chmod(path, 0o600);
  }
}

function runPnpm(args, label) {
  const invocation = packageManagerInvocation(args);
  const startedAt = Date.now();
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(invocation.command, invocation.args, {
        cwd: repositoryRoot,
        env: process.env,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      resolvePromise({
        label,
        command: `pnpm ${args.join(" ")}`,
        exitCode: 1,
        signal: null,
        timedOut: false,
        overflowed: false,
        durationMs: Date.now() - startedAt,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    let stdout = "";
    let stderr = "";
    let outputBytes = 0;
    let timedOut = false;
    let overflowed = false;
    const terminate = (signal) => {
      try {
        process.kill(process.platform === "win32" ? child.pid : -child.pid, signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          // The process already exited.
        }
      }
    };
    const capture = (chunk, stream) => {
      outputBytes += chunk.byteLength;
      if (outputBytes > outputLimitBytes) {
        if (!overflowed) {
          overflowed = true;
          terminate("SIGTERM");
        }
        return;
      }
      if (stream === "stdout") stdout += chunk.toString("utf8");
      else stderr += chunk.toString("utf8");
    };
    child.stdout.on("data", (chunk) => capture(chunk, "stdout"));
    child.stderr.on("data", (chunk) => capture(chunk, "stderr"));
    child.on("error", (error) => {
      stderr += `${stderr.length === 0 ? "" : "\n"}${error.message}`;
    });
    const timeout = setTimeout(() => {
      timedOut = true;
      terminate("SIGTERM");
      setTimeout(() => terminate("SIGKILL"), 5_000).unref();
    }, commandTimeoutMs);
    timeout.unref();
    child.on("close", (exitCode, signal) => {
      clearTimeout(timeout);
      resolvePromise({
        label,
        command: `pnpm ${args.join(" ")}`,
        exitCode: exitCode ?? 1,
        signal: signal ?? null,
        timedOut,
        overflowed,
        durationMs: Date.now() - startedAt,
        stdout,
        stderr,
      });
    });
  });
}

function commandReasons(result) {
  const reasons = [];
  if (result.exitCode !== 0) reasons.push(`${result.command} exited with code ${result.exitCode}`);
  if (result.signal !== null)
    reasons.push(`${result.command} terminated with signal ${result.signal}`);
  if (result.timedOut) reasons.push(`${result.command} timed out`);
  if (result.overflowed) reasons.push(`${result.command} exceeded the output limit`);
  if (reasons.length === 0) return reasons;
  const detail = cleanReason(`${result.stdout}\n${result.stderr}`);
  if (detail.length > 0) reasons.push(detail);
  return reasons;
}

function parseAudit(result) {
  const reasons = commandReasons(result);
  let payload = null;
  try {
    payload = JSON.parse(result.stdout);
  } catch {
    reasons.push(`${result.command} did not return JSON`);
  }
  const vulnerabilities = payload?.metadata?.vulnerabilities;
  const levels = ["info", "low", "moderate", "high", "critical"];
  const counts = Object.fromEntries(
    levels.map((level) => [
      level,
      Number.isSafeInteger(vulnerabilities?.[level]) ? vulnerabilities[level] : null,
    ]),
  );
  const advisories = payload?.advisories;
  const advisoryDetails =
    advisories !== null && typeof advisories === "object" && !Array.isArray(advisories)
      ? Object.values(advisories).map((advisory) => ({
          module: typeof advisory?.module_name === "string" ? advisory.module_name : null,
          severity: typeof advisory?.severity === "string" ? advisory.severity : null,
          title: typeof advisory?.title === "string" ? cleanReason(advisory.title) : null,
          vulnerableVersions:
            typeof advisory?.vulnerable_versions === "string" ? advisory.vulnerable_versions : null,
          patchedVersions:
            typeof advisory?.patched_versions === "string" ? advisory.patched_versions : null,
          url: typeof advisory?.url === "string" ? advisory.url : null,
        }))
      : [];
  const vulnerabilityTotal = Object.values(counts).reduce(
    (total, value) => total + (value ?? 0),
    0,
  );
  const dependencies = Number.isSafeInteger(payload?.metadata?.dependencies)
    ? payload.metadata.dependencies
    : null;
  if (dependencies === null || dependencies <= 0) {
    reasons.push(`${result.command} did not report its dependency count`);
  }
  if (vulnerabilityTotal > 0 || advisoryDetails.length > 0) {
    reasons.push(
      `${result.command} reported ${vulnerabilityTotal} vulnerable dependencies and ${advisoryDetails.length} advisories`,
    );
    for (const advisory of advisoryDetails) {
      reasons.push(
        cleanReason(
          `${advisory.module ?? "unknown"}: ${advisory.title ?? "advisory"} (${advisory.severity ?? "unknown"}; vulnerable ${advisory.vulnerableVersions ?? "unknown"}; patched ${advisory.patchedVersions ?? "unknown"})`,
        ),
      );
    }
  }
  return {
    status: reasons.length === 0 ? "passed" : "failed",
    exitCode: result.exitCode,
    signal: result.signal,
    durationMs: result.durationMs,
    dependencies,
    vulnerabilities: counts,
    advisoryCount: advisoryDetails.length,
    advisories: advisoryDetails,
    reasons: [...new Set(reasons)],
    raw: result.stdout,
  };
}

function parseWsResolution(result) {
  const reasons = commandReasons(result);
  let payload = null;
  try {
    payload = JSON.parse(result.stdout);
  } catch {
    reasons.push(`${result.command} did not return JSON`);
  }
  const entries = Array.isArray(payload) ? payload : payload === null ? [] : [payload];
  const wsEntries = entries.filter((entry) => entry?.name === "ws");
  const resolvedVersions = [...new Set(wsEntries.map((entry) => entry.version))].sort();
  if (wsEntries.length === 0) {
    reasons.push("ws did not resolve in the development toolchain");
  }
  if (
    resolvedVersions.length === 0 ||
    resolvedVersions.some((version) => version !== fixedWsVersion)
  ) {
    reasons.push(
      `ws must resolve to ${fixedWsVersion}; found ${resolvedVersions.length === 0 ? "none" : resolvedVersions.join(", ")}`,
    );
  }
  return {
    status: reasons.length === 0 ? "passed" : "failed",
    exitCode: result.exitCode,
    signal: result.signal,
    durationMs: result.durationMs,
    expectedVersion: fixedWsVersion,
    resolvedVersions,
    paths: wsEntries.map((entry) => ({
      version: typeof entry.version === "string" ? entry.version : null,
      path: typeof entry.path === "string" ? entry.path : null,
    })),
    reasons: [...new Set(reasons)],
    raw: result.stdout,
  };
}

async function main() {
  const startedAt = new Date().toISOString();
  const started = Date.now();
  const runId = `${startedAt.replaceAll(/[:.]/gu, "-")}-${process.pid}-${randomBytes(4).toString("hex")}`;
  const runRoot = resolve(securityRunsRoot, runId);
  await mkdir(securityRunsRoot, { recursive: true, mode: 0o700 });
  await mkdir(runRoot, { mode: 0o700 });
  if (process.platform !== "win32") {
    await chmod(securityRunsRoot, 0o700);
    await chmod(runRoot, 0o700);
  }

  const workerChild = await runPackageScript("test:security:workers", {
    cwd: repositoryRoot,
    timeoutMs: commandTimeoutMs,
    maxOutputBytes: outputLimitBytes,
  });
  const workerParsed = parseVitestOutput(`${workerChild.stdout}\n${workerChild.stderr}`);
  const workerReasons = [...commandReasons(workerChild), ...workerParsed.reasons];
  const workers = {
    status: workerReasons.length === 0 ? "passed" : "failed",
    command: workerChild.command,
    exitCode: workerChild.exitCode,
    signal: workerChild.signal,
    durationMs: workerChild.durationMs,
    counts: workerParsed.counts,
    reasons: [...new Set(workerReasons.map(cleanReason))],
  };

  const browserChild = await runPackageScript("test:security:browser", {
    cwd: repositoryRoot,
    timeoutMs: commandTimeoutMs,
    maxOutputBytes: outputLimitBytes,
  });
  const browserCandidates = extractJsonObjects(
    `${browserChild.stdout}\n${browserChild.stderr}`,
  ).filter(
    (candidate) =>
      typeof candidate.status === "string" &&
      typeof candidate.receipt === "string" &&
      typeof candidate.tests === "object" &&
      candidate.tests !== null,
  );
  const browserReasons = commandReasons(browserChild);
  let browserReceipt = null;
  const browserReceiptPath = browserCandidates.at(-1)?.receipt ?? null;
  if (browserCandidates.length !== 1) {
    browserReasons.push(
      `expected exactly one browser security result, received ${browserCandidates.length}`,
    );
  }
  const browserResult = browserCandidates.at(-1) ?? null;
  if (browserResult?.status !== "passed") {
    browserReasons.push("browser security command status is not passed");
  }
  if (browserReceiptPath !== null) {
    try {
      const receiptContents = await readFile(resolve(repositoryRoot, browserReceiptPath));
      browserReceipt = JSON.parse(receiptContents.toString("utf8"));
      if (browserReceipt?.status !== "passed") {
        browserReasons.push("browser security receipt status is not passed");
      }
      if (
        browserReceipt?.browser?.project !== "chromium" ||
        browserReceipt?.browser?.suite !== "security"
      ) {
        browserReasons.push("browser security receipt is not from the Chromium security suite");
      }
    } catch {
      browserReasons.push("browser security receipt is missing or malformed");
    }
  }
  const browserCounts = {
    total: Number.isSafeInteger(browserReceipt?.tests?.total) ? browserReceipt.tests.total : 0,
    passed: Number.isSafeInteger(browserReceipt?.tests?.passed) ? browserReceipt.tests.passed : 0,
    failed: Number.isSafeInteger(browserReceipt?.tests?.failed) ? browserReceipt.tests.failed : 0,
    skipped: Number.isSafeInteger(browserReceipt?.tests?.skipped)
      ? browserReceipt.tests.skipped
      : 0,
    flaky: Number.isSafeInteger(browserReceipt?.tests?.flaky) ? browserReceipt.tests.flaky : 0,
  };
  if (browserCounts.total === 0 || browserCounts.passed !== browserCounts.total) {
    browserReasons.push("browser security receipt did not contain only passing tests");
  }
  const browsers = {
    status: browserReasons.length === 0 ? "passed" : "failed",
    command: browserChild.command,
    exitCode: browserChild.exitCode,
    signal: browserChild.signal,
    durationMs: browserChild.durationMs,
    counts: browserCounts,
    receipt: browserReceiptPath,
    reasons: [...new Set(browserReasons.map(cleanReason))],
  };

  const auditAllRaw = await runPnpm(["audit", "--json"], "audit-all");
  const auditProdRaw = await runPnpm(["audit", "--prod", "--json"], "audit-prod");
  const wsRaw = await runPnpm(["why", "ws", "--json"], "ws-resolution");
  const auditAll = parseAudit(auditAllRaw);
  const auditProd = parseAudit(auditProdRaw);
  const wsResolution = parseWsResolution(wsRaw);
  const dependencyChecks = [
    {
      id: "audit-all",
      status: auditAll.status,
      counts: { total: 1, passed: auditAll.status === "passed" ? 1 : 0 },
    },
    {
      id: "audit-prod",
      status: auditProd.status,
      counts: { total: 1, passed: auditProd.status === "passed" ? 1 : 0 },
    },
    {
      id: "ws-resolution",
      status: wsResolution.status,
      counts: { total: 1, passed: wsResolution.status === "passed" ? 1 : 0 },
    },
  ];

  const auditAllPath = resolve(runRoot, "audit-all.json");
  const auditProdPath = resolve(runRoot, "audit-prod.json");
  const wsPath = resolve(runRoot, "ws-paths.json");
  await writePrivateFile(auditAllPath, auditAll.raw);
  await writePrivateFile(auditProdPath, auditProd.raw);
  await writePrivateFile(wsPath, wsResolution.raw);

  const workersPassed = workers.status === "passed";
  const browserPassed = browsers.status === "passed";
  const dependenciesPassed = dependencyChecks.every((check) => check.status === "passed");
  const behaviors = [...behaviorEvidence.entries()].map(([id, evidence]) => ({
    id,
    status: (
      id === "SEC-04"
        ? workersPassed && browserPassed
        : id === "SEC-07"
          ? dependenciesPassed
          : workersPassed
    )
      ? "passed"
      : "failed",
    evidence,
  }));
  const counts = emptyCounts();
  addCounts(counts, workers.counts);
  addCounts(counts, browsers.counts);
  for (const check of dependencyChecks) addCounts(counts, check.counts);
  const reasons = [
    ...workers.reasons,
    ...browsers.reasons,
    ...auditAll.reasons,
    ...auditProd.reasons,
    ...wsResolution.reasons,
  ].map(cleanReason);
  const status =
    workersPassed &&
    browserPassed &&
    dependenciesPassed &&
    behaviors.every((behavior) => behavior.status === "passed") &&
    counts.total > 0 &&
    counts.failed === 0 &&
    counts.skipped === 0 &&
    counts.flaky === 0
      ? "passed"
      : "failed";
  const receiptPath = resolve(runRoot, "security-receipt.json");
  const receipt = {
    schemaVersion: 1,
    format: "maven-serverless-security",
    runId,
    status,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    behaviors,
    workers,
    browser: browsers,
    dependencies: {
      status: dependenciesPassed ? "passed" : "failed",
      auditAll: {
        ...auditAll,
        raw: undefined,
        path: repositoryPath(auditAllPath),
      },
      auditProd: {
        ...auditProd,
        raw: undefined,
        path: repositoryPath(auditProdPath),
      },
      wsResolution: {
        ...wsResolution,
        raw: undefined,
        path: repositoryPath(wsPath),
      },
      checks: dependencyChecks,
    },
    counts,
    reasons: [...new Set(reasons)],
  };
  for (const [key, path] of [
    ["auditAll", auditAllPath],
    ["auditProd", auditProdPath],
    ["wsResolution", wsPath],
  ]) {
    const contents = await readFile(path);
    receipt.dependencies[key].sha256 = sha256(contents);
  }
  await writePrivateFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);

  const marker = {
    schemaVersion: 1,
    kind: "security-gate",
    status,
    receipt: repositoryPath(receiptPath),
    counts,
    behaviors: behaviors.map(({ id, status: behaviorStatus }) => ({
      id,
      status: behaviorStatus,
    })),
    reasons: receipt.reasons,
  };
  process.stdout.write(`SECURITY_GATE_RESULT:${JSON.stringify(marker)}\n`);
  if (status !== "passed") process.exitCode = 1;
}

main().catch((error) => {
  const reason = cleanReason(error instanceof Error ? error.message : String(error));
  process.stderr.write(`[test:security] failed: ${reason}\n`);
  process.stdout.write(
    `SECURITY_GATE_RESULT:${JSON.stringify({
      schemaVersion: 1,
      kind: "security-gate",
      status: "failed",
      receipt: null,
      counts: emptyCounts(),
      behaviors: [],
      reasons: [reason],
    })}\n`,
  );
  process.exitCode = 1;
});
