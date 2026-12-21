import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { chmod, mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, relative, resolve, sep } from "node:path";
import { finished } from "node:stream/promises";
import { fileURLToPath } from "node:url";

import { evaluatePlaywrightRun } from "./browser-gate.mjs";
import {
  buildChildEnvironment,
  CLOUD_CREDENTIAL_VARIABLES,
  loadLocalConfig,
  validateBootstrapSecret,
} from "./local-config.mjs";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const browserRunsRoot = resolve(repositoryRoot, ".state/browser-runs");
const wranglerEntrypoint = resolve(repositoryRoot, "node_modules/wrangler/bin/wrangler.js");
const requestedArguments = process.argv.slice(2);
const browserProjects = requestedArguments
  .filter((argument) => argument.startsWith("--project="))
  .map((argument) => argument.slice("--project=".length));
const testFilters = requestedArguments.filter(
  (argument) => argument.startsWith("--grep=") || argument.startsWith("--grep-invert="),
);
const supportedProjects = new Set(["chromium", "firefox", "webkit"]);
if (
  requestedArguments.some(
    (argument) =>
      argument !== "--security" &&
      !argument.startsWith("--project=") &&
      !argument.startsWith("--grep=") &&
      !argument.startsWith("--grep-invert="),
  ) ||
  browserProjects.some((project) => !supportedProjects.has(project)) ||
  (requestedArguments.includes("--security") && requestedArguments.length > 1)
) {
  throw new Error(
    "usage: node scripts/test-browser.mjs [--security | --project=<chromium|firefox|webkit>... [--grep=<pattern>]]",
  );
}
const securitySuite = requestedArguments.includes("--security");
const effectiveBrowserProjects = securitySuite
  ? ["chromium"]
  : browserProjects.length > 0
    ? browserProjects
    : ["chromium", "webkit"];
const workerReadyTimeoutMs = 90_000;
const gracefulStopTimeoutMs = 10_000;
const forceStopTimeoutMs = 5_000;
const logTailLimit = 512 * 1024;
const redactionMarker = "[redacted]";

function relativePath(target) {
  return relative(repositoryRoot, target).split(sep).join("/") || ".";
}

function redactText(value, secret) {
  return secret.length === 0 ? String(value) : String(value).replaceAll(secret, redactionMarker);
}

function appendTail(previous, addition) {
  const combined = previous + addition;
  return combined.length > logTailLimit ? combined.slice(-logTailLimit) : combined;
}

function safeLogBoundary(text, secret) {
  if (secret.length < 8) {
    return text.length;
  }

  let boundary = Math.max(0, text.length - secret.length + 1);
  const firstPossibleStart = Math.max(0, boundary - secret.length + 1);
  for (let index = firstPossibleStart; index < boundary; index += 1) {
    if (text.startsWith(secret, index) && index + secret.length > boundary) {
      boundary = index;
      break;
    }
  }
  return boundary;
}

async function captureRedactedLog(readable, logPath, secret) {
  const output = createWriteStream(logPath, { flags: "wx", mode: 0o600 });
  let pending = "";
  let tail = "";
  let streamError = null;

  try {
    for await (const chunk of readable) {
      const text = pending + Buffer.from(chunk).toString("utf8");
      const boundary = safeLogBoundary(text, secret);
      const emitted = redactText(text.slice(0, boundary), secret);
      pending = text.slice(boundary);
      tail = appendTail(tail, emitted);
      if (emitted.length > 0 && !output.write(emitted)) {
        await once(output, "drain");
      }
    }
  } catch (error) {
    streamError = error;
  }

  const finalText = redactText(pending, secret);
  tail = appendTail(tail, finalText);
  output.end(finalText);
  try {
    await finished(output);
    if (process.platform !== "win32") {
      await chmod(logPath, 0o600);
    }
  } catch (error) {
    streamError ??= error;
  }

  return {
    tail,
    errorCode: streamError?.code ?? (streamError === null ? null : "LOG_CAPTURE_FAILED"),
  };
}

async function ensurePrivateDirectory(directoryPath) {
  await mkdir(directoryPath, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    await chmod(directoryPath, 0o700);
  }
}

async function writePrivateFile(filePath, contents) {
  await writeFile(filePath, contents, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  if (process.platform !== "win32") {
    await chmod(filePath, 0o600);
  }
}

async function assertMode(path, expectedMode) {
  if (process.platform === "win32") {
    return;
  }
  const actualMode = (await stat(path)).mode & 0o777;
  if (actualMode !== expectedMode) {
    throw new Error(`Private mode check failed for ${relativePath(path)}`);
  }
}

async function createRunDirectory() {
  await ensurePrivateDirectory(browserRunsRoot);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const runId = `${Date.now().toString(36)}-${randomBytes(8).toString("hex")}`;
    const runRoot = resolve(browserRunsRoot, runId);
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
  throw new Error("Could not allocate a unique browser run directory");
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

function childEnvironment(overrides = {}) {
  const source = { ...process.env };
  delete source.MAVEN_BROWSER_BOOTSTRAP_SECRET;
  delete source.MAVEN_BROWSER_BASE_URL;
  delete source.PLAYWRIGHT_OUTPUT_DIR;
  Object.assign(source, overrides);
  delete source.BOOTSTRAP_SECRET;
  delete source.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV;

  const environment = buildChildEnvironment(source);
  const leakedCredentialNames = CLOUD_CREDENTIAL_VARIABLES.filter((name) =>
    Object.hasOwn(environment, name),
  );
  if (leakedCredentialNames.length > 0) {
    throw new Error("Cloud credentials were not removed from a child environment");
  }
  return environment;
}

async function runCapturedCommand(commands, options, secret) {
  const record = {
    name: options.name,
    exitCode: null,
    signal: null,
    success: false,
    durationMs: null,
  };
  commands.push(record);
  const startedAt = Date.now();
  let child;
  try {
    child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.environment,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (error) {
    record.launchError = error?.code ?? "SPAWN_FAILED";
    record.durationMs = Date.now() - startedAt;
    return { record, stdout: "", stderr: "" };
  }

  let launchError = null;
  child.once("error", (error) => {
    launchError = error?.code ?? "SPAWN_FAILED";
  });
  const stdoutLog = resolve(options.logsDirectory, `${options.logName}.stdout.log`);
  const stderrLog = resolve(options.logsDirectory, `${options.logName}.stderr.log`);
  const stdoutCapture = captureRedactedLog(child.stdout, stdoutLog, secret);
  const stderrCapture = captureRedactedLog(child.stderr, stderrLog, secret);
  const closed = await new Promise((resolvePromise) => {
    child.once("close", (exitCode, signal) => resolvePromise({ exitCode, signal }));
  });
  const [stdout, stderr] = await Promise.all([stdoutCapture, stderrCapture]);

  record.exitCode = closed.exitCode;
  record.signal = closed.signal;
  record.durationMs = Date.now() - startedAt;
  record.success = closed.exitCode === 0 && closed.signal === null && launchError === null;
  if (launchError !== null) {
    record.launchError = launchError;
  }
  if (stdout.errorCode !== null || stderr.errorCode !== null) {
    record.logCaptureError = stdout.errorCode ?? stderr.errorCode;
    record.success = false;
  }
  return { record, stdout: stdout.tail, stderr: stderr.tail };
}

function requireCommandSuccess(result) {
  if (!result.record.success) {
    const status = result.record.signal ?? result.record.exitCode ?? result.record.launchError;
    throw new Error(`${result.record.name} failed (${status ?? "unknown exit"})`);
  }
}

function firstOutputLine(result) {
  const output = `${result.stdout}\n${result.stderr}`;
  return (
    output
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? null
  );
}

function createRunConfig(baseConfig, origin, resourceSuffix) {
  const config = structuredClone(baseConfig);
  delete config.$schema;

  if (typeof config.main !== "string" || typeof config.assets?.directory !== "string") {
    throw new Error("Local Wrangler config is missing the Worker or assets path");
  }
  config.name = `maven-browser-${resourceSuffix}`;
  config.main = resolve(repositoryRoot, config.main);
  config.assets = {
    ...config.assets,
    directory: resolve(repositoryRoot, config.assets.directory),
  };
  const browserOrigin = new URL(origin);
  const servicePort = Number(browserOrigin.port);
  config.vars = {
    ...config.vars,
    ENVIRONMENT: "local",
    APP_ORIGIN: origin,
    CORS_ALLOWED_ORIGINS: `http://localhost:${servicePort}`,
  };

  const d1Bindings = Array.isArray(config.d1_databases) ? config.d1_databases : [];
  let databaseFound = false;
  config.d1_databases = d1Bindings.map((binding) => {
    if (binding?.binding === "DB") {
      if (databaseFound) {
        throw new Error("Local Wrangler config contains duplicate DB bindings");
      }
      databaseFound = true;
      return {
        ...binding,
        database_name: `maven-browser-${resourceSuffix}`,
        database_id: randomUUID(),
        migrations_dir: resolve(repositoryRoot, binding.migrations_dir ?? "migrations"),
      };
    }
    if (typeof binding?.migrations_dir === "string") {
      return { ...binding, migrations_dir: resolve(repositoryRoot, binding.migrations_dir) };
    }
    return binding;
  });
  if (!databaseFound) {
    throw new Error("Local Wrangler config has no DB binding");
  }

  const r2Bindings = Array.isArray(config.r2_buckets) ? config.r2_buckets : [];
  let bucketFound = false;
  config.r2_buckets = r2Bindings.map((binding) => {
    if (binding?.binding === "R2_ARTIFACTS") {
      if (bucketFound) {
        throw new Error("Local Wrangler config contains duplicate R2_ARTIFACTS bindings");
      }
      bucketFound = true;
      return { ...binding, bucket_name: `maven-browser-${resourceSuffix}` };
    }
    return binding;
  });
  if (!bucketFound) {
    throw new Error("Local Wrangler config has no R2_ARTIFACTS binding");
  }
  return config;
}

async function waitForHealth(worker, origin) {
  const deadline = Date.now() + workerReadyTimeoutMs;
  while (Date.now() < deadline) {
    if (worker.closeResult !== null) {
      throw new Error(
        `Wrangler dev exited before /healthz (${worker.closeResult.signal ?? worker.closeResult.exitCode})`,
      );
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
      // Wrangler can refuse loopback requests while workerd is starting.
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
  }
  worker.record.healthCheck = "timed_out";
  throw new Error("Wrangler dev did not become healthy before the startup deadline");
}

function startWorker(commands, options, secret) {
  const commandRecord = {
    name: options.commandName,
    exitCode: null,
    signal: null,
    success: false,
    durationMs: null,
    healthCheck: "pending",
    stopSignal: null,
    forceStopSignal: null,
    portReleased: null,
  };
  commands.push(commandRecord);
  const startedAt = Date.now();
  const args = [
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
  ];

  let child;
  try {
    child = spawn(process.execPath, args, {
      cwd: repositoryRoot,
      env: childEnvironment(),
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (error) {
    commandRecord.launchError = error?.code ?? "SPAWN_FAILED";
    commandRecord.durationMs = Date.now() - startedAt;
    throw new Error("Could not start the isolated Wrangler dev process");
  }

  const stdoutLog = resolve(options.logsDirectory, "wrangler-dev.stdout.log");
  const stderrLog = resolve(options.logsDirectory, "wrangler-dev.stderr.log");
  const stdoutCapture = captureRedactedLog(child.stdout, stdoutLog, secret);
  const stderrCapture = captureRedactedLog(child.stderr, stderrLog, secret);
  child.once("error", (error) => {
    commandRecord.launchError = error?.code ?? "SPAWN_FAILED";
  });
  const worker = {
    child,
    record: commandRecord,
    closeResult: null,
    logs: null,
    closePromise: null,
  };
  worker.closePromise = new Promise((resolvePromise) => {
    child.once("close", (exitCode, signal) => {
      worker.closeResult = { exitCode, signal };
      commandRecord.exitCode = exitCode;
      commandRecord.signal = signal;
      commandRecord.durationMs = Date.now() - startedAt;
      resolvePromise(worker.closeResult);
    });
  });
  worker.logs = Promise.all([stdoutCapture, stderrCapture]).then(([stdout, stderr]) => {
    commandRecord.logCaptureError = stdout.errorCode ?? stderr.errorCode;
    return { stdout, stderr };
  });
  return worker;
}

function signalOwnedWorker(worker, signal) {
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
  const timeout = new Promise((resolvePromise) => {
    timer = setTimeout(() => resolvePromise(false), timeoutMs);
  });
  const closed = worker.closePromise.then(() => true);
  const result = await Promise.race([closed, timeout]);
  clearTimeout(timer);
  return result;
}

async function portIsReleased(origin) {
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

async function waitForPortRelease(origin, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await portIsReleased(origin)) {
      return true;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  }
  return portIsReleased(origin);
}

async function stopWorker(worker, origin) {
  if (worker === null) {
    return;
  }

  const wasRunningAtStop = worker.closeResult === null;
  if (worker.closeResult === null) {
    if (signalOwnedWorker(worker, "SIGINT")) {
      worker.record.stopSignal = "SIGINT";
    }
    if (!(await waitForClose(worker, gracefulStopTimeoutMs))) {
      worker.record.forceStopSignal = "SIGTERM";
      if (process.platform !== "win32" && worker.child.pid !== undefined) {
        try {
          process.kill(-worker.child.pid, "SIGTERM");
        } catch {
          signalOwnedWorker(worker, "SIGTERM");
        }
      } else {
        signalOwnedWorker(worker, "SIGTERM");
      }
      if (!(await waitForClose(worker, forceStopTimeoutMs))) {
        worker.record.forceStopSignal = "SIGKILL";
        if (process.platform !== "win32" && worker.child.pid !== undefined) {
          try {
            process.kill(-worker.child.pid, "SIGKILL");
          } catch {
            signalOwnedWorker(worker, "SIGKILL");
          }
        } else {
          signalOwnedWorker(worker, "SIGKILL");
        }
        await waitForClose(worker, forceStopTimeoutMs);
      }
    }
  }

  let released = await waitForPortRelease(origin, 2_000);
  if (!released && process.platform !== "win32" && worker.child.pid !== undefined) {
    worker.record.forceStopSignal ??= "SIGTERM";
    try {
      process.kill(-worker.child.pid, "SIGTERM");
    } catch {
      signalOwnedWorker(worker, "SIGTERM");
    }
    released = await waitForPortRelease(origin, 2_000);
    if (!released) {
      worker.record.forceStopSignal = "SIGKILL";
      try {
        process.kill(-worker.child.pid, "SIGKILL");
      } catch {
        signalOwnedWorker(worker, "SIGKILL");
      }
      released = await waitForPortRelease(origin, 2_000);
    }
  }
  worker.record.portReleased = released;
  await worker.logs;
  const expectedSignal = worker.record.stopSignal ?? worker.record.forceStopSignal;
  const expectedExit = worker.record.exitCode === 0 || worker.record.exitCode === 130;
  const expectedSignalExit = expectedSignal !== null && worker.record.signal === expectedSignal;
  worker.record.success =
    wasRunningAtStop &&
    worker.record.healthCheck === "passed" &&
    worker.record.portReleased === true &&
    (expectedExit || expectedSignalExit) &&
    worker.record.forceStopSignal === null;
}

async function listFiles(directoryPath) {
  let entries;
  try {
    entries = await readdir(directoryPath, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") {
      return [];
    }
    throw error;
  }

  const files = [];
  for (const entry of entries) {
    const entryPath = resolve(directoryPath, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listFiles(entryPath)));
    } else if (entry.isFile()) {
      files.push(entryPath);
    }
  }
  return files;
}

async function redactArtifacts(directoryPath, secret) {
  const textExtensions = new Set([
    ".csv",
    ".html",
    ".json",
    ".jsonl",
    ".log",
    ".md",
    ".txt",
    ".xml",
  ]);
  let redactedCount = 0;
  for (const filePath of await listFiles(directoryPath)) {
    const filename = filePath.slice(filePath.lastIndexOf(sep) + 1);
    if (
      filename === "error-context.md" ||
      /\.(?:png|jpe?g|webm)$/iu.test(filename) ||
      /trace.*\.zip$/iu.test(filename)
    ) {
      await unlink(filePath);
      redactedCount += 1;
      continue;
    }

    const contents = await readFile(filePath);
    if (!contents.includes(Buffer.from(secret, "utf8"))) {
      continue;
    }

    const dot = filePath.lastIndexOf(".");
    const extension = dot < 0 ? "" : filePath.slice(dot).toLowerCase();
    if (textExtensions.has(extension)) {
      const redacted = contents.toString("utf8").replaceAll(secret, redactionMarker);
      await writeFile(filePath, redacted, { encoding: "utf8", mode: 0o600 });
      if (process.platform !== "win32") {
        await chmod(filePath, 0o600);
      }
    } else {
      await unlink(filePath);
    }
    redactedCount += 1;
  }
  return redactedCount;
}

async function containsSecretArtifact(directoryPath, secret) {
  const secretBytes = Buffer.from(secret, "utf8");
  const matches = [];
  for (const filePath of await listFiles(directoryPath)) {
    if ((await readFile(filePath)).includes(secretBytes)) {
      matches.push(filePath);
    }
  }
  return matches;
}

function summarizeCommands(commands) {
  return commands.map((command) => ({
    name: command.name,
    exitCode: command.exitCode,
    signal: command.signal,
    success: command.success,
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
    ...(command.launchError === undefined ? {} : { launchError: command.launchError }),
    ...(command.logCaptureError === null || command.logCaptureError === undefined
      ? {}
      : { logCaptureError: command.logCaptureError }),
  }));
}

async function main() {
  let runId = null;
  let runRoot = null;
  let reportsDirectory = null;
  let logsDirectory = null;
  let configPath = null;
  let persistencePath = null;
  let origin = null;
  let port = null;
  let secret = "";
  let worker = null;
  let failure = null;
  let sanitizedArtifacts = 0;
  const privateModes = {
    runRoot: null,
    config: null,
    devVars: null,
  };
  const commands = [];
  const versions = {
    node: process.version,
    pnpm: null,
    wrangler: null,
    playwright: null,
  };
  let tests = {
    total: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    flaky: 0,
    timedOut: 0,
    interrupted: 0,
    runnerErrors: 0,
    failuresTotal: 0,
  };

  try {
    ({ runId, runRoot } = await createRunDirectory());
    reportsDirectory = resolve(runRoot, "reports");
    logsDirectory = resolve(runRoot, "logs");
    persistencePath = resolve(runRoot, "persist");
    const playwrightOutputPath = resolve(reportsDirectory, "playwright-output");
    const developmentVarsPath = resolve(runRoot, ".dev.vars");
    configPath = resolve(runRoot, "wrangler.jsonc");
    await Promise.all([
      ensurePrivateDirectory(reportsDirectory),
      ensurePrivateDirectory(logsDirectory),
      ensurePrivateDirectory(persistencePath),
      ensurePrivateDirectory(playwrightOutputPath),
    ]);
    await assertMode(runRoot, 0o700);
    privateModes.runRoot = "0700";

    const localConfig = loadLocalConfig();
    const portValue = await findAvailablePort();
    const inspectorPort = await findAvailablePort();
    port = portValue;
    origin = `http://127.0.0.1:${port}`;
    secret = randomBytes(32).toString("base64url");
    if (!validateBootstrapSecret(secret)) {
      throw new Error("Generated bootstrap secret did not pass local validation");
    }
    await writePrivateFile(developmentVarsPath, `BOOTSTRAP_SECRET=${secret}\n`);
    await assertMode(developmentVarsPath, 0o600);
    privateModes.devVars = "0600";

    const resourceSuffix = randomBytes(10).toString("hex");
    const generatedConfig = createRunConfig(localConfig, origin, resourceSuffix);
    await writePrivateFile(configPath, `${JSON.stringify(generatedConfig, null, 2)}\n`);
    await assertMode(configPath, 0o600);
    privateModes.config = "0600";

    const versionEnvironment = childEnvironment();
    const pnpmVersion = await runCapturedCommand(
      commands,
      {
        name: "pnpm --version",
        command: "pnpm",
        args: ["--version"],
        cwd: repositoryRoot,
        environment: versionEnvironment,
        logsDirectory,
        logName: "pnpm-version",
      },
      secret,
    );
    requireCommandSuccess(pnpmVersion);
    versions.pnpm = firstOutputLine(pnpmVersion);

    const wranglerVersion = await runCapturedCommand(
      commands,
      {
        name: "pnpm exec wrangler --version",
        command: "pnpm",
        args: ["exec", "wrangler", "--version"],
        cwd: repositoryRoot,
        environment: versionEnvironment,
        logsDirectory,
        logName: "wrangler-version",
      },
      secret,
    );
    requireCommandSuccess(wranglerVersion);
    versions.wrangler = firstOutputLine(wranglerVersion);

    const playwrightVersion = await runCapturedCommand(
      commands,
      {
        name: "pnpm exec playwright --version",
        command: "pnpm",
        args: ["exec", "playwright", "--version"],
        cwd: repositoryRoot,
        environment: versionEnvironment,
        logsDirectory,
        logName: "playwright-version",
      },
      secret,
    );
    requireCommandSuccess(playwrightVersion);
    versions.playwright = firstOutputLine(playwrightVersion);

    const build = await runCapturedCommand(
      commands,
      {
        name: "pnpm build:web",
        command: "pnpm",
        args: ["build:web"],
        cwd: repositoryRoot,
        environment: versionEnvironment,
        logsDirectory,
        logName: "build-web",
      },
      secret,
    );
    requireCommandSuccess(build);

    const databaseBinding = generatedConfig.d1_databases.find(
      (binding) => binding?.binding === "DB",
    );
    const migration = await runCapturedCommand(
      commands,
      {
        name: `wrangler d1 migrations apply ${databaseBinding.database_name} --local --config ${relativePath(configPath)} --persist-to ${relativePath(persistencePath)}`,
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
        cwd: repositoryRoot,
        environment: childEnvironment(),
        logsDirectory,
        logName: "d1-migrations",
      },
      secret,
    );
    requireCommandSuccess(migration);

    worker = startWorker(
      commands,
      {
        commandName: `wrangler dev --local --ip 127.0.0.1 --port ${port} --config ${relativePath(configPath)} --persist-to ${relativePath(persistencePath)}`,
        configPath,
        devVarsPath: developmentVarsPath,
        inspectorPort,
        logsDirectory,
        persistencePath,
        port,
      },
      secret,
    );
    await waitForHealth(worker, origin);

    const playwrightEnvironment = childEnvironment({
      BROWSER_TEST_BOOTSTRAP_SECRET: secret,
      BROWSER_TEST_ORIGIN: origin,
      BROWSER_TEST_RUN_DIR: runRoot,
      MAVEN_BROWSER_BASE_URL: origin,
      MAVEN_BROWSER_BOOTSTRAP_SECRET: secret,
      PLAYWRIGHT_NO_COPY_PROMPT: "1",
      PLAYWRIGHT_OUTPUT_DIR: playwrightOutputPath,
    });
    const playwrightArguments = [
      "exec",
      "playwright",
      "test",
      "--config",
      "tests/browser/playwright.config.ts",
      ...(securitySuite
        ? ["--project=chromium", "tests/browser/security.spec.ts"]
        : effectiveBrowserProjects.map((project) => `--project=${project}`)),
      ...testFilters,
    ];
    const playwright = await runCapturedCommand(
      commands,
      {
        name: `pnpm ${playwrightArguments.join(" ")}`,
        command: "pnpm",
        args: playwrightArguments,
        cwd: repositoryRoot,
        environment: playwrightEnvironment,
        logsDirectory,
        logName: "playwright-test",
      },
      secret,
    );
    const gate = evaluatePlaywrightRun({
      stdout: playwright.stdout,
      stderr: playwright.stderr,
      exitCode: playwright.record.exitCode,
      signal: playwright.record.signal,
    });
    tests = gate.counts;
    if (!playwright.record.success || !gate.gatePassed) {
      const detail = gate.reasons.length > 0 ? `: ${gate.reasons.join("; ")}` : "";
      throw new Error(`Playwright browser gate failed${detail}`);
    }
  } catch (error) {
    failure = redactText(error instanceof Error ? error.message : "Browser harness failed", secret);
  } finally {
    if (worker !== null && origin !== null) {
      try {
        await stopWorker(worker, origin);
      } catch (error) {
        failure ??= redactText(
          error instanceof Error ? error.message : "Could not stop the isolated Wrangler process",
          secret,
        );
        worker.record.success = false;
      }
    }

    if (runRoot !== null && reportsDirectory !== null && logsDirectory !== null) {
      try {
        sanitizedArtifacts =
          (await redactArtifacts(logsDirectory, secret)) +
          (await redactArtifacts(reportsDirectory, secret));
        const residualSecretArtifacts = [
          ...(await containsSecretArtifact(logsDirectory, secret)),
          ...(await containsSecretArtifact(reportsDirectory, secret)),
        ];
        let secretArtifactFree = true;
        for (const artifactPath of residualSecretArtifacts) {
          try {
            await unlink(artifactPath);
          } catch {
            secretArtifactFree = false;
          }
        }
        if (
          (await containsSecretArtifact(logsDirectory, secret)).length > 0 ||
          (await containsSecretArtifact(reportsDirectory, secret)).length > 0
        ) {
          secretArtifactFree = false;
        }
        if (!secretArtifactFree) {
          failure ??= "Could not remove a bootstrap secret from a log or report artifact";
        }
        await assertMode(runRoot, 0o700);
        if (configPath !== null) {
          await assertMode(configPath, 0o600);
        }
        const commandFailures = commands.filter((command) => !command.success).length;
        const status =
          failure === null && commandFailures === 0 && tests.failuresTotal === 0
            ? "passed"
            : "failed";
        const receipt = {
          schemaVersion: 1,
          runId,
          status,
          versions,
          commands: summarizeCommands(commands),
          tests,
          browser: {
            project: effectiveBrowserProjects.join(","),
            suite: securitySuite ? "security" : testFilters.length > 0 ? "targeted" : "full",
            workers: 1,
            screenshots: "off",
            video: "off",
            traces: "off",
            errorContextAttachments: "removed",
          },
          worker: {
            origin,
            port,
            healthCheck: worker?.record.healthCheck ?? "not_started",
            stopSignal: worker?.record.stopSignal ?? null,
            forceStopSignal: worker?.record.forceStopSignal ?? null,
            portReleased: worker?.record.portReleased ?? null,
          },
          files: {
            runRoot: relativePath(runRoot),
            logs: relativePath(logsDirectory),
            reports: relativePath(reportsDirectory),
            config: configPath === null ? null : relativePath(configPath),
            persistence: persistencePath === null ? null : relativePath(persistencePath),
            playwrightOutput:
              runRoot === null
                ? null
                : relativePath(resolve(reportsDirectory, "playwright-output")),
            privateModes,
            sanitizedArtifacts,
            bootstrapSecretInLogsOrReports: !secretArtifactFree,
          },
          ...(failure === null ? {} : { failure: redactText(failure, secret) }),
        };
        if (secretArtifactFree) {
          const receiptPath = resolve(reportsDirectory, "receipt.json");
          const receiptContents = redactText(`${JSON.stringify(receipt, null, 2)}\n`, secret);
          await writePrivateFile(receiptPath, receiptContents);
          await assertMode(receiptPath, 0o600);
          console.log(
            redactText(
              JSON.stringify({
                status: receipt.status,
                runId,
                versions,
                commands: receipt.commands.map(({ name, exitCode, signal, success }) => ({
                  name,
                  exitCode,
                  signal,
                  success,
                })),
                tests,
                receipt: relativePath(receiptPath),
              }),
              secret,
            ),
          );
        } else {
          console.error(
            JSON.stringify({
              status: "failed",
              runId,
              error: "A sensitive report artifact could not be removed",
              logs: relativePath(logsDirectory),
            }),
          );
        }
        if (receipt.status !== "passed") {
          process.exitCode = 1;
        }
      } catch (error) {
        const message = redactText(
          error instanceof Error ? error.message : "Could not write browser harness receipt",
          secret,
        );
        console.error(JSON.stringify({ status: "failed", runId, error: message }));
        process.exitCode = 1;
      }
    } else {
      console.error(
        JSON.stringify({
          status: "failed",
          error: redactText(failure ?? "Could not create private browser run state", secret),
        }),
      );
      process.exitCode = 1;
    }
  }
}

await main();
