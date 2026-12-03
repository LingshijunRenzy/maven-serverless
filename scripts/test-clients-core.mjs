import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmod, cp, mkdir, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { createServer as createNetServer } from "node:net";
import { basename, dirname, relative, resolve } from "node:path";

import * as openpgp from "openpgp";

import { buildChildEnvironment, validateBootstrapSecret } from "./local-config.mjs";

export const repositoryRoot = resolve(import.meta.dirname, "..");
export const MAVEN_DEPLOY_PLUGIN = "org.apache.maven.plugins:maven-deploy-plugin:3.2.0";
export const MAVEN_DEPENDENCY_PLUGIN = "org.apache.maven.plugins:maven-dependency-plugin:3.11.0";
export const MAVEN_GPG_PLUGIN = "org.apache.maven.plugins:maven-gpg-plugin:3.2.8";
export const MavenServerId = "it-repository";

const stateRoot = resolve(repositoryRoot, ".state");
const clientRunsRoot = resolve(stateRoot, "client-runs");
export const gradleWrapperToolCachePath = resolve(stateRoot, "tool-cache/gradle-9.8.2");
const fixtureRoot = resolve(repositoryRoot, "tests/fixtures");
const publisherPom = resolve(fixtureRoot, "maven/publisher/pom.xml");
const consumerPom = resolve(fixtureRoot, "maven/consumer/pom.xml");
const workerEntry = resolve(repositoryRoot, "src/index.tsx");
const clientAssets = resolve(repositoryRoot, "dist/client");
const migrationsDirectory = resolve(repositoryRoot, "migrations");

export function assertCondition(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

export function sha256Bytes(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function sha256File(file) {
  return sha256Bytes(await readFile(file));
}

export function stableJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function groupIdToPath(groupId) {
  return groupId.split(".");
}

export function mavenFileName(artifactId, version, classifier = null, extension) {
  const suffix = classifier === null || classifier === "" ? "" : `-${classifier}`;
  return `${artifactId}-${version}${suffix}.${extension}`;
}

export function mavenPath(groupPath, artifactId, version, fileName) {
  return [...groupPath, artifactId, version, fileName].join("/");
}

function quoteSql(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function randomTokenMaterial() {
  const tokenId = `t_${randomBytes(12).toString("base64url")}`;
  const secret = randomBytes(32).toString("base64url");
  const secretHash = createHash("sha256").update(`${tokenId}\0${secret}`, "utf8").digest("hex");
  return { tokenId, secret, secretHash };
}

function basicAuthorization(credential) {
  return `Basic ${Buffer.from(`${credential.tokenId}:${credential.secret}`, "utf8").toString(
    "base64",
  )}`;
}

async function freePort() {
  const server = createNetServer();
  await new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolvePromise);
  });
  const address = server.address();
  await new Promise((resolvePromise, reject) =>
    server.close((error) => {
      if (error) {
        reject(error);
      } else {
        resolvePromise();
      }
    }),
  );
  assertCondition(address !== null && typeof address === "object", "Could not allocate a TCP port");
  return address.port;
}

async function uniquePorts(count) {
  const ports = new Set();
  while (ports.size < count) {
    ports.add(await freePort());
  }
  return [...ports];
}

async function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return true;
  }
  return await new Promise((resolvePromise) => {
    const timeout = setTimeout(() => resolvePromise(false), timeoutMs);
    child.once("exit", () => {
      clearTimeout(timeout);
      resolvePromise(true);
    });
  });
}

async function terminateGroup(child) {
  if (child === null || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  if (process.platform !== "win32" && child.pid !== undefined) {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      child.kill("SIGTERM");
    }
  } else {
    child.kill("SIGTERM");
  }
  if (!(await waitForExit(child, 4_000))) {
    if (process.platform !== "win32" && child.pid !== undefined) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    } else {
      child.kill("SIGKILL");
    }
    await waitForExit(child, 2_000);
  }
}

function redact(value, secrets) {
  let redacted = String(value);
  for (const secret of secrets) {
    if (secret.length >= 8) {
      redacted = redacted.replaceAll(secret, "[redacted]");
    }
  }
  return redacted;
}

async function writePrivateFile(file, contents) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, contents, { encoding: "utf8", mode: 0o600 });
  await chmod(file, 0o600);
}

async function runCaptured(command, args, options) {
  const startedAt = Date.now();
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const result = await new Promise((resolvePromise, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      resolvePromise({ code, signal });
    });
  });
  const output = {
    ...result,
    stdout: redact(stdout, options.secrets),
    stderr: redact(stderr, options.secrets),
    durationMs: Date.now() - startedAt,
  };
  if (options.logFile !== undefined) {
    const combined = [
      `command: ${[command, ...args].join(" ")}`,
      `cwd: ${options.cwd}`,
      `exit: ${result.code ?? result.signal}`,
      "--- stdout ---",
      output.stdout,
      "--- stderr ---",
      output.stderr,
    ].join("\n");
    await writeFile(options.logFile, combined, { encoding: "utf8", mode: 0o600 });
  }
  return output;
}

function selectRequestHeaders(headers) {
  const selected = {};
  for (const name of ["content-length", "content-type", "transfer-encoding"]) {
    const value = headers[name];
    if (value !== undefined) {
      selected[name] = Array.isArray(value) ? value.join(", ") : String(value);
    }
  }
  return selected;
}

function selectResponseHeaders(headers) {
  const selected = {};
  for (const name of [
    "cache-control",
    "content-encoding",
    "content-length",
    "content-type",
    "etag",
    "last-modified",
    "www-authenticate",
    "x-content-type-options",
    "x-request-id",
  ]) {
    const value = headers[name];
    if (value !== undefined) {
      selected[name] = Array.isArray(value) ? value.join(", ") : String(value);
    }
  }
  return selected;
}

async function createAccessRecorder(workerPort) {
  const records = [];
  let currentLabel = "unlabeled";
  const server = createHttpServer((request, response) => {
    const label = currentLabel;
    const startedAt = Date.now();
    const requestHash = createHash("sha256");
    let requestBytes = 0;
    let recorded = false;

    request.on("data", (chunk) => {
      requestBytes += chunk.length;
      requestHash.update(chunk);
    });

    const headers = { ...request.headers, host: `127.0.0.1:${workerPort}` };
    delete headers.connection;
    const upstream = httpRequest(
      {
        host: "127.0.0.1",
        port: workerPort,
        method: request.method,
        path: request.url,
        headers,
      },
      (upstreamResponse) => {
        response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
        const responseHash = createHash("sha256");
        let responseBytes = 0;
        upstreamResponse.on("data", (chunk) => {
          responseBytes += chunk.length;
          responseHash.update(chunk);
        });
        upstreamResponse.pipe(response);
        upstreamResponse.once("end", () => {
          if (recorded) {
            return;
          }
          recorded = true;
          records.push({
            sequence: records.length + 1,
            label,
            method: request.method ?? "UNKNOWN",
            path: request.url ?? "/",
            status: upstreamResponse.statusCode ?? 502,
            durationMs: Date.now() - startedAt,
            requestBytes,
            requestSha256: requestBytes === 0 ? null : requestHash.digest("hex"),
            responseBytes,
            responseSha256: responseBytes === 0 ? null : responseHash.digest("hex"),
            requestHeaders: selectRequestHeaders(request.headers),
            responseHeaders: selectResponseHeaders(upstreamResponse.headers),
          });
        });
      },
    );
    upstream.once("error", (error) => {
      if (recorded) {
        return;
      }
      recorded = true;
      records.push({
        sequence: records.length + 1,
        label,
        method: request.method ?? "UNKNOWN",
        path: request.url ?? "/",
        status: 502,
        durationMs: Date.now() - startedAt,
        requestBytes,
        requestSha256: requestBytes === 0 ? null : requestHash.digest("hex"),
        responseBytes: 0,
        responseSha256: null,
        upstreamError: error.message,
        requestHeaders: selectRequestHeaders(request.headers),
        responseHeaders: {},
      });
      if (!response.headersSent) {
        response.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
      }
      response.end("recording proxy upstream failure\n");
    });
    request.pipe(upstream);
  });
  await new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolvePromise);
  });
  const address = server.address();
  assertCondition(
    address !== null && typeof address === "object",
    "Access recorder did not bind a TCP port",
  );
  return {
    origin: `http://127.0.0.1:${address.port}`,
    records,
    setLabel(label) {
      currentLabel = label;
    },
    async withLabel(label, callback) {
      const previous = currentLabel;
      currentLabel = label;
      try {
        return await callback();
      } finally {
        currentLabel = previous;
      }
    },
    async close() {
      await new Promise((resolvePromise, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
          } else {
            resolvePromise();
          }
        });
      });
    },
  };
}

function seedSql(configuration, now) {
  const statements = [`INSERT INTO install_state (id, initialized_at) VALUES (1, ${now});`];
  for (const repository of configuration.repositories) {
    statements.push(`
      INSERT INTO repositories (
        id, slug, display_name, visibility, version_policy, allow_redeploy,
        status, revision, created_at, updated_at
      ) VALUES (
        ${quoteSql(repository.id)}, ${quoteSql(repository.slug)},
        ${quoteSql(repository.displayName)}, 'private',
        ${quoteSql(repository.versionPolicy)}, ${repository.allowRedeploy ? 1 : 0},
        'active', 1, ${now}, ${now}
      );
      INSERT INTO directories (
        repository_id, path, parent_path, name, created_at
      ) VALUES (${quoteSql(repository.id)}, '', NULL, '', ${now});
    `);
  }

  for (const credential of Object.values(configuration.credentials)) {
    statements.push(`
      INSERT INTO tokens (
        id, label, secret_hash, role, expires_at, revoked_at, created_at
      ) VALUES (
        ${quoteSql(credential.tokenId)}, ${quoteSql(credential.label)},
        ${quoteSql(credential.secretHash)}, 'service',
        ${now + 86_400_000}, NULL, ${now}
      );
    `);
    for (const grant of credential.grants) {
      statements.push(`
        INSERT INTO grants (
          token_id, repository_id, prefix, capability, created_at
        ) VALUES (
          ${quoteSql(credential.tokenId)}, ${quoteSql(grant.repositoryId)},
          ${quoteSql(grant.prefix)}, ${quoteSql(grant.capability)}, ${now}
        );
      `);
    }
  }
  return `${statements.join("\n")}\n`;
}

function generatedWranglerConfig(origin, workerPort) {
  return {
    $schema: resolve(repositoryRoot, "node_modules/wrangler/config-schema.json"),
    name: "maven-serverless-client-harness",
    main: workerEntry,
    compatibility_date: "2026-12-01",
    secrets: {
      required: ["BOOTSTRAP_SECRET"],
    },
    r2_buckets: [
      {
        binding: "R2_ARTIFACTS",
        bucket_name: "maven-client-harness",
      },
    ],
    d1_databases: [
      {
        binding: "DB",
        database_name: "maven-client-harness",
        database_id: "00000000-0000-0000-0000-000000000002",
        migrations_dir: migrationsDirectory,
      },
    ],
    assets: {
      directory: clientAssets,
      binding: "ASSETS",
      run_worker_first: true,
      not_found_handling: "none",
    },
    vars: {
      RUNTIME_CONFIG_VERSION: "1",
      ENVIRONMENT: "local",
      APP_ORIGIN: origin,
      MAX_ARTIFACT_BYTES: "67108864",
      MAX_METADATA_BYTES: "1048576",
      SESSION_TTL_SECONDS: "28800",
      MAX_ACTIVE_SESSIONS_PER_TOKEN: "5",
      MAX_NEW_SESSIONS_PER_TOKEN_WINDOW: "10",
      SESSION_CREATE_WINDOW_SECONDS: "600",
      MAX_REQUEST_BODIES_PER_ISOLATE: "8",
      MAX_METADATA_PREPROCESSING_PER_ISOLATE: "2",
      REQUEST_BODY_READ_DEADLINE_MS: "15000",
      UPLOAD_BYTES_PER_REPOSITORY_WINDOW: "1073741824",
      UPLOAD_BYTES_PER_TOKEN_WINDOW: "536870912",
      UPLOAD_WRITES_PER_REPOSITORY_WINDOW: "200",
      UPLOAD_WRITES_PER_TOKEN_WINDOW: "200",
      UPLOAD_BUDGET_WINDOW_SECONDS: "3600",
      GC_SCHEDULE_SECONDS: "300",
      GC_BATCH_LIMIT: "40",
      GC_CONCURRENCY: "4",
      GC_BACKLOG_LIMIT: "1000",
      CLEANUP_BATCH_LIMIT: "50",
      HARNESS_WORKER_PORT: String(workerPort),
    },
  };
}

function createRunIdentity() {
  const random = randomBytes(12).toString("hex");
  const slugToken = random.slice(0, 10);
  const groupSegment = `r${random.slice(10, 22)}`;
  const groupId = `dev.local.it.${groupSegment}`;
  return {
    random,
    runId: `${new Date().toISOString().replaceAll(/[:.]/gu, "-")}-${random.slice(0, 8)}`,
    groupId,
    groupPath: groupIdToPath(groupId),
    artifactId: `harness-${random.slice(0, 8)}`,
    narrowArtifactId: `narrow-${random.slice(0, 8)}`,
    narrowVersion: "1.0.0",
    releaseSlug: `it-${slugToken}-release`,
    snapshotSlug: `it-${slugToken}-snapshots`,
    releaseVersion: `1.0.${Number.parseInt(random.slice(8, 14), 16)}`,
  };
}

async function workerLogTail(logPath, secrets) {
  try {
    const contents = await readFile(logPath, "utf8");
    return redact(contents.split(/\r?\n/u).slice(-40).join("\n"), secrets);
  } catch {
    return "";
  }
}

export async function startClientHarness(options = {}) {
  const suite = options.suite ?? "client";
  const identity = createRunIdentity();
  const runRoot = resolve(clientRunsRoot, `${identity.runId}-${suite}`);
  const configDirectory = resolve(runRoot, "config");
  const persistencePath = resolve(runRoot, "bindings");
  const logsDirectory = resolve(runRoot, "logs");
  const reportsDirectory = resolve(runRoot, "reports");
  const cachesDirectory = resolve(runRoot, "caches");
  const fixturesDirectory = resolve(runRoot, "fixtures");
  const configPath = resolve(configDirectory, "wrangler.jsonc");
  const developmentVarsPath = resolve(configDirectory, ".dev.vars");
  const seedPath = resolve(configDirectory, "seed.sql");
  const workerLogPath = resolve(logsDirectory, "worker.log");
  const bootstrapSecret = randomBytes(32).toString("base64url");
  const secrets = [bootstrapSecret];
  const childEnvironment = buildChildEnvironment();
  for (const name of [
    "GRADLE_OPTS",
    "GRADLE_RO_DEP_CACHE",
    "GRADLE_USER_HOME",
    "JAVA_TOOL_OPTIONS",
    "MAVEN_ARGS",
    "MAVEN_CONFIG",
    "MAVEN_OPTS",
    "MAVEN_USER_HOME",
    "_JAVA_OPTIONS",
  ]) {
    delete childEnvironment[name];
  }
  let worker = null;
  let recorder = null;
  let workerLog = null;
  const commands = [];

  assertCondition(
    validateBootstrapSecret(bootstrapSecret),
    "Generated bootstrap secret is invalid",
  );
  await mkdir(runRoot, { recursive: true, mode: 0o700 });
  for (const directory of [
    configDirectory,
    persistencePath,
    logsDirectory,
    reportsDirectory,
    cachesDirectory,
    fixturesDirectory,
  ]) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
  }

  const repositories = [
    {
      id: randomUUID(),
      slug: identity.releaseSlug,
      displayName: `Client harness release ${identity.random.slice(0, 6)}`,
      versionPolicy: "release",
      allowRedeploy: false,
    },
    {
      id: randomUUID(),
      slug: identity.snapshotSlug,
      displayName: `Client harness snapshots ${identity.random.slice(0, 6)}`,
      versionPolicy: "snapshot",
      allowRedeploy: true,
    },
  ];
  const releaseRepository = repositories[0];
  const snapshotRepository = repositories[1];
  assertCondition(
    releaseRepository !== undefined && snapshotRepository !== undefined,
    "Repository fixture setup failed",
  );
  const groupPrefix = identity.groupPath.join("/");
  const narrowVersionPrefix = mavenPath(
    identity.groupPath,
    identity.narrowArtifactId,
    identity.narrowVersion,
    "",
  ).replace(/\/$/u, "");
  const publisher = randomTokenMaterial();
  const readOnly = randomTokenMaterial();
  const narrow = randomTokenMaterial();
  const credentials = {
    publisher: {
      ...publisher,
      label: "client harness publisher",
      grants: [
        {
          repositoryId: releaseRepository.id,
          prefix: groupPrefix,
          capability: "read",
        },
        {
          repositoryId: releaseRepository.id,
          prefix: groupPrefix,
          capability: "deploy",
        },
        {
          repositoryId: releaseRepository.id,
          prefix: groupPrefix,
          capability: "delete",
        },
        {
          repositoryId: snapshotRepository.id,
          prefix: groupPrefix,
          capability: "read",
        },
        {
          repositoryId: snapshotRepository.id,
          prefix: groupPrefix,
          capability: "deploy",
        },
      ],
    },
    readOnly: {
      ...readOnly,
      label: "client harness read only",
      grants: [
        {
          repositoryId: releaseRepository.id,
          prefix: groupPrefix,
          capability: "read",
        },
      ],
    },
    narrow: {
      ...narrow,
      label: "client harness narrow deploy",
      grants: [
        {
          repositoryId: releaseRepository.id,
          prefix: groupPrefix,
          capability: "read",
        },
        {
          repositoryId: releaseRepository.id,
          prefix: narrowVersionPrefix,
          capability: "deploy",
        },
      ],
    },
  };
  for (const credential of Object.values(credentials)) {
    secrets.push(credential.secret);
  }

  const [workerPort, inspectorPort] = await uniquePorts(2);
  recorder = await createAccessRecorder(workerPort);
  const recorderOrigin = recorder.origin;
  const configuration = {
    identity,
    repositories,
    credentials,
    workerOrigin: `http://127.0.0.1:${workerPort}`,
    publicOrigin: recorderOrigin,
  };
  const wranglerConfig = generatedWranglerConfig(recorderOrigin, workerPort);
  await writePrivateFile(configPath, stableJson(wranglerConfig));
  await writePrivateFile(developmentVarsPath, `BOOTSTRAP_SECRET=${bootstrapSecret}\n`);
  await writePrivateFile(
    resolve(runRoot, "credentials.json"),
    stableJson({
      repositories: Object.fromEntries(
        repositories.map((repository) => [
          repository.slug,
          { id: repository.id, visibility: "private", versionPolicy: repository.versionPolicy },
        ]),
      ),
      tokens: Object.fromEntries(
        Object.entries(credentials).map(([name, credential]) => [
          name,
          {
            tokenId: credential.tokenId,
            secret: credential.secret,
            role: "service",
            grants: credential.grants,
          },
        ]),
      ),
    }),
  );
  await writePrivateFile(seedPath, seedSql(configuration, Date.now()));
  for (const privatePath of [developmentVarsPath, resolve(runRoot, "credentials.json")]) {
    const metadata = await stat(privatePath);
    assertCondition(
      (metadata.mode & 0o777) === 0o600,
      `Generated secret file ${basename(privatePath)} is not mode 0600`,
    );
  }

  try {
    const webBuild = await runCaptured("pnpm", ["build:web"], {
      cwd: repositoryRoot,
      env: childEnvironment,
      secrets,
      logFile: resolve(logsDirectory, "build-web.log"),
    });
    commands.push({
      name: "build-web",
      command: "pnpm build:web",
      exit: webBuild.code,
      durationMs: webBuild.durationMs,
    });
    assertCondition(webBuild.code === 0, "Web asset build failed");

    const migration = await runCaptured(
      "pnpm",
      [
        "exec",
        "wrangler",
        "d1",
        "migrations",
        "apply",
        "maven-client-harness",
        "--local",
        "--config",
        configPath,
        "--persist-to",
        persistencePath,
      ],
      {
        cwd: repositoryRoot,
        env: childEnvironment,
        secrets,
        logFile: resolve(logsDirectory, "migration.log"),
      },
    );
    commands.push({
      name: "migration",
      command: "wrangler d1 migrations apply maven-client-harness --local",
      exit: migration.code,
      durationMs: migration.durationMs,
    });
    assertCondition(migration.code === 0, `Isolated D1 migration failed\n${migration.stderr}`);

    const seed = await runCaptured(
      "pnpm",
      [
        "exec",
        "wrangler",
        "d1",
        "execute",
        "maven-client-harness",
        "--local",
        "--config",
        configPath,
        "--persist-to",
        persistencePath,
        "--file",
        seedPath,
      ],
      {
        cwd: repositoryRoot,
        env: childEnvironment,
        secrets,
        logFile: resolve(logsDirectory, "seed.log"),
      },
    );
    commands.push({
      name: "seed",
      command: "wrangler d1 execute maven-client-harness --local --file=<run>/seed.sql",
      exit: seed.code,
      durationMs: seed.durationMs,
    });
    assertCondition(seed.code === 0, `Isolated D1 seed failed\n${seed.stderr}`);

    workerLog = await open(workerLogPath, "w", 0o600);
    worker = spawn(
      "pnpm",
      [
        "exec",
        "wrangler",
        "dev",
        "--config",
        configPath,
        "--local",
        "--ip",
        "127.0.0.1",
        "--port",
        String(workerPort),
        "--inspector-port",
        String(inspectorPort),
        "--persist-to",
        persistencePath,
        "--env-file",
        developmentVarsPath,
        "--log-level",
        "info",
        "--show-interactive-dev-session=false",
      ],
      {
        cwd: repositoryRoot,
        env: childEnvironment,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    worker.stdout.pipe(workerLog);
    worker.stderr.pipe(workerLog);

    let workerReady = false;
    for (let attempt = 0; attempt < 120; attempt += 1) {
      if (worker.exitCode !== null || worker.signalCode !== null) {
        break;
      }
      try {
        const response = await fetch(`${configuration.workerOrigin}/healthz`, {
          signal: AbortSignal.timeout(1_000),
        });
        if (response.ok) {
          workerReady = true;
          break;
        }
      } catch {
        // The local runtime can refuse loopback connections while it starts.
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
    }
    if (!workerReady) {
      throw new Error(
        `Isolated Worker did not become healthy\n${await workerLogTail(workerLogPath, secrets)}`,
      );
    }
  } catch (error) {
    if (worker !== null) {
      worker.stdout?.unpipe(workerLog);
      worker.stderr?.unpipe(workerLog);
    }
    await terminateGroup(worker);
    await workerLog?.close().catch(() => undefined);
    await recorder?.close().catch(() => undefined);
    throw error;
  }

  let closed = false;
  const harness = {
    suite,
    root: runRoot,
    reportsDirectory,
    logsDirectory,
    cachesDirectory,
    fixturesDirectory,
    configPath,
    persistencePath,
    publicOrigin: recorderOrigin,
    workerOrigin: configuration.workerOrigin,
    repositories,
    credentials,
    identity,
    publisherPom,
    consumerPom,
    records: recorder.records,
    commands,
    secrets,
    repositoryUrl(slug) {
      return `${recorderOrigin}/maven/${slug}`;
    },
    basicAuthorization(name) {
      const credential = credentials[name];
      assertCondition(credential !== undefined, `Unknown harness credential ${name}`);
      return basicAuthorization(credential);
    },
    async writeText(pathFromRun, contents, mode = 0o600) {
      const target = resolve(runRoot, pathFromRun);
      assertCondition(
        relative(runRoot, target) !== "" && !relative(runRoot, target).startsWith(".."),
        "Harness writes must remain inside the run directory",
      );
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, contents, { encoding: "utf8", mode });
      await chmod(target, mode);
      return target;
    },
    async run(command, args, runOptions = {}) {
      const name = runOptions.name ?? `${suite}-${commands.length + 1}`;
      const logFile = resolve(
        logsDirectory,
        `${String(name).replaceAll(/[^A-Za-z0-9_.-]/gu, "-")}.log`,
      );
      const result = await runCaptured(command, args, {
        cwd: runOptions.cwd ?? repositoryRoot,
        env: { ...childEnvironment, ...(runOptions.env ?? {}) },
        secrets,
        logFile,
      });
      const commandRecord = {
        name,
        command: [command, ...args].join(" "),
        exit: result.code,
        signal: result.signal,
        durationMs: result.durationMs,
        log: relative(repositoryRoot, logFile),
      };
      commands.push(commandRecord);
      if (result.code !== 0 && runOptions.allowFailure !== true) {
        throw new Error(
          `${name} failed with exit ${result.code ?? result.signal}\n${result.stderr
            .split(/\r?\n/u)
            .slice(-40)
            .join("\n")}`,
        );
      }
      return result;
    },
    async withLabel(label, callback) {
      return recorder.withLabel(label, callback);
    },
    async request(pathname, requestOptions = {}) {
      const headers = new Headers(requestOptions.headers ?? {});
      if (!headers.has("Accept-Encoding")) {
        headers.set("Accept-Encoding", "identity");
      }
      if (requestOptions.credential !== undefined) {
        headers.set("Authorization", basicAuthorization(requestOptions.credential));
      }
      const response = await fetch(`${recorderOrigin}${pathname}`, {
        method: requestOptions.method ?? "GET",
        headers,
        body: requestOptions.body,
        signal: requestOptions.signal ?? AbortSignal.timeout(30_000),
      });
      const body = new Uint8Array(await response.arrayBuffer());
      return {
        status: response.status,
        headers: response.headers,
        body,
        sha256: body.byteLength === 0 ? null : sha256Bytes(body),
      };
    },
    recordsFor(label, pathname = null) {
      return recorder.records.filter(
        (record) => record.label === label && (pathname === null || record.path === pathname),
      );
    },
    async clonePrewarmedCache(source, destination) {
      await rm(destination, { recursive: true, force: true });
      await cp(source, destination, { recursive: true, force: false, errorOnExist: true });
      const leaked = resolve(destination, ...identity.groupPath);
      try {
        await stat(leaked);
        throw new Error("Prewarmed Maven cache contains the current run group");
      } catch (error) {
        if (error instanceof Error && error.message.includes("current run group")) {
          throw error;
        }
      }
      return destination;
    },
    async writeReport(summary) {
      const report = {
        ...summary,
        suite,
        runId: identity.runId,
        root: relative(repositoryRoot, runRoot),
        versions: summary.versions ?? {},
        artifacts: summary.artifacts ?? {},
        requests: recorder.records,
        commandCount: commands.length,
        commands,
      };
      const reportPath = resolve(reportsDirectory, "summary.json");
      await writePrivateFile(reportPath, stableJson(report));
      await writePrivateFile(
        resolve(reportsDirectory, "requests.ndjson"),
        `${recorder.records.map((record) => JSON.stringify(record)).join("\n")}\n`,
      );
      return reportPath;
    },
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      await recorder.close();
      worker.stdout?.unpipe(workerLog);
      worker.stderr?.unpipe(workerLog);
      await terminateGroup(worker);
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
      await workerLog?.close();
    },
  };

  return harness;
}

export function mavenSettings(configuration = {}) {
  const includeServer = configuration.server !== false;
  let repositoryOrigin = null;
  if (includeServer) {
    assertCondition(
      typeof configuration.repositoryOrigin === "string",
      "Maven settings require the current recorder origin",
    );
    const origin = new URL(configuration.repositoryOrigin);
    assertCondition(
      (origin.protocol === "http:" || origin.protocol === "https:") &&
        origin.pathname === "/" &&
        origin.search === "" &&
        origin.hash === "",
      "Maven repository origin must be an exact HTTP(S) origin",
    );
    repositoryOrigin = origin.origin;
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<settings xmlns="http://maven.apache.org/SETTINGS/1.3.0"
          xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
          xsi:schemaLocation="http://maven.apache.org/SETTINGS/1.3.0 https://maven.apache.org/xsd/settings-1.3.0.xsd">
${
  includeServer
    ? `  <servers>
    <server>
      <id>${MavenServerId}</id>
      <username>\${env.MAVEN_IT_TOKEN_ID}</username>
      <password>\${env.MAVEN_IT_SECRET}</password>
      <repositoryOrigins>
        <repositoryOrigin>${repositoryOrigin}</repositoryOrigin>
      </repositoryOrigins>
    </server>
  </servers>
`
    : ""
}</settings>
`;
}

export function emptyMavenSettings() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<settings xmlns="http://maven.apache.org/SETTINGS/1.3.0"
          xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
          xsi:schemaLocation="http://maven.apache.org/SETTINGS/1.3.0 https://maven.apache.org/xsd/settings-1.3.0.xsd"/>
`;
}

export async function prepareFreshGradleWrapperHome(input) {
  const manifestPath = resolve(input.toolCachePath, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  assertCondition(manifest.version === input.version, "Gradle tool cache version mismatch");
  assertCondition(
    manifest.distributionSha256 === input.distributionSha256,
    "Gradle tool cache distribution SHA-256 mismatch",
  );
  const archivePath = resolve(input.toolCachePath, `gradle-${input.version}-bin.zip`);
  assertCondition(
    (await sha256File(archivePath)) === input.distributionSha256,
    "Gradle tool cache archive SHA-256 mismatch",
  );
  const wrapperSource = resolve(input.toolCachePath, "wrapper");
  const distributionRoot = resolve(wrapperSource, "dists", `gradle-${input.version}-bin`);
  const distributionHashes = await readdir(distributionRoot, { withFileTypes: true });
  assertCondition(
    distributionHashes.length === 1 && distributionHashes[0]?.isDirectory(),
    "Gradle tool cache must contain exactly one fixed wrapper distribution",
  );
  const distributionPath = resolve(distributionRoot, distributionHashes[0].name);
  const extractedDistribution = resolve(distributionPath, `gradle-${input.version}`);
  const launcher = resolve(extractedDistribution, "bin/gradle");
  await stat(launcher);
  await stat(resolve(distributionPath, `gradle-${input.version}-bin.zip.ok`));
  await mkdir(input.userHome, { recursive: false, mode: 0o700 });
  await chmod(input.userHome, 0o700);
  const wrapperDestination = resolve(input.userHome, "wrapper");
  await cp(wrapperSource, wrapperDestination, { recursive: true, errorOnExist: true });
  assertCondition(
    (await readdir(input.userHome)).join(",") === "wrapper",
    "Fresh Gradle user home contains non-wrapper cache data",
  );
  return {
    archivePath,
    distributionPath: resolve(wrapperDestination, relative(wrapperSource, extractedDistribution)),
    distributionSha256: input.distributionSha256,
    extractedDistribution,
    manifestPath,
    version: input.version,
  };
}

export async function createDisposableOpenPgpKey(input) {
  const keysDirectory = resolve(input.root, "keys");
  await mkdir(keysDirectory, { recursive: true, mode: 0o700 });
  await chmod(keysDirectory, 0o700);
  const generated = await openpgp.generateKey({
    type: "rsa",
    rsaBits: 3072,
    userIDs: [{ name: input.name, email: input.email }],
    format: "armored",
  });
  const privateKey = await openpgp.readPrivateKey({ armoredKey: generated.privateKey });
  const fingerprint = privateKey.getFingerprint();
  const privateKeyPath = resolve(keysDirectory, "private-key.asc");
  const publicKeyPath = resolve(keysDirectory, "public-key.asc");
  const fingerprintPath = resolve(keysDirectory, "fingerprint.txt");
  await writePrivateFile(privateKeyPath, `${generated.privateKey.trim()}\n`);
  await writePrivateFile(publicKeyPath, `${generated.publicKey.trim()}\n`);
  await writePrivateFile(fingerprintPath, `${fingerprint}\n`);
  return {
    privateKeyArmored: `${generated.privateKey.trim()}\n`,
    privateKeyPath,
    publicKeyArmored: `${generated.publicKey.trim()}\n`,
    publicKeyPath,
    fingerprint,
    fingerprintPath,
  };
}

export async function verifyOpenPgpDetachedSignature(input) {
  const publicKey = await openpgp.readKey({ armoredKey: input.publicKeyArmored });
  const message = await openpgp.createMessage({ binary: input.artifactBytes });
  const signature = await openpgp.readSignature({ armoredSignature: input.signatureArmored });
  const verified = await openpgp.verify({
    message,
    signature,
    verificationKeys: publicKey,
  });
  return {
    keyId: verified.signatures[0]?.keyID.toHex() ?? null,
    verified: (await verified.signatures[0]?.verified) === true,
  };
}

export async function createJavaArtifactFixture(input) {
  const root = resolve(input.root);
  const packageName = input.groupPath.join(".");
  const sourceDirectory = resolve(root, "src");
  const sourceFile = resolve(sourceDirectory, ...input.groupPath, "HarnessValue.java");
  const classesDirectory = resolve(root, "classes");
  const sourceRoot = resolve(sourceDirectory);
  const javadocRoot = resolve(root, "javadoc");
  const aarRoot = resolve(root, "aar");
  await mkdir(dirname(sourceFile), { recursive: true });
  await mkdir(classesDirectory, { recursive: true });
  await mkdir(javadocRoot, { recursive: true });
  await mkdir(aarRoot, { recursive: true });
  await writeFile(
    sourceFile,
    `package ${packageName};

public final class HarnessValue {
  private HarnessValue() {
  }

  public static String value() {
    return ${JSON.stringify(input.value)};
  }
}
`,
    "utf8",
  );
  await writeFile(
    resolve(javadocRoot, "index.html"),
    `<!doctype html><html><head><title>Harness API</title></head><body><p>${input.value}</p></body></html>\n`,
    "utf8",
  );
  await writeFile(
    resolve(aarRoot, "AndroidManifest.xml"),
    `<manifest package="${packageName}"/>\n`,
    "utf8",
  );

  const compile = await runCaptured(
    "javac",
    ["--release", "21", "-d", classesDirectory, sourceFile],
    {
      cwd: repositoryRoot,
      env: buildChildEnvironment(),
      secrets: input.secrets ?? [],
    },
  );
  assertCondition(
    compile.code === 0,
    `javac failed\n${compile.stderr.split(/\r?\n/u).slice(-30).join("\n")}`,
  );

  const jarFile = resolve(root, "artifact.jar");
  const sourcesJar = resolve(root, "artifact-sources.jar");
  const javadocJar = resolve(root, "artifact-javadoc.jar");
  const aarFile = resolve(root, "artifact.aar");
  const jarResult = await runCaptured(
    "jar",
    ["--create", "--file", jarFile, "-C", classesDirectory, "."],
    {
      cwd: repositoryRoot,
      env: buildChildEnvironment(),
      secrets: input.secrets ?? [],
    },
  );
  assertCondition(jarResult.code === 0, "Creation of fixture JAR failed");
  const sourcesResult = await runCaptured(
    "jar",
    ["--create", "--file", sourcesJar, "-C", sourceRoot, "."],
    {
      cwd: repositoryRoot,
      env: buildChildEnvironment(),
      secrets: input.secrets ?? [],
    },
  );
  assertCondition(sourcesResult.code === 0, "Creation of sources JAR failed");
  const javadocResult = await runCaptured(
    "jar",
    ["--create", "--file", javadocJar, "-C", javadocRoot, "."],
    {
      cwd: repositoryRoot,
      env: buildChildEnvironment(),
      secrets: input.secrets ?? [],
    },
  );
  assertCondition(javadocResult.code === 0, "Creation of javadoc JAR failed");
  await cp(jarFile, resolve(aarRoot, "classes.jar"));
  const aarResult = await runCaptured("jar", ["--create", "--file", aarFile, "-C", aarRoot, "."], {
    cwd: repositoryRoot,
    env: buildChildEnvironment(),
    secrets: input.secrets ?? [],
  });
  assertCondition(aarResult.code === 0, "Creation of AAR fixture failed");
  const jarBytes = await readFile(jarFile);
  const aarArchiveTest = await runCaptured("unzip", ["-t", aarFile], {
    cwd: repositoryRoot,
    env: buildChildEnvironment(),
    secrets: input.secrets ?? [],
  });
  assertCondition(aarArchiveTest.code === 0, "AAR fixture is not a structurally valid ZIP");
  const aarListing = await runCaptured("unzip", ["-Z1", aarFile], {
    cwd: repositoryRoot,
    env: buildChildEnvironment(),
    secrets: input.secrets ?? [],
  });
  const aarEntries = aarListing.stdout
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  assertCondition(
    aarEntries.includes("AndroidManifest.xml") && aarEntries.includes("classes.jar"),
    "AAR fixture lacks AndroidManifest.xml or classes.jar",
  );

  return {
    root,
    sourceFile,
    jarFile,
    sourcesJar,
    javadocJar,
    aarFile,
    aarEntries,
    hashes: {
      jar: sha256Bytes(jarBytes),
      sources: await sha256File(sourcesJar),
      javadoc: await sha256File(javadocJar),
      aar: await sha256File(aarFile),
    },
  };
}

export function assertVersionedFile(filePath, groupPath, artifactId, version) {
  const normalized = filePath.replaceAll("\\", "/");
  return normalized.endsWith(`${groupPath}/${artifactId}/${version}/${basename(filePath)}`);
}
