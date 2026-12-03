import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { chmod, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { Agent, request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { finished } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
  buildChildEnvironment,
  CLOUD_CREDENTIAL_VARIABLES,
  loadLocalConfig,
} from "./local-config.mjs";

export const READ_WARMUP_REQUESTS = 50;
export const READ_CONCURRENCY = 20;
export const READ_REQUEST_COUNT = 2_000;
export const READ_TTFB_P95_LIMIT_MS = 200;
export const UPLOAD_SIZES_BYTES = [8 * 1024 * 1024, 32 * 1024 * 1024, 64 * 1024 * 1024];
export const UPLOAD_CONCURRENCY_LEVELS = [1, 4];
export const CPU_PROFILE_MIN_COVERAGE_RATIO = 0.8;
export const CPU_PROFILE_MIN_SAMPLE_COUNT = 2;
export const REQUIRED_STREAMING_SOURCE_PATHS = [
  "scripts/test-load.mjs",
  "scripts/test-load.d.mts",
  "tests/unit/test-load.test.ts",
  "src/http/maven.ts",
  "src/application/upload.ts",
];

const MiB = 1024 * 1024;
export const STREAMING_OVERHEAD_BYTES = 16 * MiB;
const MULTIPART_PART_BYTES = 5 * MiB;
const WRITE_CHUNK_BYTES = 64 * 1024;
const INSPECTOR_SAMPLE_INTERVAL_MS = 100;
const PROCESS_SAMPLE_INTERVAL_MS = 250;
const WORKER_READY_TIMEOUT_MS = 90_000;
const INSPECTOR_READY_TIMEOUT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 10 * 60_000;
const REDACTION_MARKER = "[redacted]";
const repositoryRoot = resolve(import.meta.dirname, "..");
const defaultLoadRunsRoot = resolve(repositoryRoot, ".state/load-runs");
const wranglerEntrypoint = resolve(repositoryRoot, "node_modules/wrangler/bin/wrangler.js");
const execFileAsync = promisify(execFile);

function assertCondition(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function relativePath(target) {
  return relative(repositoryRoot, target).split(sep).join("/") || ".";
}

function sleep(delayMs) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, delayMs));
}

function sortedSecrets(secrets) {
  return [
    ...new Set(secrets.filter((secret) => typeof secret === "string" && secret.length >= 4)),
  ].sort((left, right) => right.length - left.length);
}

export function redactKnownSecrets(value, secrets) {
  const orderedSecrets = sortedSecrets(secrets);
  if (typeof value === "string") {
    let output = value;
    for (const secret of orderedSecrets) {
      output = output.replaceAll(secret, REDACTION_MARKER);
    }
    return output;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => redactKnownSecrets(entry, orderedSecrets));
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, redactKnownSecrets(entry, orderedSecrets)]),
    );
  }
  return value;
}

export function nearestRankPercentile(samples, percentile) {
  assertCondition(
    Array.isArray(samples) && samples.length > 0,
    "samples must be a non-empty array",
  );
  assertCondition(
    typeof percentile === "number" &&
      Number.isFinite(percentile) &&
      percentile > 0 &&
      percentile <= 100,
    "percentile must be greater than 0 and at most 100",
  );
  const sorted = samples
    .map((sample) => {
      assertCondition(
        typeof sample === "number" && Number.isFinite(sample) && sample >= 0,
        "samples must contain finite non-negative numbers",
      );
      return sample;
    })
    .sort((left, right) => left - right);
  const rank = Math.max(1, Math.ceil((percentile / 100) * sorted.length));
  return sorted[rank - 1];
}

function percentileSummary(samples) {
  if (samples.length === 0) {
    return null;
  }
  return {
    p50: nearestRankPercentile(samples, 50),
    p95: nearestRankPercentile(samples, 95),
    p99: nearestRankPercentile(samples, 99),
    max: nearestRankPercentile(samples, 100),
  };
}

export function evaluateReadLoad(input) {
  const reasons = [];
  if (input.warmupRequests !== READ_WARMUP_REQUESTS) {
    reasons.push(
      `warm-up request count was ${String(input.warmupRequests)} instead of ${READ_WARMUP_REQUESTS}`,
    );
  }
  if (input.concurrency !== READ_CONCURRENCY) {
    reasons.push(`concurrency was ${String(input.concurrency)} instead of ${READ_CONCURRENCY}`);
  }
  if (input.requestedRequests !== READ_REQUEST_COUNT) {
    reasons.push(
      `requested request count was ${String(input.requestedRequests)} instead of ${READ_REQUEST_COUNT}`,
    );
  }
  if (input.completedRequests !== input.requestedRequests) {
    reasons.push(
      `completed request count was ${String(input.completedRequests)} instead of ${String(input.requestedRequests)}`,
    );
  }
  if (input.errors !== 0) {
    reasons.push(`request errors were ${String(input.errors)} instead of 0`);
  }
  if (!(input.p95TtfbMs <= input.limitMs)) {
    reasons.push(`TTFB p95 was ${input.p95TtfbMs} ms, above ${input.limitMs} ms`);
  }
  return { passed: reasons.length === 0, reasons };
}

export function evaluateStreamingMemory(profiles) {
  const reasons = [];
  const profileMap = new Map();
  for (const profile of profiles) {
    const key = `${profile.lengthMode}:${profile.concurrency}:${profile.artifactBytes}`;
    if (profileMap.has(key)) {
      reasons.push(
        `duplicate memory profile for ${profile.lengthMode} concurrency ${profile.concurrency} at ${profile.artifactBytes} bytes`,
      );
    }
    profileMap.set(key, profile);
  }

  for (const lengthMode of ["known", "unknown"]) {
    for (const concurrency of UPLOAD_CONCURRENCY_LEVELS) {
      for (const artifactBytes of UPLOAD_SIZES_BYTES) {
        const profile = profileMap.get(`${lengthMode}:${concurrency}:${artifactBytes}`);
        const label = `${lengthMode} concurrency ${concurrency} at ${artifactBytes} bytes`;
        if (profile === undefined) {
          reasons.push(`missing memory profile for ${label}`);
          continue;
        }
        if (
          !Number.isSafeInteger(profile.baselineBackingBytes) ||
          profile.baselineBackingBytes < 0 ||
          !Number.isSafeInteger(profile.peakBackingBytes) ||
          profile.peakBackingBytes < 0
        ) {
          reasons.push(`invalid heap backing-store samples for ${label}`);
          continue;
        }

        const backingIncrease = Math.max(
          0,
          profile.peakBackingBytes - profile.baselineBackingBytes,
        );
        const multipartAdmissionBound =
          concurrency * MULTIPART_PART_BYTES + STREAMING_OVERHEAD_BYTES;
        const boundedStreamThreshold =
          artifactBytes <= MULTIPART_PART_BYTES * 2
            ? multipartAdmissionBound
            : Math.min(artifactBytes * concurrency - 1, multipartAdmissionBound);
        if (backingIncrease >= boundedStreamThreshold) {
          reasons.push(
            `${label} showed a ${backingIncrease}-byte backing-store increase, reaching the ${boundedStreamThreshold}-byte bounded-stream threshold`,
          );
        }
      }
    }
  }
  return { passed: reasons.length === 0, reasons };
}

export function evaluateUploadMatrix(scenarios) {
  const reasons = [];
  const scenarioMap = new Map();
  for (const scenario of scenarios) {
    const key = `${scenario.lengthMode}:${scenario.concurrency}:${scenario.sizeBytes}`;
    if (scenarioMap.has(key)) {
      reasons.push(
        `duplicate upload matrix scenario: ${scenario.lengthMode} concurrency ${scenario.concurrency} at ${scenario.sizeBytes} bytes`,
      );
    }
    scenarioMap.set(key, scenario);
  }
  for (const lengthMode of ["known", "unknown"]) {
    for (const concurrency of UPLOAD_CONCURRENCY_LEVELS) {
      for (const artifactBytes of UPLOAD_SIZES_BYTES) {
        const label = `${lengthMode} concurrency ${concurrency} at ${artifactBytes} bytes`;
        const scenario = scenarioMap.get(`${lengthMode}:${concurrency}:${artifactBytes}`);
        if (scenario === undefined) {
          reasons.push(`missing upload matrix scenario: ${label}`);
        } else if (scenario.status !== "passed") {
          reasons.push(`upload matrix scenario failed: ${label}`);
        } else {
          if (scenario.requestCount !== scenario.concurrency) {
            reasons.push(`upload matrix scenario has the wrong request count: ${label}`);
          }
          if (
            !Array.isArray(scenario.artifacts) ||
            scenario.artifacts.length !== scenario.concurrency ||
            !scenario.artifacts.every(
              (artifact) =>
                artifact?.sizeBytes === scenario.sizeBytes && artifact?.getVerified === true,
            )
          ) {
            reasons.push(`upload matrix scenario did not verify every request: ${label}`);
          }
          if (lengthMode === "unknown" && concurrency === 4) {
            if (scenario.fifthUnknownStatus !== 429) {
              reasons.push(
                `upload matrix scenario did not reject the fifth unknown request: ${label}`,
              );
            }
            if (
              scenario.slotReleaseProbeStatus !== 201 ||
              scenario.slotReleaseProbeVerification?.getVerified !== true ||
              scenario.abortedUnknownUpload?.outcome !== "client_aborted" ||
              scenario.rejectedUploadVerification?.published !== false
            ) {
              reasons.push(
                `upload matrix scenario did not verify cancellation and slot release: ${label}`,
              );
            }
          }
        }
      }
    }
  }
  return { passed: reasons.length === 0, reasons };
}

export function maximumWorkerHeapUsage(...usages) {
  assertCondition(usages.length > 0, "at least one worker heap usage sample is required");
  const metricNames = [
    "usedSize",
    "totalSize",
    "embedderHeapUsedSize",
    "backingStorageSize",
    "mallocedMemory",
    "peakMallocedMemory",
    "externalMemory",
  ];
  const peak = {};
  for (const metricName of metricNames) {
    const values = [];
    for (const usage of usages) {
      assertCondition(
        usage !== null && typeof usage === "object" && !Array.isArray(usage),
        "worker heap usage samples must be objects",
      );
      if (!Object.hasOwn(usage, metricName)) {
        continue;
      }
      const value = Number(usage[metricName]);
      assertCondition(
        Number.isFinite(value) && value >= 0,
        `worker heap metric ${metricName} must be a finite non-negative number`,
      );
      values.push(value);
    }
    if (values.length > 0) {
      peak[metricName] = Math.max(...values);
    }
  }
  for (const requiredMetric of [
    "usedSize",
    "totalSize",
    "embedderHeapUsedSize",
    "backingStorageSize",
  ]) {
    assertCondition(
      Object.hasOwn(peak, requiredMetric),
      `worker heap usage is missing ${requiredMetric}`,
    );
  }
  return peak;
}

async function ensurePrivateDirectory(directoryPath) {
  await mkdir(directoryPath, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    await chmod(directoryPath, 0o700);
  }
}

async function writePrivateFile(filePath, contents) {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  await writeFile(filePath, contents, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  if (process.platform !== "win32") {
    await chmod(filePath, 0o600);
  }
}

async function privateMode(path) {
  if (process.platform === "win32") {
    return null;
  }
  return `0${((await stat(path)).mode & 0o777).toString(8)}`;
}

async function pathExists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

export async function runCleanupOperations(operations) {
  const results = [];
  for (const operation of operations) {
    try {
      await operation.run();
      results.push({ name: operation.name, success: true, errorCode: null });
    } catch (error) {
      results.push({
        name: operation.name,
        success: false,
        errorCode: error?.code ?? "CLEANUP_FAILED",
      });
    }
  }
  return results;
}

async function createRunDirectory(root = defaultLoadRunsRoot) {
  await ensurePrivateDirectory(root);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const runId = `${Date.now().toString(36)}-${randomBytes(8).toString("hex")}`;
    const runRoot = resolve(root, runId);
    try {
      await mkdir(runRoot, { mode: 0o700 });
      if (process.platform !== "win32") {
        await chmod(runRoot, 0o700);
      }
      return { runId, runRoot };
    } catch (error) {
      if (error?.code !== "EEXIST" || attempt === 4) {
        throw error;
      }
    }
  }
  throw new Error("Could not allocate an isolated load-test run directory");
}

function childEnvironment(source = process.env) {
  const environment = buildChildEnvironment(source);
  for (const name of Object.keys(environment)) {
    if (
      name === "BOOTSTRAP_SECRET" ||
      name === "CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV" ||
      name.startsWith("CLOUDFLARE_") ||
      name.startsWith("CF_")
    ) {
      delete environment[name];
    }
  }
  const leakedCredentials = CLOUD_CREDENTIAL_VARIABLES.filter((name) =>
    Object.hasOwn(environment, name),
  );
  assertCondition(
    leakedCredentials.length === 0,
    "Cloud credentials leaked into the child environment",
  );
  return environment;
}

async function findAvailablePort() {
  const server = createServer();
  await new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolvePromise);
  });
  const address = server.address();
  await new Promise((resolvePromise, reject) => {
    server.close((error) => (error ? reject(error) : resolvePromise()));
  });
  if (address === null || typeof address === "string") {
    throw new Error("Could not allocate a loopback port");
  }
  return address.port;
}

async function captureRedactedStream(readable, logPath, secrets) {
  const output = createWriteStream(logPath, { flags: "wx", mode: 0o600 });
  const maximumSecretLength = Math.max(0, ...sortedSecrets(secrets).map((secret) => secret.length));
  let pending = "";
  let tail = "";
  let captureError = null;

  try {
    for await (const chunk of readable) {
      pending += Buffer.from(chunk).toString("utf8");
      const safeLength = Math.max(0, pending.length - maximumSecretLength + 1);
      if (safeLength === 0) {
        continue;
      }
      const emitted = redactKnownSecrets(pending.slice(0, safeLength), secrets);
      pending = pending.slice(safeLength);
      tail = `${tail}${emitted}`.slice(-512 * 1024);
      if (!output.write(emitted)) {
        await once(output, "drain");
      }
    }
  } catch (error) {
    captureError = error;
  }

  const finalText = redactKnownSecrets(pending, secrets);
  tail = `${tail}${finalText}`.slice(-512 * 1024);
  output.end(finalText);
  try {
    await finished(output);
    if (process.platform !== "win32") {
      await chmod(logPath, 0o600);
    }
  } catch (error) {
    captureError ??= error;
  }
  return {
    tail,
    errorCode: captureError?.code ?? (captureError === null ? null : "LOG_CAPTURE_FAILED"),
  };
}

async function runCapturedCommand(commands, options, secrets) {
  const record = {
    name: options.name,
    exitCode: null,
    signal: null,
    success: false,
    durationMs: null,
    launchError: null,
    logCaptureError: null,
  };
  commands.push(record);
  const startedAt = Date.now();
  let child;
  try {
    child = spawn(options.command, options.args, {
      cwd: repositoryRoot,
      env: options.environment,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (error) {
    record.launchError = error?.code ?? "SPAWN_FAILED";
    record.durationMs = Date.now() - startedAt;
    return { record, stdout: "", stderr: "" };
  }

  child.once("error", (error) => {
    record.launchError = error?.code ?? "SPAWN_FAILED";
  });
  const [stdout, stderr, closed] = await Promise.all([
    captureRedactedStream(
      child.stdout,
      resolve(options.logsDirectory, `${options.logName}.stdout.log`),
      secrets,
    ),
    captureRedactedStream(
      child.stderr,
      resolve(options.logsDirectory, `${options.logName}.stderr.log`),
      secrets,
    ),
    new Promise((resolvePromise) => {
      child.once("close", (exitCode, signal) => resolvePromise({ exitCode, signal }));
    }),
  ]);
  record.exitCode = closed.exitCode;
  record.signal = closed.signal;
  record.durationMs = Date.now() - startedAt;
  record.logCaptureError = stdout.errorCode ?? stderr.errorCode;
  record.success =
    closed.exitCode === 0 &&
    closed.signal === null &&
    record.launchError === null &&
    record.logCaptureError === null;
  return { record, stdout: stdout.tail, stderr: stderr.tail };
}

function requireCommandSuccess(result) {
  if (!result.record.success) {
    const status = result.record.signal ?? result.record.exitCode ?? result.record.launchError;
    throw new Error(`${result.record.name} failed (${String(status ?? "unknown exit")})`);
  }
}

function firstOutputLine(result) {
  return (
    `${result.stdout}\n${result.stderr}`
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? null
  );
}

function createRunConfig(baseConfig, origin, resourceSuffix) {
  const config = structuredClone(baseConfig);
  delete config.$schema;
  config.name = `maven-load-${resourceSuffix}`;
  config.main = resolve(repositoryRoot, config.main);
  config.assets = {
    ...config.assets,
    directory: resolve(repositoryRoot, config.assets.directory),
  };
  config.vars = {
    ...config.vars,
    ENVIRONMENT: "local",
    APP_ORIGIN: origin,
    MAX_ARTIFACT_BYTES: String(64 * MiB),
    UPLOAD_BYTES_PER_REPOSITORY_WINDOW: String(2 * 1024 * MiB),
    UPLOAD_BYTES_PER_TOKEN_WINDOW: String(2 * 1024 * MiB),
  };

  let databaseFound = false;
  config.d1_databases = (config.d1_databases ?? []).map((binding) => {
    if (binding?.binding !== "DB") {
      return binding;
    }
    databaseFound = true;
    return {
      ...binding,
      database_name: `maven-load-${resourceSuffix}`,
      database_id: randomUUID(),
      migrations_dir: resolve(repositoryRoot, binding.migrations_dir ?? "migrations"),
    };
  });
  assertCondition(databaseFound, "Local Wrangler config has no DB binding");

  let bucketFound = false;
  config.r2_buckets = (config.r2_buckets ?? []).map((binding) => {
    if (binding?.binding !== "R2_ARTIFACTS") {
      return binding;
    }
    bucketFound = true;
    return { ...binding, bucket_name: `maven-load-${resourceSuffix}` };
  });
  assertCondition(bucketFound, "Local Wrangler config has no R2_ARTIFACTS binding");
  return config;
}

function startWorker(commands, options, secrets) {
  const record = {
    name: "wrangler dev --local",
    exitCode: null,
    signal: null,
    success: false,
    durationMs: null,
    launchError: null,
    logCaptureError: null,
    healthCheck: "pending",
    stopSignal: null,
    forceStopSignal: null,
    portReleased: null,
  };
  commands.push(record);
  const startedAt = Date.now();
  const child = spawn(
    process.execPath,
    [
      wranglerEntrypoint,
      "dev",
      "--config",
      options.configPath,
      "--local",
      "--ip",
      "127.0.0.1",
      "--port",
      String(options.port),
      "--inspector-port",
      String(options.inspectorPort),
      "--persist-to",
      options.persistencePath,
      "--env-file",
      options.devVarsPath,
      "--log-level",
      "info",
      "--show-interactive-dev-session=false",
    ],
    {
      cwd: repositoryRoot,
      env: childEnvironment(),
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  child.once("error", (error) => {
    record.launchError = error?.code ?? "SPAWN_FAILED";
  });
  const stdout = captureRedactedStream(
    child.stdout,
    resolve(options.logsDirectory, "wrangler-dev.stdout.log"),
    secrets,
  );
  const stderr = captureRedactedStream(
    child.stderr,
    resolve(options.logsDirectory, "wrangler-dev.stderr.log"),
    secrets,
  );
  let resolveClose;
  const closePromise = new Promise((resolvePromise) => {
    resolveClose = resolvePromise;
  });
  child.once("close", (exitCode, signal) => {
    record.exitCode = exitCode;
    record.signal = signal;
    record.durationMs = Date.now() - startedAt;
    resolveClose({ exitCode, signal });
  });
  return {
    child,
    record,
    closePromise,
    logs: Promise.all([stdout, stderr]).then(([stdoutResult, stderrResult]) => {
      record.logCaptureError = stdoutResult.errorCode ?? stderrResult.errorCode;
      return { stdout: stdoutResult, stderr: stderrResult };
    }),
  };
}

async function waitForHealthy(worker, origin) {
  const deadline = Date.now() + WORKER_READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (worker.child.exitCode !== null || worker.child.signalCode !== null) {
      break;
    }
    try {
      const response = await fetch(`${origin}/healthz`, {
        redirect: "error",
        signal: AbortSignal.timeout(1_000),
      });
      if (response.status === 200) {
        const payload = await response.json().catch(() => null);
        if (payload?.status === "ok") {
          worker.record.healthCheck = "passed";
          return;
        }
      }
    } catch {
      // The local runtime may refuse loopback requests while workerd starts.
    }
    await sleep(200);
  }
  worker.record.healthCheck = "timed_out";
  throw new Error("The isolated Wrangler Worker did not become healthy");
}

function signalWorker(worker, signal) {
  if (worker.child.exitCode !== null || worker.child.signalCode !== null) {
    return false;
  }
  try {
    if (signal !== "SIGINT" && process.platform !== "win32" && worker.child.pid !== undefined) {
      process.kill(-worker.child.pid, signal);
    } else {
      worker.child.kill(signal);
    }
    return true;
  } catch {
    return false;
  }
}

async function waitForClose(worker, timeoutMs) {
  let timer;
  const timedOut = new Promise((resolvePromise) => {
    timer = setTimeout(() => resolvePromise(false), timeoutMs);
  });
  const result = await Promise.race([worker.closePromise.then(() => true), timedOut]);
  clearTimeout(timer);
  return result;
}

async function portReleased(origin) {
  try {
    await fetch(`${origin}/healthz`, {
      redirect: "error",
      signal: AbortSignal.timeout(500),
    });
    return false;
  } catch {
    return true;
  }
}

async function stopWorker(worker, origin) {
  if (worker === null) {
    return;
  }
  if (worker.child.exitCode === null && worker.child.signalCode === null) {
    if (signalWorker(worker, "SIGINT")) {
      worker.record.stopSignal = "SIGINT";
    }
    if (!(await waitForClose(worker, 10_000))) {
      worker.record.forceStopSignal = "SIGTERM";
      if (!signalWorker(worker, "SIGTERM")) {
        worker.record.forceStopSignal = null;
      }
      if (!(await waitForClose(worker, 5_000))) {
        worker.record.forceStopSignal = "SIGKILL";
        signalWorker(worker, "SIGKILL");
        await waitForClose(worker, 5_000);
      }
    }
  }
  let released = false;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    released = await portReleased(origin);
    if (released) {
      break;
    }
    await sleep(100);
  }
  worker.record.portReleased = released;
  await worker.logs;
  worker.record.success =
    worker.record.healthCheck === "passed" &&
    released &&
    worker.record.logCaptureError === null &&
    worker.record.forceStopSignal === null &&
    (worker.record.exitCode === 0 ||
      worker.record.exitCode === 130 ||
      worker.record.signal === worker.record.stopSignal);
}

function basicAuthorization(token) {
  return `Basic ${Buffer.from(`${token.tokenId}:${token.secret}`, "utf8").toString("base64")}`;
}

async function bootstrapWorker(origin, secret) {
  const response = await fetch(`${origin}/api/v1/bootstrap`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ secret }),
  });
  const text = await response.text();
  assertCondition(response.status === 201, `bootstrap returned HTTP ${response.status}`);
  const payload = JSON.parse(text);
  assertCondition(payload?.installed === true, "bootstrap did not install the Worker");
  assertCondition(
    typeof payload?.token?.tokenId === "string" &&
      typeof payload.token.secret === "string" &&
      payload.token.role === "admin",
    "bootstrap did not return an administrator token",
  );
  return { tokenId: payload.token.tokenId, secret: payload.token.secret };
}

async function createPublicRepository(origin, admin, slug) {
  const response = await fetch(`${origin}/api/v1/repositories`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      Authorization: basicAuthorization(admin),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      slug,
      displayName: "Load Test",
      visibility: "public",
      versionPolicy: "mixed",
      allowRedeploy: false,
    }),
  });
  const text = await response.text();
  assertCondition(response.status === 201, `repository creation returned HTTP ${response.status}`);
  const repository = JSON.parse(text);
  assertCondition(
    repository?.slug === slug && typeof repository.id === "string",
    "invalid repository",
  );
  return repository;
}

function sha256Buffer(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

async function uploadSmallFixture(origin, admin, repositorySlug, path, body) {
  const response = await fetch(`${origin}/maven/${repositorySlug}/${path}`, {
    method: "PUT",
    headers: {
      Authorization: basicAuthorization(admin),
      "Content-Type": "application/java-archive",
      "Content-Length": String(body.byteLength),
    },
    body,
  });
  await response.arrayBuffer();
  assertCondition(response.status === 201, `small fixture PUT returned HTTP ${response.status}`);
}

async function oneSmallRead(origin, repositorySlug, path, expectedSha256, expectedSize) {
  const startedAt = performance.now();
  try {
    const response = await fetch(`${origin}/maven/${repositorySlug}/${path}`, {
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    const ttfbMs = performance.now() - startedAt;
    const bytes = Buffer.from(await response.arrayBuffer());
    const completeMs = performance.now() - startedAt;
    if (response.status !== 200) {
      return { error: `HTTP ${response.status}`, ttfbMs, completeMs };
    }
    if (response.headers.get("Cache-Control") !== "no-store") {
      return { error: "missing no-store", ttfbMs, completeMs };
    }
    if (response.headers.get("Content-Length") !== String(expectedSize)) {
      return { error: "content-length mismatch", ttfbMs, completeMs };
    }
    if (sha256Buffer(bytes) !== expectedSha256) {
      return { error: "SHA-256 mismatch", ttfbMs, completeMs };
    }
    return { error: null, ttfbMs, completeMs, bytes: bytes.byteLength, path };
  } catch (error) {
    return {
      error: redactKnownSecrets(error instanceof Error ? error.message : "request failed", []),
      ttfbMs: null,
      completeMs: null,
    };
  }
}

async function measureSmallReads(origin, repositorySlug, path, expectedSha256, expectedSize) {
  for (let index = 0; index < READ_WARMUP_REQUESTS; index += 1) {
    const result = await oneSmallRead(origin, repositorySlug, path, expectedSha256, expectedSize);
    assertCondition(result.error === null, `warm-up read ${index + 1} failed: ${result.error}`);
  }

  const startedAt = performance.now();
  const ttfbSamples = [];
  const completeSamples = [];
  const errors = [];
  await Promise.all(
    Array.from({ length: READ_CONCURRENCY }, async () => {
      for (let index = 0; index < READ_REQUEST_COUNT / READ_CONCURRENCY; index += 1) {
        const result = await oneSmallRead(
          origin,
          repositorySlug,
          path,
          expectedSha256,
          expectedSize,
        );
        if (result.ttfbMs !== null) {
          ttfbSamples.push(result.ttfbMs);
        }
        if (result.completeMs !== null) {
          completeSamples.push(result.completeMs);
        }
        if (result.error !== null) {
          errors.push(result.error);
        }
      }
    }),
  );
  const wallDurationMs = performance.now() - startedAt;
  const ttfbMs = percentileSummary(ttfbSamples);
  const completeMs = percentileSummary(completeSamples);
  const completedRequests = ttfbSamples.length;
  const measurements = {
    warmupRequests: READ_WARMUP_REQUESTS,
    concurrency: READ_CONCURRENCY,
    requestedRequests: READ_REQUEST_COUNT,
    completedRequests,
    errors: errors.length,
    ttfbMs,
    completeMs,
    throughputRequestsPerSecond:
      wallDurationMs === 0
        ? null
        : Number((completedRequests / (wallDurationMs / 1_000)).toFixed(3)),
  };
  const gate = evaluateReadLoad({
    warmupRequests: READ_WARMUP_REQUESTS,
    concurrency: READ_CONCURRENCY,
    requestedRequests: READ_REQUEST_COUNT,
    completedRequests,
    errors: errors.length,
    p95TtfbMs: ttfbMs?.p95 ?? Number.POSITIVE_INFINITY,
    limitMs: READ_TTFB_P95_LIMIT_MS,
  });
  return {
    measurements,
    gate,
    errorExamples: [...new Set(errors)].slice(0, 10),
  };
}

function deterministicPattern(seed) {
  const pattern = Buffer.allocUnsafe(64);
  for (let index = 0; index < pattern.length; index += 1) {
    pattern[index] = (seed + index * 31) & 0xff;
  }
  return pattern;
}

function deterministicChunk(pattern, offset, length) {
  const chunk = Buffer.allocUnsafe(length);
  const alignedOffset = offset % pattern.length;
  let written = 0;
  while (written < length) {
    const patternOffset = (alignedOffset + written) % pattern.length;
    const copied = pattern.copy(
      chunk,
      written,
      patternOffset,
      Math.min(pattern.length, patternOffset + length - written),
    );
    written += copied;
  }
  return chunk;
}

async function waitForDrain(request) {
  if (request.destroyed) {
    throw new Error("request closed while applying backpressure");
  }
  await new Promise((resolvePromise, reject) => {
    const onDrain = () => {
      request.off("error", onError);
      resolvePromise();
    };
    const onError = (error) => {
      request.off("drain", onDrain);
      reject(error);
    };
    request.once("drain", onDrain);
    request.once("error", onError);
  });
}

function startUpload(options) {
  const {
    origin,
    repositorySlug,
    path,
    sizeBytes,
    knownLength,
    authorization,
    seed,
    holdAfterBytes = null,
    agent,
  } = options;
  const pattern = deterministicPattern(seed);
  const hash = createHash("sha256");
  const headers = {
    Authorization: authorization,
    "Content-Type": "application/java-archive",
  };
  if (knownLength) {
    headers["Content-Length"] = String(sizeBytes);
  } else {
    headers["Transfer-Encoding"] = "chunked";
  }

  let responseResolve;
  let responseReject;
  const responsePromise = new Promise((resolvePromise, reject) => {
    responseResolve = resolvePromise;
    responseReject = reject;
  });
  let responseSettled = false;
  let requestAborted = false;
  let pausedResolve;
  const pausedPromise = new Promise((resolvePromise) => {
    pausedResolve = resolvePromise;
  });
  let releaseResolve;
  const releasePromise = new Promise((resolvePromise) => {
    releaseResolve = resolvePromise;
  });
  const startedAt = performance.now();
  const request = httpRequest(
    new URL(`/maven/${repositorySlug}/${path}`, origin),
    {
      method: "PUT",
      headers,
      agent,
    },
    (response) => {
      responseSettled = true;
      const chunks = [];
      let responseBytes = 0;
      response.on("data", (chunk) => {
        responseBytes += chunk.byteLength;
        if (responseBytes <= 8 * 1024) {
          chunks.push(chunk);
        }
      });
      response.once("end", () => {
        responseResolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks).toString("utf8"),
          responseBytes,
        });
      });
      response.once("error", (error) => {
        if (!responseSettled) {
          responseReject(error);
        }
      });
    },
  );
  request.setTimeout(REQUEST_TIMEOUT_MS, () => {
    request.destroy(new Error("upload request timed out"));
  });
  request.once("error", (error) => {
    if (!responseSettled) {
      responseReject(error);
    }
  });

  const pumpPromise = (async () => {
    let offset = 0;
    let paused = false;
    while (offset < sizeBytes) {
      if (requestAborted) {
        break;
      }
      const length = Math.min(WRITE_CHUNK_BYTES, sizeBytes - offset);
      const chunk = deterministicChunk(pattern, offset, length);
      hash.update(chunk);
      offset += length;
      if (!request.write(chunk)) {
        await waitForDrain(request);
      }
      if (holdAfterBytes !== null && !paused && offset >= Math.min(holdAfterBytes, sizeBytes)) {
        paused = true;
        pausedResolve();
        await releasePromise;
        if (requestAborted) {
          break;
        }
      }
    }
    if (holdAfterBytes !== null && !paused) {
      pausedResolve();
    }
    request.end();
    return {
      expectedSha256: hash.digest("hex"),
      sentBytes: offset,
      knownLength: headers["Content-Length"] !== undefined,
      requestDurationMs: performance.now() - startedAt,
    };
  })();
  let settled = false;
  const completionPromise = Promise.all([pumpPromise, responsePromise])
    .then(([pump, response]) => ({
      ...pump,
      ...response,
      wallDurationMs: performance.now() - startedAt,
      path,
    }))
    .finally(() => {
      settled = true;
    });

  return {
    path,
    sizeBytes,
    paused: pausedPromise,
    release: () => releaseResolve(),
    abort: () => {
      requestAborted = true;
      releaseResolve();
      request.destroy(new Error("controlled unknown upload cancellation"));
    },
    isSettled: () => settled,
    completion: completionPromise,
  };
}

async function verifyUploadedArtifact(origin, repositorySlug, authorization, artifact) {
  const response = await fetch(`${origin}/maven/${repositorySlug}/${artifact.path}`, {
    headers: { Authorization: authorization },
    redirect: "error",
    signal: AbortSignal.timeout(120_000),
  });
  assertCondition(response.status === 200, `GET ${artifact.path} returned HTTP ${response.status}`);
  assertCondition(
    response.headers.get("Content-Length") === String(artifact.sizeBytes),
    `GET ${artifact.path} returned the wrong content length`,
  );
  assertCondition(
    response.headers.get("ETag") === `"${artifact.expectedSha256}"`,
    `GET ${artifact.path} did not match the independent SHA-256 ETag`,
  );
  const hash = createHash("sha256");
  let bytes = 0;
  if (response.body !== null) {
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      hash.update(chunk);
    }
  }
  const sha256 = hash.digest("hex");
  assertCondition(
    bytes === artifact.sizeBytes,
    `GET ${artifact.path} returned the wrong body size`,
  );
  assertCondition(
    sha256 === artifact.expectedSha256,
    `GET ${artifact.path} body did not match the independent SHA-256`,
  );
  return {
    path: artifact.path,
    sizeBytes: artifact.sizeBytes,
    sha256,
    getVerified: true,
  };
}

async function verifyMissingArtifact(origin, repositorySlug, authorization, path) {
  const response = await fetch(`${origin}/maven/${repositorySlug}/${path}`, {
    method: "HEAD",
    headers: { Authorization: authorization },
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  assertCondition(response.status === 404, `HEAD ${path} returned HTTP ${response.status}`);
  return { path, status: response.status, published: false };
}

async function waitForHeldUploads(uploads) {
  await Promise.all(uploads.map((upload) => upload.paused));
  await sleep(250);
}

async function runUploadScenario(options) {
  const {
    origin,
    repositorySlug,
    authorization,
    sizeBytes,
    lengthMode,
    concurrency,
    inspector,
    resourceSampler,
    scenarioIndex,
  } = options;
  const phaseName = `${lengthMode}-${sizeBytes}-c${concurrency}`;
  await inspector.beginHeapPhase();
  resourceSampler.beginPhase(phaseName);
  const agent = new Agent({ keepAlive: true, maxSockets: concurrency });
  const uploads = [];
  const artifacts = [];
  let fifth = null;
  let fifthStatus = null;
  let slotReleaseProbeVerification = null;
  let slotReleaseProbeStatus = null;
  let slotReleaseProbeAttempts = 0;
  let abortedUnknownUpload = null;
  let cancelledUpload = null;
  const auxiliaryAgents = [];
  const failures = [];
  const startedAt = performance.now();
  const recordFailure = (code, message, details = {}) => {
    failures.push({
      code,
      message,
      lengthMode,
      sizeBytes,
      concurrency,
      ...details,
    });
  };

  try {
    if (lengthMode === "unknown" && concurrency === 4) {
      for (let index = 0; index < concurrency; index += 1) {
        const artifactPath = `com/load/artifacts/1.0.0/artifact-1.0.0-${phaseName}-${index}.jar`;
        uploads.push(
          startUpload({
            origin,
            repositorySlug,
            path: artifactPath,
            sizeBytes,
            knownLength: false,
            authorization,
            seed: hashInteger(`${scenarioIndex}:${index}`),
            holdAfterBytes: MULTIPART_PART_BYTES + WRITE_CHUNK_BYTES,
            agent,
          }),
        );
      }
      await waitForHeldUploads(uploads);
      const fifthAgent = new Agent({ keepAlive: false, maxSockets: 1 });
      auxiliaryAgents.push(fifthAgent);
      fifth = startUpload({
        origin,
        repositorySlug,
        path: `com/load/artifacts/1.0.0/artifact-1.0.0-${phaseName}-fifth.jar`,
        sizeBytes: 1,
        knownLength: false,
        authorization,
        seed: hashInteger(`${scenarioIndex}:fifth`),
        agent: fifthAgent,
      });
      try {
        const fifthResult = await fifth.completion;
        fifthStatus = fifthResult.status;
        if (fifthResult.status !== 429) {
          recordFailure(
            "FIFTH_UNKNOWN_REQUEST_GATE",
            `the fifth unknown upload returned HTTP ${fifthResult.status} instead of 429`,
            { path: fifth.path, observedStatus: fifthResult.status, expectedStatus: 429 },
          );
        }
      } catch (error) {
        recordFailure("FIFTH_UNKNOWN_REQUEST_REJECTED", "the fifth unknown upload was rejected", {
          path: fifth.path,
          errorCode: error?.code ?? "REQUEST_REJECTED",
        });
      }
      if (!uploads.every((upload) => !upload.isSettled())) {
        recordFailure(
          "OCCUPIED_SLOT_GATE",
          "an unknown upload slot was no longer occupied when the fifth request was rejected",
          {
            settledUploads: uploads.filter((upload) => upload.isSettled()).length,
          },
        );
      }
      uploads.forEach((upload) => {
        upload.release();
      });
    } else {
      for (let index = 0; index < concurrency; index += 1) {
        uploads.push(
          startUpload({
            origin,
            repositorySlug,
            path: `com/load/artifacts/1.0.0/artifact-1.0.0-${phaseName}-${index}.jar`,
            sizeBytes,
            knownLength: lengthMode === "known",
            authorization,
            seed: hashInteger(`${scenarioIndex}:${index}`),
            agent,
          }),
        );
      }
    }

    const outcomes = await Promise.all(
      uploads.map(async (upload, index) => {
        try {
          return { upload, index, result: await upload.completion, error: null };
        } catch (error) {
          return {
            upload,
            index,
            result: null,
            error: {
              code: error?.code ?? "REQUEST_REJECTED",
              message: error instanceof Error ? error.message : "upload request was rejected",
            },
          };
        }
      }),
    );
    for (const outcome of outcomes) {
      if (outcome.error !== null) {
        recordFailure(
          "UPLOAD_REQUEST_REJECTED",
          `${phaseName} upload ${outcome.index + 1} was rejected: ${outcome.error.message}`,
          { path: outcome.upload.path, errorCode: outcome.error.code },
        );
        continue;
      }
      const result = outcome.result;
      if (result.status !== 201) {
        recordFailure(
          "UPLOAD_STATUS_GATE",
          `${phaseName} upload ${outcome.index + 1} returned HTTP ${result.status}`,
          { path: outcome.upload.path, observedStatus: result.status, expectedStatus: 201 },
        );
        continue;
      }
      if (result.sentBytes !== outcome.upload.sizeBytes) {
        recordFailure(
          "UPLOAD_BYTE_COUNT_GATE",
          `${phaseName} upload ${outcome.index + 1} sent the wrong byte count`,
          {
            path: outcome.upload.path,
            observedBytes: result.sentBytes,
            expectedBytes: outcome.upload.sizeBytes,
          },
        );
        continue;
      }
      if (result.knownLength !== (lengthMode === "known")) {
        recordFailure(
          "UPLOAD_WIRE_LENGTH_GATE",
          `${phaseName} upload ${outcome.index + 1} used the wrong wire length mode`,
          { path: outcome.upload.path, knownLength: result.knownLength },
        );
        continue;
      }
      artifacts.push({
        path: outcome.upload.path,
        sizeBytes: outcome.upload.sizeBytes,
        expectedSha256: result.expectedSha256,
      });
    }

    if (lengthMode === "unknown" && concurrency === 4) {
      const cancellationAgent = new Agent({ keepAlive: false, maxSockets: 1 });
      auxiliaryAgents.push(cancellationAgent);
      cancelledUpload = startUpload({
        origin,
        repositorySlug,
        path: `com/load/artifacts/1.0.0/artifact-1.0.0-${phaseName}-cancelled.jar`,
        sizeBytes,
        knownLength: false,
        authorization,
        seed: hashInteger(`${scenarioIndex}:cancelled`),
        holdAfterBytes: MULTIPART_PART_BYTES + WRITE_CHUNK_BYTES,
        agent: cancellationAgent,
      });
      await cancelledUpload.paused;
      cancelledUpload.abort();
      let cancellationRejected = false;
      try {
        await cancelledUpload.completion;
      } catch (error) {
        cancellationRejected = true;
        abortedUnknownUpload = {
          path: cancelledUpload.path,
          outcome: "client_aborted",
          errorCode: error?.code ?? "CLIENT_ABORT",
          sentBytes:
            error?.sentBytes ?? Math.min(sizeBytes, MULTIPART_PART_BYTES + WRITE_CHUNK_BYTES),
        };
      }
      if (!cancellationRejected) {
        recordFailure(
          "UNKNOWN_CANCELLATION_GATE",
          "aborted unknown upload unexpectedly completed",
          { path: cancelledUpload.path },
        );
      }

      for (let attempt = 0; attempt < 50; attempt += 1) {
        slotReleaseProbeAttempts += 1;
        const probeAgent = new Agent({ keepAlive: false, maxSockets: 1 });
        auxiliaryAgents.push(probeAgent);
        const probe = startUpload({
          origin,
          repositorySlug,
          path: `com/load/artifacts/1.0.0/artifact-1.0.0-${phaseName}-after-cancel-${attempt}.jar`,
          sizeBytes: 64,
          knownLength: false,
          authorization,
          seed: hashInteger(`${scenarioIndex}:after-cancel:${attempt}`),
          agent: probeAgent,
        });
        try {
          const result = await probe.completion;
          slotReleaseProbeStatus = result.status;
          if (result.status === 201) {
            slotReleaseProbeVerification = await verifyUploadedArtifact(
              origin,
              repositorySlug,
              authorization,
              {
                path: probe.path,
                sizeBytes: probe.sizeBytes,
                expectedSha256: result.expectedSha256,
              },
            );
            break;
          }
          if (result.status !== 429) {
            recordFailure(
              "SLOT_RELEASE_PROBE_REJECTED",
              `unknown slot-release probe returned HTTP ${result.status}`,
              { attempt, observedStatus: result.status },
            );
            break;
          }
        } catch (error) {
          recordFailure("SLOT_RELEASE_PROBE_REJECTED", "unknown slot-release probe was rejected", {
            attempt,
            errorCode: error?.code ?? "REQUEST_REJECTED",
          });
          break;
        }
        await sleep(100);
      }
      if (slotReleaseProbeStatus !== 201) {
        recordFailure(
          "SLOT_RELEASE_GATE",
          `aborted unknown upload did not release its admission slot after ${slotReleaseProbeAttempts} attempts`,
          { attempts: slotReleaseProbeAttempts },
        );
      }
    }
  } finally {
    uploads.forEach((upload) => {
      upload.release();
    });
    cancelledUpload?.release();
    agent.destroy();
    for (const auxiliaryAgent of auxiliaryAgents) {
      auxiliaryAgent.destroy();
    }
  }

  const wallDurationMs = performance.now() - startedAt;
  const heap = await inspector.endHeapPhase();
  const processMemory = await resourceSampler.endPhase();
  if (processMemory.peak?.phase !== phaseName) {
    recordFailure(
      "PROCESS_SAMPLE_PHASE_GATE",
      "the process-memory peak was attributed to the wrong upload phase",
      { expectedPhase: phaseName, observedPhase: processMemory.peak?.phase ?? null },
    );
  }
  const verifiedArtifacts = [];
  for (const artifact of artifacts) {
    try {
      verifiedArtifacts.push(
        await verifyUploadedArtifact(origin, repositorySlug, authorization, artifact),
      );
    } catch (error) {
      recordFailure(
        "UPLOAD_VERIFICATION_GATE",
        error instanceof Error ? error.message : "uploaded artifact verification failed",
        { path: artifact.path },
      );
    }
  }
  let rejectedUploadVerification = null;
  if (abortedUnknownUpload !== null) {
    try {
      rejectedUploadVerification = await verifyMissingArtifact(
        origin,
        repositorySlug,
        authorization,
        abortedUnknownUpload.path,
      );
    } catch (error) {
      recordFailure(
        "CANCELLED_UPLOAD_VISIBILITY_GATE",
        error instanceof Error ? error.message : "cancelled upload visibility check failed",
        { path: abortedUnknownUpload.path },
      );
    }
  }

  return {
    status: failures.length === 0 ? "passed" : "failed",
    sizeBytes,
    lengthMode,
    concurrency,
    requestCount: uploads.length,
    fifthUnknownStatus: fifthStatus,
    slotReleaseProbeStatus,
    slotReleaseProbeAttempts,
    slotReleaseProbeVerification,
    slotReleaseProbeAfterMainUploads: lengthMode === "unknown" && concurrency === 4 ? true : null,
    abortedUnknownUpload,
    rejectedUploadVerification,
    failures,
    totalUploadedBytes: sizeBytes * concurrency + (slotReleaseProbeVerification === null ? 0 : 64),
    throughputBytesPerSecond:
      wallDurationMs === 0
        ? null
        : Number(((sizeBytes * concurrency) / (wallDurationMs / 1_000)).toFixed(3)),
    wallDurationMs,
    heap,
    processMemory,
    artifacts: verifiedArtifacts,
  };
}

function hashInteger(value) {
  return createHash("sha256").update(value).digest().readUInt32LE(0);
}

function rawGet(origin, repositorySlug, path, authorization, agent) {
  return new Promise((resolvePromise, reject) => {
    const request = httpRequest(
      new URL(`/maven/${repositorySlug}/${path}`, origin),
      {
        method: "GET",
        headers: { Authorization: authorization },
        agent,
      },
      (response) => {
        resolvePromise({ response, request });
      },
    );
    request.setTimeout(REQUEST_TIMEOUT_MS, () => {
      request.destroy(new Error("download request timed out"));
    });
    request.once("error", reject);
    request.end();
  });
}

async function runSlowConsumer(options) {
  const { origin, repositorySlug, authorization, artifact, inspector, resourceSampler } = options;
  await inspector.beginHeapPhase();
  resourceSampler.beginPhase("slow-consumer");
  const agent = new Agent({ keepAlive: false, maxSockets: 1 });
  const { response, request } = await rawGet(
    origin,
    repositorySlug,
    artifact.path,
    authorization,
    agent,
  );
  assertCondition(response.statusCode === 200, `slow-consumer GET returned ${response.statusCode}`);
  assertCondition(
    response.headers["content-length"] === String(artifact.sizeBytes),
    "slow-consumer GET returned the wrong content length",
  );

  const hash = createHash("sha256");
  let bytesRead = 0;
  let chunks = 0;
  let cancellation = null;
  const startedAt = performance.now();
  let firstByteMs = null;
  let previousChunkAt = null;
  let largestChunkGapMs = 0;
  try {
    for await (const chunk of response) {
      const now = performance.now();
      firstByteMs ??= now - startedAt;
      if (previousChunkAt !== null) {
        largestChunkGapMs = Math.max(largestChunkGapMs, now - previousChunkAt);
      }
      previousChunkAt = now;
      bytesRead += chunk.byteLength;
      chunks += 1;
      hash.update(chunk);
      await sleep(25);
      if (bytesRead >= 2 * MiB) {
        response.destroy(new Error("controlled slow-consumer cancellation"));
        request.destroy();
        cancellation = "after_2MiB";
        break;
      }
    }
  } catch (error) {
    if (cancellation === null) {
      throw error;
    }
  }
  const cancelledAtMs = performance.now() - startedAt;
  const partialSha256 = hash.digest("hex");
  await sleep(100);

  const head = await fetch(`${origin}/maven/${repositorySlug}/${artifact.path}`, {
    method: "HEAD",
    headers: { Authorization: authorization },
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  assertCondition(head.status === 200, `post-cancel HEAD returned HTTP ${head.status}`);

  const fullHash = createHash("sha256");
  let fullBytes = 0;
  const fullResponse = await fetch(`${origin}/maven/${repositorySlug}/${artifact.path}`, {
    headers: { Authorization: authorization },
    redirect: "error",
    signal: AbortSignal.timeout(60_000),
  });
  assertCondition(
    fullResponse.status === 200,
    `post-cancel GET returned HTTP ${fullResponse.status}`,
  );
  if (fullResponse.body !== null) {
    for await (const chunk of fullResponse.body) {
      fullBytes += chunk.byteLength;
      fullHash.update(chunk);
    }
  }
  const verifiedSha256 = fullHash.digest("hex");
  assertCondition(fullBytes === artifact.sizeBytes, "post-cancel GET returned the wrong size");
  assertCondition(
    verifiedSha256 === artifact.sha256,
    "post-cancel GET did not match the independent SHA-256",
  );

  const heap = await inspector.endHeapPhase();
  const processMemory = await resourceSampler.endPhase();
  return {
    path: artifact.path,
    sizeBytes: artifact.sizeBytes,
    cancellation,
    cancelledAtBytes: bytesRead,
    cancelledAtMs,
    firstByteMs,
    chunkCount: chunks,
    receiveDelayPerChunkMs: 25,
    largestChunkGapMs,
    partialSha256,
    postCancelHeadStatus: head.status,
    verifiedGet: {
      bytes: fullBytes,
      sha256: verifiedSha256,
    },
    heap,
    processMemory,
  };
}

function parseProcessRows(output) {
  const rows = [];
  for (const line of output.split(/\r?\n/u)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([0-9.]+)\s+(.*)$/u.exec(line);
    if (match === null) {
      continue;
    }
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      rssBytes: Number(match[3]) * 1024,
      cpuPercent: Number(match[4]),
      command: match[5] ?? "",
    });
  }
  return rows;
}

async function sampleProcessTree(rootPid) {
  const { stdout } = await execFileAsync("ps", ["-axo", "pid=,ppid=,rss=,pcpu=,command="], {
    encoding: "utf8",
    maxBuffer: 8 * MiB,
  });
  const rows = parseProcessRows(stdout);
  const byParent = new Map();
  for (const row of rows) {
    const children = byParent.get(row.ppid) ?? [];
    children.push(row);
    byParent.set(row.ppid, children);
  }
  const descendants = [];
  const pending = [rootPid];
  const seen = new Set();
  while (pending.length > 0) {
    const pid = pending.pop();
    if (pid === undefined || seen.has(pid)) {
      continue;
    }
    seen.add(pid);
    const row = rows.find((candidate) => candidate.pid === pid);
    if (row !== undefined) {
      descendants.push(row);
    }
    for (const child of byParent.get(pid) ?? []) {
      pending.push(child.pid);
    }
  }
  const workerd = descendants.filter((row) => /(?:^|[/\s])workerd(?:\s|$)/iu.test(row.command));
  return {
    rssBytes: descendants.reduce((total, row) => total + row.rssBytes, 0),
    cpuPercent: descendants.reduce((total, row) => total + row.cpuPercent, 0),
    workerdRssBytes: workerd.reduce((total, row) => total + row.rssBytes, 0),
    workerdCpuPercent: workerd.reduce((total, row) => total + row.cpuPercent, 0),
    processCount: descendants.length,
    workerdProcessCount: workerd.length,
  };
}

class ResourceSampler {
  #rootPid;
  #timer = null;
  #busy = false;
  #startedCpu;
  #baseline = null;
  #peak = null;
  #phaseBaseline = null;
  #phasePeak = null;
  #samples = [];

  constructor(rootPid) {
    this.#rootPid = rootPid;
  }

  async start() {
    this.#startedCpu = process.cpuUsage();
    const snapshot = await this.#sample();
    this.#baseline = snapshot;
    this.#peak = snapshot;
    this.#samples.push(snapshot);
    this.#timer = setInterval(() => {
      void this.#sampleTimer();
    }, PROCESS_SAMPLE_INTERVAL_MS);
    this.#timer.unref?.();
  }

  beginPhase(name) {
    this.#phaseBaseline = structuredClone(this.#samples.at(-1) ?? this.#peak);
    this.#phaseBaseline.phase = name;
    this.#phasePeak = structuredClone(this.#phaseBaseline);
  }

  async endPhase() {
    await this.#sample();
    const baseline = this.#phaseBaseline;
    const peak = this.#phasePeak;
    return {
      baseline,
      peak,
      rssIncreaseBytes: peak.rssBytes - baseline.rssBytes,
      workerdRssIncreaseBytes: peak.workerdRssBytes - baseline.workerdRssBytes,
    };
  }

  async stop() {
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    await this.#sample();
    const cpuElapsed = process.cpuUsage(this.#startedCpu);
    return {
      baseline: this.#baseline,
      peak: this.#peak,
      final: this.#samples.at(-1),
      harnessCpu: {
        userMicroseconds: cpuElapsed.user,
        systemMicroseconds: cpuElapsed.system,
        totalMicroseconds: cpuElapsed.user + cpuElapsed.system,
      },
    };
  }

  detailedSamples() {
    return this.#samples;
  }

  async #sampleTimer() {
    if (this.#busy) {
      return;
    }
    this.#busy = true;
    try {
      await this.#sample();
    } finally {
      this.#busy = false;
    }
  }

  async #sample() {
    const processTree = await sampleProcessTree(this.#rootPid);
    const nodeMemory = process.memoryUsage();
    const snapshot = {
      sampledAt: new Date().toISOString(),
      ...processTree,
      node: {
        rssBytes: nodeMemory.rss,
        heapUsedBytes: nodeMemory.heapUsed,
        heapTotalBytes: nodeMemory.heapTotal,
        externalBytes: nodeMemory.external,
        arrayBuffersBytes: nodeMemory.arrayBuffers,
      },
    };
    this.#samples.push(snapshot);
    if (
      this.#peak === null ||
      snapshot.rssBytes > this.#peak.rssBytes ||
      snapshot.node.rssBytes > this.#peak.node.rssBytes
    ) {
      this.#peak = {
        ...snapshot,
        rssBytes: Math.max(snapshot.rssBytes, this.#peak?.rssBytes ?? 0),
        workerdRssBytes: Math.max(snapshot.workerdRssBytes, this.#peak?.workerdRssBytes ?? 0),
        node: {
          ...snapshot.node,
          rssBytes: Math.max(snapshot.node.rssBytes, this.#peak?.node.rssBytes ?? 0),
          heapUsedBytes: Math.max(snapshot.node.heapUsedBytes, this.#peak?.node.heapUsedBytes ?? 0),
          arrayBuffersBytes: Math.max(
            snapshot.node.arrayBuffersBytes,
            this.#peak?.node.arrayBuffersBytes ?? 0,
          ),
        },
      };
    }
    if (this.#phasePeak === null || snapshot.rssBytes > this.#phasePeak.rssBytes) {
      this.#phasePeak = {
        ...structuredClone(snapshot),
        phase: this.#phaseBaseline?.phase,
      };
    }
    return snapshot;
  }
}

async function loadWebSocketConstructor() {
  const projectRequire = createRequire(import.meta.url);
  const wranglerRequire = createRequire(projectRequire.resolve("wrangler/package.json"));
  const module = await import(pathToFileURL(wranglerRequire.resolve("ws")).href);
  return module.default ?? module.WebSocket;
}

export function summarizeAllocationProfile(profile) {
  const nodes = [];
  const pending = profile?.head !== undefined && profile.head !== null ? [profile.head] : [];
  while (pending.length > 0) {
    const node = pending.pop();
    if (node === null || typeof node !== "object") {
      continue;
    }
    nodes.push(node);
    for (const child of Array.isArray(node.children) ? node.children : []) {
      pending.push(child);
    }
  }

  const rawSamples = Array.isArray(profile?.samples) ? profile.samples : [];
  const sampledAllocationCountByNode = new Map();
  let invalidSampleCount = 0;
  let largestSampledAllocationBytes = 0;
  for (const sample of rawSamples) {
    if (
      sample === null ||
      typeof sample !== "object" ||
      !Number.isSafeInteger(sample.size) ||
      sample.size <= 0
    ) {
      invalidSampleCount += 1;
      continue;
    }
    largestSampledAllocationBytes = Math.max(largestSampledAllocationBytes, sample.size);
    if (Number.isSafeInteger(sample.nodeId)) {
      sampledAllocationCountByNode.set(
        sample.nodeId,
        (sampledAllocationCountByNode.get(sample.nodeId) ?? 0) + 1,
      );
    }
  }

  let largestAggregatedCallSiteSelfSizeBytes = 0;
  const topCallSites = [];
  for (const node of nodes) {
    if (!Number.isFinite(node.selfSize) || node.selfSize < 0) {
      continue;
    }
    largestAggregatedCallSiteSelfSizeBytes = Math.max(
      largestAggregatedCallSiteSelfSizeBytes,
      node.selfSize,
    );
    if (node.selfSize > 0) {
      topCallSites.push({
        functionName: node.callFrame?.functionName || "(anonymous)",
        scriptName: node.callFrame?.url || "(unknown)",
        line: Number.isFinite(node.callFrame?.lineNumber) ? node.callFrame.lineNumber : -1,
        column: Number.isFinite(node.callFrame?.columnNumber) ? node.callFrame.columnNumber : -1,
        aggregatedSelfSizeBytes: node.selfSize,
        sampledAllocationCount: sampledAllocationCountByNode.get(Number(node.id)) ?? 0,
      });
    }
  }
  topCallSites.sort((left, right) => right.aggregatedSelfSizeBytes - left.aggregatedSelfSizeBytes);
  return {
    sampleCount: rawSamples.length,
    validSampleCount: rawSamples.length - invalidSampleCount,
    invalidSampleCount,
    samplesValid: rawSamples.length > 0 && invalidSampleCount === 0,
    nodeCount: nodes.length,
    largestSampledAllocationBytes,
    largestAggregatedCallSiteSelfSizeBytes,
    topCallSites: topCallSites.slice(0, 20),
  };
}

export function summarizeCpuProfile(profile) {
  const nodes = Array.isArray(profile?.nodes) ? profile.nodes : [];
  const samples = Array.isArray(profile?.samples) ? profile.samples : [];
  const timeDeltas = Array.isArray(profile?.timeDeltas) ? profile.timeDeltas : [];
  const deltasValid =
    timeDeltas.length === samples.length &&
    timeDeltas.every((delta) => typeof delta === "number" && Number.isFinite(delta) && delta >= 0);
  const sampledCpuTimeUs = deltasValid
    ? timeDeltas.reduce((total, delta) => total + delta, 0)
    : Number.NaN;
  const startTime = profile?.startTime;
  const endTime = profile?.endTime;
  const timingValid =
    typeof startTime === "number" &&
    Number.isFinite(startTime) &&
    typeof endTime === "number" &&
    Number.isFinite(endTime) &&
    endTime >= startTime;
  const wallDurationMs = timingValid ? (endTime - startTime) / 1_000 : Number.NaN;
  const profileSampleCoverageMs = sampledCpuTimeUs / 1_000;
  return {
    nodeCount: nodes.length,
    sampleCount: samples.length,
    timeDeltasValid: deltasValid,
    wallDurationMs,
    profileSampleCoverageMs,
    profileSampleCoverageRatio:
      Number.isFinite(wallDurationMs) &&
      wallDurationMs > 0 &&
      Number.isFinite(profileSampleCoverageMs)
        ? Number((profileSampleCoverageMs / wallDurationMs).toFixed(6))
        : Number.NaN,
    topCallSites: nodes
      .map((node) => ({
        functionName: node.callFrame?.functionName || "(anonymous)",
        scriptName: node.callFrame?.url || "(unknown)",
        line: Number.isFinite(node.callFrame?.lineNumber) ? node.callFrame.lineNumber : -1,
        column: Number.isFinite(node.callFrame?.columnNumber) ? node.callFrame.columnNumber : -1,
        hitCount: Number(node.hitCount ?? 0),
      }))
      .sort((left, right) => right.hitCount - left.hitCount)
      .slice(0, 20),
  };
}

export function evaluateInspectorProfileEvidence(summary, largestArtifactBytes) {
  if (summary === null || typeof summary !== "object") {
    return { passed: false, reasons: ["worker inspector profile summary is missing"] };
  }
  const reasons = [];
  if (!Number.isSafeInteger(largestArtifactBytes) || largestArtifactBytes <= 0) {
    reasons.push("largest artifact byte threshold is invalid");
  }
  const allocation = summary.allocation;
  if (allocation === null || typeof allocation !== "object") {
    reasons.push("allocation profile summary is missing");
  } else {
    if (typeof allocation.path !== "string" || allocation.path.trim() === "") {
      reasons.push("allocation profile path is missing");
    }
    if (!Number.isSafeInteger(allocation.sampleCount) || allocation.sampleCount <= 0) {
      reasons.push("allocation profile sample count is invalid");
    }
    if (!Number.isSafeInteger(allocation.nodeCount) || allocation.nodeCount <= 0) {
      reasons.push("allocation profile node count is invalid");
    }
    if (
      allocation.samplesValid !== true ||
      !Number.isSafeInteger(allocation.validSampleCount) ||
      allocation.validSampleCount <= 0
    ) {
      reasons.push("raw allocation profile samples are missing or invalid");
    } else if (
      Number.isSafeInteger(allocation.invalidSampleCount) &&
      allocation.invalidSampleCount > 0
    ) {
      reasons.push("raw allocation profile samples include invalid entries");
    }
    if (
      !Number.isSafeInteger(allocation.largestSampledAllocationBytes) ||
      allocation.largestSampledAllocationBytes <= 0
    ) {
      reasons.push("largest sampled allocation is invalid");
    } else if (
      Number.isSafeInteger(largestArtifactBytes) &&
      largestArtifactBytes > 0 &&
      allocation.largestSampledAllocationBytes >= largestArtifactBytes
    ) {
      reasons.push(
        `largest sampled allocation ${allocation.largestSampledAllocationBytes} bytes reached or exceeded the ${largestArtifactBytes}-byte largest artifact`,
      );
    }
    if (!Array.isArray(allocation.topCallSites)) {
      reasons.push("allocation profile call sites are missing");
    }
  }

  const cpuProfile = summary.cpuProfile;
  if (cpuProfile === null || typeof cpuProfile !== "object") {
    reasons.push("CPU profile summary is missing");
  } else {
    if (typeof cpuProfile.path !== "string" || cpuProfile.path.trim() === "") {
      reasons.push("CPU profile path is missing");
    }
    if (
      !Number.isSafeInteger(cpuProfile.sampleCount) ||
      cpuProfile.sampleCount < CPU_PROFILE_MIN_SAMPLE_COUNT
    ) {
      reasons.push("CPU profile sample count is invalid");
    }
    if (!Number.isSafeInteger(cpuProfile.nodeCount) || cpuProfile.nodeCount <= 0) {
      reasons.push("CPU profile node count is invalid");
    }
    if (
      cpuProfile.timeDeltasValid !== true ||
      !Number.isFinite(cpuProfile.profileSampleCoverageMs) ||
      cpuProfile.profileSampleCoverageMs <= 0 ||
      !Number.isFinite(cpuProfile.wallDurationMs) ||
      cpuProfile.wallDurationMs <= 0
    ) {
      reasons.push("CPU profile sample coverage is invalid");
    } else {
      const coverageRatio = cpuProfile.profileSampleCoverageMs / cpuProfile.wallDurationMs;
      if (!Number.isFinite(coverageRatio) || coverageRatio < CPU_PROFILE_MIN_COVERAGE_RATIO) {
        reasons.push(
          `CPU profile sample coverage ratio ${Number(coverageRatio.toFixed(6))} was below ${CPU_PROFILE_MIN_COVERAGE_RATIO}`,
        );
      }
    }
    if (!Array.isArray(cpuProfile.topCallSites)) {
      reasons.push("CPU profile call sites are missing");
    }
  }

  return { passed: reasons.length === 0, reasons };
}

class WorkerInspector {
  #port;
  #socket = null;
  #nextId = 0;
  #pending = new Map();
  #sampleTimer = null;
  #sampleBusy = false;
  #runBaseline = null;
  #runPeak = null;
  #phaseBaseline = null;
  #phasePeak = null;
  #allocationPath;
  #cpuPath;
  #started = false;

  constructor(port, profileDirectory) {
    this.#port = port;
    this.#allocationPath = resolve(profileDirectory, "worker-heap.allocation.heapprofile");
    this.#cpuPath = resolve(profileDirectory, "worker.cpuprofile");
  }

  async connect() {
    const WebSocket = await loadWebSocketConstructor();
    const deadline = Date.now() + INSPECTOR_READY_TIMEOUT_MS;
    let target = null;
    while (Date.now() < deadline) {
      try {
        const targets = await (
          await fetch(`http://127.0.0.1:${this.#port}/json/list`, {
            signal: AbortSignal.timeout(1_000),
          })
        ).json();
        target = targets.find((candidate) => candidate?.webSocketDebuggerUrl) ?? null;
        if (target !== null) {
          break;
        }
      } catch {
        // The inspector listener appears after workerd's origin listener.
      }
      await sleep(200);
    }
    assertCondition(target !== null, "workerd inspector did not expose a debuggable target");
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    socket.on("message", (data) => this.#handleMessage(data));
    await new Promise((resolvePromise, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("Timed out connecting to the workerd inspector")),
        10_000,
      );
      socket.once("open", () => {
        clearTimeout(timeout);
        resolvePromise();
      });
      socket.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
    });
    this.#socket = socket;
  }

  async startProfiles() {
    await this.command("Runtime.enable");
    await this.command("HeapProfiler.enable");
    await this.command("Profiler.enable");
    await this.command("Profiler.setSamplingInterval", { interval: 1_000 });
    await this.command("HeapProfiler.startSampling", {
      samplingInterval: 256 * 1024,
      includeObjectsCollectedByMajorGC: true,
      includeObjectsCollectedByMinorGC: true,
    });
    this.#runBaseline = await this.command("Runtime.getHeapUsage");
    this.#runPeak = { ...this.#runBaseline };
    await this.command("Profiler.start");
    this.#started = true;
    this.#sampleTimer = setInterval(() => {
      void this.#sampleTimerTick();
    }, INSPECTOR_SAMPLE_INTERVAL_MS);
    this.#sampleTimer.unref?.();
  }

  async beginHeapPhase() {
    const usage = await this.command("Runtime.getHeapUsage");
    this.#phaseBaseline = { ...usage };
    this.#phasePeak = { ...usage };
    this.#updateRunPeak(usage);
    return {
      baseline: this.#phaseBaseline,
      peak: { ...this.#phasePeak },
    };
  }

  async endHeapPhase() {
    await this.sampleNow();
    return {
      baseline: this.#phaseBaseline,
      peak: this.#phasePeak,
      backingStorageIncreaseBytes: Math.max(
        0,
        Number(this.#phasePeak?.backingStorageSize ?? 0) -
          Number(this.#phaseBaseline?.backingStorageSize ?? 0),
      ),
      usedHeapIncreaseBytes: Math.max(
        0,
        Number(this.#phasePeak?.usedSize ?? 0) - Number(this.#phaseBaseline?.usedSize ?? 0),
      ),
    };
  }

  async sampleNow() {
    const usage = await this.command("Runtime.getHeapUsage");
    this.#updateRunPeak(usage);
    if (this.#phasePeak !== null) {
      this.#phasePeak = maximumWorkerHeapUsage(this.#phasePeak, usage);
    }
    return usage;
  }

  async stopProfiles() {
    if (!this.#started) {
      throw new Error("workerd inspector profiles were not started");
    }
    if (this.#sampleTimer !== null) {
      clearInterval(this.#sampleTimer);
      this.#sampleTimer = null;
    }
    await this.sampleNow();
    const final = await this.command("Runtime.getHeapUsage");
    this.#updateRunPeak(final);
    const cpu = await this.command("Profiler.stop", {}, 60_000);
    const allocation = await this.command("HeapProfiler.stopSampling", {}, 60_000);
    this.#started = false;
    await this.command("HeapProfiler.disable");
    await this.command("Profiler.disable");
    await writePrivateFile(this.#cpuPath, `${JSON.stringify(cpu.profile)}\n`);
    await writePrivateFile(this.#allocationPath, `${JSON.stringify(allocation.profile)}\n`);
    return {
      allocation: {
        ...summarizeAllocationProfile(allocation.profile),
        path: relativePath(this.#allocationPath),
      },
      cpuProfile: {
        ...summarizeCpuProfile(cpu.profile),
        path: relativePath(this.#cpuPath),
      },
      baseline: this.#runBaseline,
      peak: this.#runPeak,
      final,
    };
  }

  close() {
    if (this.#sampleTimer !== null) {
      clearInterval(this.#sampleTimer);
      this.#sampleTimer = null;
    }
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("workerd inspector closed"));
    }
    this.#pending.clear();
    this.#socket?.terminate?.();
    this.#socket?.close?.();
    this.#socket = null;
  }

  #updateRunPeak(usage) {
    this.#runPeak =
      this.#runPeak === null ? { ...usage } : maximumWorkerHeapUsage(this.#runPeak, usage);
  }

  async #sampleTimerTick() {
    if (this.#sampleBusy) {
      return;
    }
    this.#sampleBusy = true;
    try {
      await this.sampleNow();
    } catch {
      // stopProfiles/close surface an inspector failure; transient samples do not alter gates.
    } finally {
      this.#sampleBusy = false;
    }
  }

  command(method, params = {}, timeoutMs = 15_000) {
    assertCondition(this.#socket !== null, "workerd inspector is not connected");
    const id = ++this.#nextId;
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`workerd inspector command timed out: ${method}`));
      }, timeoutMs);
      this.#pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolvePromise(value ?? {});
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
        timer,
      });
      this.#socket.send(JSON.stringify({ id, method, params }));
    });
  }

  #handleMessage(data) {
    let message;
    try {
      message = JSON.parse(String(data));
    } catch {
      return;
    }
    if (typeof message.id !== "number" || !this.#pending.has(message.id)) {
      return;
    }
    const pending = this.#pending.get(message.id);
    this.#pending.delete(message.id);
    if (message.error !== undefined) {
      pending.reject(new Error(JSON.stringify(message.error)));
    } else {
      pending.resolve(message.result);
    }
  }
}

function summarizeCommands(commands) {
  return commands.map((command) => ({
    name: command.name,
    exitCode: command.exitCode ?? null,
    signal: command.signal ?? null,
    success: command.success === true,
    durationMs: command.durationMs ?? null,
    ...(command.healthCheck === undefined ? {} : { healthCheck: command.healthCheck }),
    ...(command.stopSignal === null || command.stopSignal === undefined
      ? {}
      : { stopSignal: command.stopSignal }),
    ...(command.forceStopSignal === null || command.forceStopSignal === undefined
      ? {}
      : { forceStopSignal: command.forceStopSignal }),
    ...(command.portReleased === null || command.portReleased === undefined
      ? {}
      : { portReleased: command.portReleased }),
    ...(command.launchError === null || command.launchError === undefined
      ? {}
      : { launchError: command.launchError }),
    ...(command.logCaptureError === null || command.logCaptureError === undefined
      ? {}
      : { logCaptureError: command.logCaptureError }),
  }));
}

export async function sourceManifest() {
  const r2Directory = resolve(repositoryRoot, "src/adapters/r2");
  const r2Entries = await readdir(r2Directory, { withFileTypes: true });
  const r2Paths = r2Entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => relativePath(resolve(r2Directory, entry.name)));
  return [...new Set([...REQUIRED_STREAMING_SOURCE_PATHS, ...r2Paths])].sort();
}

async function sourceHashes(manifest) {
  const paths = manifest ?? (await sourceManifest());
  const entries = [];
  for (const path of paths) {
    assertCondition(
      typeof path === "string" && path.trim() !== "",
      "source manifest path is invalid",
    );
    const contents = await readFile(resolve(repositoryRoot, path));
    entries.push({
      path,
      sha256: createHash("sha256").update(contents).digest("hex"),
    });
  }
  return entries;
}

export function evaluateSourceStability(before, after) {
  const reasons = [];
  if (!Array.isArray(before) || !Array.isArray(after)) {
    return {
      passed: false,
      reasons: ["source hash snapshots must both be arrays"],
    };
  }
  const index = (entries, label) => {
    const result = new Map();
    for (const entry of entries) {
      if (
        entry === null ||
        typeof entry !== "object" ||
        typeof entry.path !== "string" ||
        entry.path.trim() === "" ||
        typeof entry.sha256 !== "string" ||
        !/^[a-f0-9]{64}$/u.test(entry.sha256)
      ) {
        reasons.push(`${label} contains an invalid source hash entry`);
        continue;
      }
      if (result.has(entry.path)) {
        reasons.push(`${label} contains duplicate source path: ${entry.path}`);
      }
      result.set(entry.path, entry.sha256);
    }
    return result;
  };
  const beforeMap = index(before, "before snapshot");
  const afterMap = index(after, "after snapshot");
  if (beforeMap.size === 0) {
    reasons.push("before source hash snapshot is empty");
  }
  for (const [path, sha256] of beforeMap) {
    const afterSha256 = afterMap.get(path);
    if (afterSha256 === undefined) {
      reasons.push(`source file missing after load run: ${path}`);
    } else if (afterSha256 !== sha256) {
      reasons.push(`source file changed during load run: ${path}`);
    }
  }
  for (const path of afterMap.keys()) {
    if (!beforeMap.has(path)) {
      reasons.push(`source file added during load run: ${path}`);
    }
  }
  return { passed: reasons.length === 0, reasons };
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function loadReceiptExitCode(receipt) {
  if (!isObject(receipt) || receipt.status !== "passed") {
    return 1;
  }
  if (!Array.isArray(receipt.findings) || receipt.findings.length > 0) {
    return 1;
  }

  const reads = receipt.reads;
  if (
    !isObject(reads) ||
    !Number.isFinite(reads.ttfbMs?.p95) ||
    !evaluateReadLoad({
      warmupRequests: reads.warmupRequests,
      concurrency: reads.concurrency,
      requestedRequests: reads.requestedRequests,
      completedRequests: reads.completedRequests,
      errors: reads.errors,
      p95TtfbMs: reads.ttfbMs.p95,
      limitMs: READ_TTFB_P95_LIMIT_MS,
    }).passed
  ) {
    return 1;
  }

  if (
    receipt.uploadGate?.passed !== true ||
    !Array.isArray(receipt.uploads) ||
    !evaluateUploadMatrix(receipt.uploads).passed
  ) {
    return 1;
  }

  if (
    receipt.memory?.gate?.passed !== true ||
    receipt.memory?.profileGate?.passed !== true ||
    !Array.isArray(receipt.memory?.profiles) ||
    !evaluateStreamingMemory(receipt.memory.profiles).passed
  ) {
    return 1;
  }

  const slowConsumer = receipt.slowConsumer;
  if (
    !isObject(slowConsumer) ||
    slowConsumer.cancellation !== "after_2MiB" ||
    slowConsumer.postCancelHeadStatus !== 200 ||
    slowConsumer.verifiedGet?.bytes !== slowConsumer.sizeBytes ||
    !/^[a-f0-9]{64}$/u.test(slowConsumer.verifiedGet?.sha256 ?? "")
  ) {
    return 1;
  }

  if (
    receipt.sources?.gate?.passed !== true ||
    !Array.isArray(receipt.sources?.before) ||
    !Array.isArray(receipt.sources?.after) ||
    !evaluateSourceStability(receipt.sources.before, receipt.sources.after).passed
  ) {
    return 1;
  }

  const isolation = receipt.isolation;
  const cleanupNames = new Set([
    "stop-worker-profiles",
    "close-worker-inspector",
    "stop-resource-sampler",
    "stop-wrangler",
    "remove-persistence",
    "remove-config",
    "remove-dev-vars",
  ]);
  if (
    !isObject(isolation) ||
    isolation.cloudCredentialsPresent !== false ||
    isolation.runDirectoryMode !== "0700" ||
    isolation.profilesMode !== "0700" ||
    isolation.persistenceRemoved !== true ||
    isolation.configRemoved !== true ||
    isolation.devVarsRemoved !== true ||
    !Array.isArray(isolation.cleanup) ||
    isolation.cleanup.length !== cleanupNames.size ||
    !isolation.cleanup.every((entry) => cleanupNames.has(entry?.name) && entry?.success === true)
  ) {
    return 1;
  }

  if (
    !Array.isArray(receipt.commands) ||
    receipt.commands.length === 0 ||
    !receipt.commands.every((command) => command?.success === true)
  ) {
    return 1;
  }

  return 0;
}

function defaultReceipt(startedAt) {
  return {
    schemaVersion: 1,
    format: "maven-serverless-load",
    status: "failed",
    runId: null,
    startedAt,
    finishedAt: startedAt,
    versions: {
      node: process.version,
      pnpm: null,
      wrangler: null,
    },
    reads: null,
    uploads: [],
    uploadGate: { passed: false, reasons: ["upload matrix was not captured"] },
    slowConsumer: null,
    memory: {
      gate: { passed: false, reasons: ["memory profile was not captured"] },
      profileGate: { passed: false, reasons: ["worker inspector profile was not captured"] },
      profiles: [],
      workerInspector: null,
      node: null,
      workerdProcess: null,
    },
    isolation: {},
    sources: {
      before: [],
      after: [],
      gate: { passed: false, reasons: ["source hash snapshots were not captured"] },
    },
    limitations: [
      "Local workerd measurements do not prove Cloudflare production request, CPU, memory, or global latency limits.",
    ],
    findings: [],
    paths: {
      run: null,
      receipt: null,
      logs: null,
      reports: null,
    },
  };
}

export async function runLoadTest(options = {}) {
  const loadRunsRoot = options.loadRunsRoot ?? defaultLoadRunsRoot;
  const createRunDirectoryImpl =
    options.createRunDirectory ?? (() => createRunDirectory(loadRunsRoot));
  const sourceManifestImpl = options.sourceManifest ?? sourceManifest;
  const sourceHashesImpl = options.sourceHashes ?? sourceHashes;
  const findAvailablePortImpl = options.findAvailablePort ?? findAvailablePort;
  const loadLocalConfigImpl = options.loadLocalConfig ?? loadLocalConfig;
  const runCommandImpl = options.runCommand ?? runCapturedCommand;
  const startWorkerImpl = options.startWorker ?? startWorker;
  const waitForHealthyImpl = options.waitForHealthy ?? waitForHealthy;
  const stopWorkerImpl = options.stopWorker ?? stopWorker;
  const removePathImpl = options.removePath ?? rm;
  const receiptWriter = options.receiptWriter ?? writePrivateFile;
  const startedAt = new Date().toISOString();
  let runId = null;
  let runRoot = null;
  let reportsDirectory = null;
  let logsDirectory = null;
  let profilesDirectory = null;
  let persistencePath = null;
  let configPath = null;
  let devVarsPath = null;
  let origin = null;
  let worker = null;
  let inspector = null;
  let resourceSampler = null;
  let bootstrapSecret = "";
  let adminSecret = "";
  let authorization = "";
  let reads = null;
  const uploadScenarios = [];
  let slowConsumer = null;
  let memoryProfiles = [];
  let memoryGate = {
    passed: false,
    reasons: ["memory profile was not completed"],
  };
  let profileGate = {
    passed: false,
    reasons: ["worker inspector profile was not completed"],
  };
  let uploadGate = {
    passed: false,
    reasons: ["upload matrix was not completed"],
  };
  let inspectorSummary = null;
  let processSummary = null;
  let pnpmVersion = null;
  let wranglerVersion = null;
  let sourceManifestBefore = [];
  let sourceManifestAfter = [];
  let sourcesBefore = [];
  let sourcesAfter = [];
  let sourceGate = {
    passed: false,
    reasons: ["source hash snapshots were not completed"],
  };
  const commands = [];
  let cleanupRecords = [];
  const findings = [];
  const limitations = [
    "Local workerd measurements do not prove Cloudflare production request, CPU, memory, or global latency limits.",
    "RSS includes Wrangler, workerd, Miniflare, V8, and the Node harness; the worker heap figures come from the local debug inspector.",
    "Local workerd exposes no public per-stream queue-depth counter; slow-consumer evidence uses delivery timing, inspector backing-store samples, cancellation, and a post-cancel full SHA-256 read.",
    "The allocation profile is probabilistic sampled evidence; it can support a bounded-memory finding but cannot prove that an individual allocation was never missed.",
    "The CPU profile reports sample coverage and sampled call sites, not exclusive CPU execution time.",
  ];
  let persistenceRemoved = false;
  let configRemoved = false;
  let devVarsRemoved = false;
  let sourceBeforeError = null;
  let sourceAfterError = null;

  try {
    ({ runId, runRoot } = await createRunDirectoryImpl());
    reportsDirectory = resolve(runRoot, "reports");
    profilesDirectory = resolve(reportsDirectory, "profiles");
    logsDirectory = resolve(runRoot, "logs");
    persistencePath = resolve(runRoot, "persist");
    configPath = resolve(runRoot, "wrangler.jsonc");
    devVarsPath = resolve(runRoot, ".dev.vars");
    await Promise.all([
      ensurePrivateDirectory(reportsDirectory),
      ensurePrivateDirectory(profilesDirectory),
      ensurePrivateDirectory(logsDirectory),
      ensurePrivateDirectory(persistencePath),
    ]);
    try {
      sourceManifestBefore = await sourceManifestImpl();
      sourcesBefore = await sourceHashesImpl(sourceManifestBefore);
    } catch (error) {
      sourceBeforeError = redactKnownSecrets(
        error instanceof Error ? error.message : "could not hash sources before load run",
        [bootstrapSecret],
      );
      throw error;
    }

    const port = await findAvailablePortImpl();
    const inspectorPort = await findAvailablePortImpl();
    origin = `http://127.0.0.1:${port}`;
    bootstrapSecret = randomBytes(32).toString("base64url");
    await writePrivateFile(devVarsPath, `BOOTSTRAP_SECRET=${bootstrapSecret}\n`);

    const resourceSuffix = randomBytes(8).toString("hex");
    const generatedConfig = createRunConfig(loadLocalConfigImpl(), origin, resourceSuffix);
    await writePrivateFile(configPath, `${JSON.stringify(generatedConfig, null, 2)}\n`);

    const versionEnvironment = childEnvironment();
    pnpmVersion = await runCommandImpl(
      commands,
      {
        name: "pnpm --version",
        command: "pnpm",
        args: ["--version"],
        environment: versionEnvironment,
        logsDirectory,
        logName: "pnpm-version",
      },
      [bootstrapSecret],
    );
    requireCommandSuccess(pnpmVersion);

    wranglerVersion = await runCommandImpl(
      commands,
      {
        name: "pnpm exec wrangler --version",
        command: "pnpm",
        args: ["exec", "wrangler", "--version"],
        environment: versionEnvironment,
        logsDirectory,
        logName: "wrangler-version",
      },
      [bootstrapSecret],
    );
    requireCommandSuccess(wranglerVersion);

    const build = await runCommandImpl(
      commands,
      {
        name: "pnpm build:web",
        command: "pnpm",
        args: ["build:web"],
        environment: versionEnvironment,
        logsDirectory,
        logName: "build-web",
      },
      [bootstrapSecret],
    );
    requireCommandSuccess(build);

    const databaseBinding = generatedConfig.d1_databases.find(
      (binding) => binding?.binding === "DB",
    );
    assertCondition(databaseBinding !== undefined, "Generated config has no DB binding");
    const migration = await runCommandImpl(
      commands,
      {
        name: `wrangler d1 migrations apply ${databaseBinding.database_name} --local`,
        command: process.execPath,
        args: [
          wranglerEntrypoint,
          "d1",
          "migrations",
          "apply",
          databaseBinding.database_name,
          "--local",
          "--config",
          configPath,
          "--persist-to",
          persistencePath,
        ],
        environment: versionEnvironment,
        logsDirectory,
        logName: "d1-migrations",
      },
      [bootstrapSecret],
    );
    requireCommandSuccess(migration);

    worker = startWorkerImpl(
      commands,
      {
        configPath,
        devVarsPath,
        inspectorPort,
        logsDirectory,
        persistencePath,
        port,
      },
      [bootstrapSecret],
    );
    await waitForHealthyImpl(worker, origin);

    inspector = new WorkerInspector(inspectorPort, profilesDirectory);
    await inspector.connect();
    await inspector.startProfiles();
    resourceSampler = new ResourceSampler(worker.child.pid);
    await resourceSampler.start();

    const admin = await bootstrapWorker(origin, bootstrapSecret);
    adminSecret = admin.secret;
    authorization = basicAuthorization(admin);
    const repositorySlug = `load-${resourceSuffix}`;
    await createPublicRepository(origin, admin, repositorySlug);

    const smallBytes = Buffer.from(
      `maven-serverless warm-read fixture ${resourceSuffix}\n`,
      "utf8",
    );
    const smallPath = "com/load/read/1.0.0/read-1.0.0.jar";
    await uploadSmallFixture(origin, admin, repositorySlug, smallPath, smallBytes);
    reads = await measureSmallReads(
      origin,
      repositorySlug,
      smallPath,
      sha256Buffer(smallBytes),
      smallBytes.byteLength,
    );

    let scenarioIndex = 0;
    for (const lengthMode of ["known", "unknown"]) {
      for (const sizeBytes of UPLOAD_SIZES_BYTES) {
        for (const concurrency of UPLOAD_CONCURRENCY_LEVELS) {
          scenarioIndex += 1;
          try {
            uploadScenarios.push(
              await runUploadScenario({
                origin,
                repositorySlug,
                authorization,
                sizeBytes,
                lengthMode,
                concurrency,
                inspector,
                resourceSampler,
                scenarioIndex,
              }),
            );
          } catch (error) {
            uploadScenarios.push({
              status: "failed",
              sizeBytes,
              lengthMode,
              concurrency,
              requestCount: concurrency,
              fifthUnknownStatus: null,
              slotReleaseProbeStatus: null,
              slotReleaseProbeAttempts: 0,
              slotReleaseProbeWhileOtherSlotsHeld: null,
              abortedUnknownUpload: null,
              rejectedUploadVerification: null,
              totalUploadedBytes: 0,
              throughputBytesPerSecond: null,
              wallDurationMs: null,
              heap: null,
              processMemory: null,
              artifacts: [],
              failures: [
                {
                  code: "SCENARIO_HARNESS_FAILURE",
                  message:
                    error instanceof Error ? error.message : "upload scenario failed unexpectedly",
                  lengthMode,
                  sizeBytes,
                  concurrency,
                },
              ],
            });
          }
        }
      }
    }

    uploadGate = evaluateUploadMatrix(uploadScenarios);
    memoryProfiles = uploadScenarios.map((scenario) => ({
      artifactBytes: scenario.sizeBytes,
      lengthMode: scenario.lengthMode,
      concurrency: scenario.concurrency,
      baselineBackingBytes: Number(scenario.heap?.baseline?.backingStorageSize ?? -1),
      peakBackingBytes: Number(scenario.heap?.peak?.backingStorageSize ?? -1),
    }));
    const slowArtifact = uploadScenarios.find(
      (scenario) =>
        scenario.sizeBytes === 8 * MiB &&
        scenario.lengthMode === "known" &&
        scenario.concurrency === 1,
    )?.artifacts?.[0];
    if (slowArtifact === undefined) {
      findings.push({
        code: "SLOW_CONSUMER_FIXTURE_MISSING",
        message:
          "the known 8 MiB concurrency 1 artifact was not available for cancellation testing",
      });
    } else {
      slowConsumer = await runSlowConsumer({
        origin,
        repositorySlug,
        authorization,
        artifact: slowArtifact,
        inspector,
        resourceSampler,
      });
    }
    await writePrivateFile(
      resolve(reportsDirectory, "resource-samples.json"),
      `${JSON.stringify(resourceSampler.detailedSamples(), null, 2)}\n`,
    );
  } catch (error) {
    findings.push({
      code: "LOAD_HARNESS_FAILURE",
      message: redactKnownSecrets(
        error instanceof Error ? error.message : "unknown load harness failure",
        [bootstrapSecret, adminSecret, authorization],
      ),
    });
  } finally {
    cleanupRecords = await runCleanupOperations([
      {
        name: "stop-worker-profiles",
        run: async () => {
          if (inspector !== null) {
            inspectorSummary = await inspector.stopProfiles();
          }
        },
      },
      {
        name: "close-worker-inspector",
        run: async () => {
          inspector?.close();
          inspector = null;
        },
      },
      {
        name: "stop-resource-sampler",
        run: async () => {
          if (resourceSampler !== null) {
            processSummary = await resourceSampler.stop();
          }
        },
      },
      {
        name: "stop-wrangler",
        run: async () => {
          if (worker !== null && origin !== null) {
            await stopWorkerImpl(worker, origin);
            assertCondition(
              worker.record.success,
              "Wrangler did not stop cleanly or release its loopback port",
            );
          }
        },
      },
      {
        name: "remove-persistence",
        run: async () => {
          if (persistencePath !== null) {
            await removePathImpl(persistencePath, { recursive: true, force: true });
            assertCondition(!(await pathExists(persistencePath)), "persistence path still exists");
          }
        },
      },
      {
        name: "remove-config",
        run: async () => {
          if (configPath !== null) {
            await removePathImpl(configPath, { force: true });
            assertCondition(!(await pathExists(configPath)), "temporary config still exists");
          }
        },
      },
      {
        name: "remove-dev-vars",
        run: async () => {
          if (devVarsPath !== null) {
            await removePathImpl(devVarsPath, { force: true });
            assertCondition(!(await pathExists(devVarsPath)), "development vars still exist");
          }
        },
      },
    ]);
    persistenceRemoved = cleanupRecords.some(
      (record) => record.name === "remove-persistence" && record.success,
    );
    configRemoved = cleanupRecords.some(
      (record) => record.name === "remove-config" && record.success,
    );
    devVarsRemoved = cleanupRecords.some(
      (record) => record.name === "remove-dev-vars" && record.success,
    );

    for (const record of cleanupRecords.filter((entry) => !entry.success)) {
      findings.push({
        code: `${record.name.toUpperCase().replaceAll("-", "_")}_FAILURE`,
        message: `cleanup operation ${record.name} failed with ${record.errorCode}`,
      });
    }

    try {
      sourceManifestAfter = await sourceManifestImpl();
      sourcesAfter = await sourceHashesImpl(sourceManifestAfter);
    } catch (error) {
      sourceAfterError = redactKnownSecrets(
        error instanceof Error ? error.message : "could not hash sources after load run",
        [bootstrapSecret, adminSecret, authorization],
      );
    }
  }

  const largestArtifactBytes = Math.max(
    ...memoryProfiles.map((profile) => profile.artifactBytes),
    0,
  );
  const streamingMemoryGate = evaluateStreamingMemory(memoryProfiles);
  profileGate = evaluateInspectorProfileEvidence(inspectorSummary, largestArtifactBytes);
  memoryGate = {
    passed: streamingMemoryGate.passed && profileGate.passed,
    reasons: [...streamingMemoryGate.reasons, ...profileGate.reasons],
  };
  sourceGate = evaluateSourceStability(sourcesBefore, sourcesAfter);
  if (sourceBeforeError !== null) {
    sourceGate = {
      passed: false,
      reasons: [...sourceGate.reasons, `source hashing before load failed: ${sourceBeforeError}`],
    };
  }
  if (sourceAfterError !== null) {
    sourceGate = {
      passed: false,
      reasons: [...sourceGate.reasons, `source hashing after load failed: ${sourceAfterError}`],
    };
  }
  if (!streamingMemoryGate.passed) {
    findings.push({
      code: "STREAMING_MEMORY_GATE",
      message: streamingMemoryGate.reasons.join("; "),
    });
  }
  if (!profileGate.passed) {
    findings.push({
      code: "PROFILE_EVIDENCE_GATE",
      message: profileGate.reasons.join("; "),
    });
  }
  if (!uploadGate.passed) {
    findings.push({
      code: "UPLOAD_MATRIX_GATE",
      message: uploadGate.reasons.join("; "),
    });
  }
  if (reads !== null && !reads.gate.passed) {
    findings.push({
      code: "SMALL_READ_GATE",
      message: `${reads.gate.reasons.join("; ")}${
        reads.errorExamples.length === 0 ? "" : `; examples: ${reads.errorExamples.join(", ")}`
      }`,
    });
  }
  if (!sourceGate.passed) {
    findings.push({
      code: "SOURCE_CHANGED_DURING_LOAD",
      message: sourceGate.reasons.join("; "),
    });
  }

  const receipt = redactKnownSecrets(
    {
      ...defaultReceipt(startedAt),
      runId,
      finishedAt: new Date().toISOString(),
      versions: {
        node: process.version,
        pnpm: pnpmVersion === null ? null : firstOutputLine(pnpmVersion),
        wrangler: wranglerVersion === null ? null : firstOutputLine(wranglerVersion),
      },
      reads: reads?.measurements ?? null,
      uploads: uploadScenarios,
      uploadGate,
      slowConsumer,
      memory: {
        gate: memoryGate,
        profileGate,
        profiles: memoryProfiles,
        evidence: {
          largestArtifactBytes,
          largestPhasePeakBackingStorageBytes: Math.max(
            ...memoryProfiles.map((profile) => profile.peakBackingBytes),
            0,
          ),
          largestPhaseBackingStorageIncreaseBytes: Math.max(
            ...memoryProfiles.map((profile) =>
              Math.max(0, profile.peakBackingBytes - profile.baselineBackingBytes),
            ),
            0,
          ),
          comparison:
            "Peak backing storage is observed directly through the local workerd inspector and compared with the largest artifact and per-request bounded multipart size.",
          largestSampledAllocationBytes:
            inspectorSummary?.allocation?.largestSampledAllocationBytes ?? 0,
          allocationSamplingScope:
            "V8 sampling observes a probabilistic subset of allocations at a 256 KiB sampling interval; the largest sample is supporting evidence, not proof that no larger allocation was missed.",
          allocationProfileMeaning:
            "largestSampledAllocationBytes comes only from individual raw profile.samples[].size values. Aggregated selfSize call-site totals use separate explicitly named fields; per-scenario backingStorageSize and the bounded multipart part size provide the whole-artifact-buffer check.",
          cpuProfileMeaning:
            "The CPU profile reports V8 sample timing coverage and sampled call sites; it does not measure exclusive or actual CPU execution time.",
          cpuProfileMinimumCoverageRatio: CPU_PROFILE_MIN_COVERAGE_RATIO,
          cpuProfileSampleCoverageMs: inspectorSummary?.cpuProfile?.profileSampleCoverageMs ?? null,
          cpuProfileSampleCoverageRatio:
            inspectorSummary?.cpuProfile?.profileSampleCoverageRatio ?? null,
        },
        workerInspector: inspectorSummary,
        node: processSummary?.baseline?.node
          ? {
              baseline: processSummary.baseline.node,
              peak: processSummary.peak.node,
              harnessCpu: processSummary.harnessCpu,
            }
          : null,
        workerdProcess: processSummary
          ? {
              baseline: processSummary.baseline,
              peak: processSummary.peak,
              final: processSummary.final,
            }
          : null,
      },
      isolation: {
        loopbackOrigin: origin,
        cloudCredentialsPresent: false,
        runDirectoryMode: runRoot === null ? null : await privateMode(runRoot).catch(() => null),
        profilesMode:
          profilesDirectory === null
            ? null
            : await privateMode(profilesDirectory).catch(() => null),
        persistenceRemoved,
        configRemoved,
        devVarsRemoved,
        cleanup: cleanupRecords,
      },
      commands: summarizeCommands(commands),
      sources: {
        manifest: sourceManifestBefore,
        afterManifest: sourceManifestAfter,
        before: sourcesBefore,
        after: sourcesAfter,
        gate: sourceGate,
      },
      limitations,
      findings,
      paths: {
        run: runRoot === null ? null : relativePath(runRoot),
        receipt:
          reportsDirectory === null
            ? null
            : relativePath(resolve(reportsDirectory, "load-receipt.json")),
        logs: logsDirectory === null ? null : relativePath(logsDirectory),
        reports: reportsDirectory === null ? null : relativePath(reportsDirectory),
      },
    },
    [bootstrapSecret, adminSecret, authorization],
  );
  receipt.status = receipt.findings.length === 0 ? "passed" : "failed";
  const primaryReceiptPath =
    reportsDirectory === null ? null : resolve(reportsDirectory, "load-receipt.json");
  const fallbackReceiptPath = resolve(
    loadRunsRoot,
    `load-failure-${runId ?? `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`}.json`,
  );
  let receiptPath = primaryReceiptPath ?? fallbackReceiptPath;
  try {
    if (primaryReceiptPath === null) {
      throw Object.assign(new Error("per-run report directory was not allocated"), {
        code: "RUN_REPORT_PATH_UNAVAILABLE",
      });
    }
    await receiptWriter(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  } catch (primaryError) {
    const primaryErrorCode = primaryError?.code ?? "RECEIPT_WRITE_FAILED";
    receipt.findings.push({
      code: "PRIMARY_RECEIPT_WRITE_FAILURE",
      message: `primary load receipt could not be written (${primaryErrorCode}); attempting private root fallback`,
    });
    receipt.status = "failed";
    receipt.paths.receipt = relativePath(fallbackReceiptPath);
    receiptPath = fallbackReceiptPath;
    try {
      await receiptWriter(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
    } catch (fallbackError) {
      const fallbackErrorCode = fallbackError?.code ?? "RECEIPT_WRITE_FAILED";
      throw new Error(
        `load receipt could not be written to the run report path (${primaryErrorCode}) or load-runs root fallback (${fallbackErrorCode})`,
      );
    }
  }
  return { receipt, receiptPath };
}

async function main() {
  const result = await runLoadTest();
  console.log(
    JSON.stringify({
      status: result.receipt.status,
      receipt: relativePath(result.receiptPath),
      reads: result.receipt.reads,
      uploadScenarioCount: result.receipt.uploads.length,
      findings: result.receipt.findings,
      memoryGate: result.receipt.memory.gate,
      cleanup: result.receipt.isolation,
    }),
  );
  process.exitCode = loadReceiptExitCode(result.receipt);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(
      JSON.stringify({
        status: "failed",
        error: redactKnownSecrets(
          error instanceof Error ? error.message : "load harness failed",
          [],
        ),
      }),
    );
    process.exitCode = 1;
  });
}
