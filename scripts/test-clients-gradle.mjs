import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { createServer as createNetServer } from "node:net";
import { isAbsolute, join, relative, resolve } from "node:path";
import { XMLParser } from "fast-xml-parser";
import * as openpgp from "openpgp";
import { prepareFreshGradleWrapperHome } from "./test-clients-core.mjs";

const repositoryRoot = resolve(import.meta.dirname, "..");
const fixtureRoot = resolve(repositoryRoot, "tests/fixtures/gradle");
const wrapperProjects = ["publisher", "consumer", "auth-probe", "bom"];
const wrapperPath = resolve(fixtureRoot, "publisher/gradlew");
const runId = `${new Date().toISOString().replaceAll(/[:.]/gu, "-")}-${randomBytes(4).toString("hex")}`;
const runRoot = resolve(repositoryRoot, ".state", `gradle-clients-${runId}`);
const reportRoot = resolve(runRoot, "reports");
const logRoot = resolve(runRoot, "logs");
const projectRoot = resolve(runRoot, "projects");
const captureRoot = resolve(runRoot, "captures");
const gradleSeedHome = resolve(runRoot, "gradle-home-seed");
const persistenceRoot = resolve(runRoot, "worker-state");
const credentialsPath = resolve(runRoot, "credentials.json");
const wranglerConfigPath = resolve(runRoot, "wrangler.json");
const checks = [];
const commands = [];
const artifacts = {};
const metadataCaptureFiles = [];
const workerLogs = { stdout: [], stderr: [] };
const expectedGradleDistribution =
  "https\\://services.gradle.org/distributions/gradle-9.8.2-bin.zip";
const expectedGradleSha256 = "21bd5da2de49b642904077f38c0efdc7778e92b3ed0889392dca61b97e389607";
const gradleWrapperToolCache = resolve(repositoryRoot, ".state", "tool-cache", "gradle-9.8.2");
const localMavenPrewarmCache = resolve(
  repositoryRoot,
  ".state",
  "tool-cache",
  "maven-3.10.0",
  "m2-prewarm",
);
const openpgpVersion = JSON.parse(
  readFileSync(resolve(repositoryRoot, "node_modules/openpgp/package.json"), "utf8"),
).version;

class ClientHarnessError extends Error {
  constructor(message) {
    super(message);
    this.name = "ClientHarnessError";
  }
}

function ensure(condition, message, evidence = null) {
  checks.push({ ok: Boolean(condition), message, evidence });
  if (!condition) {
    throw new ClientHarnessError(message);
  }
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function fileSha256(path) {
  return sha256(readFileSync(path));
}

function modeFile(path, contents, mode = 0o600) {
  writeFileSync(path, contents, { encoding: "utf8", mode });
  chmodSync(path, mode);
}

function modeJson(path, value, mode = 0o600) {
  modeFile(path, `${JSON.stringify(value, null, 2)}\n`, mode);
}

function sanitizedEnvironment(overrides = {}) {
  const environment = { ...process.env };
  for (const name of Object.keys(environment)) {
    if (
      name === "MAVEN_OPTS" ||
      name === "GRADLE_OPTS" ||
      name === "JAVA_TOOL_OPTIONS" ||
      name === "_JAVA_OPTIONS" ||
      name === "GRADLE_USER_HOME" ||
      name === "GRADLE_RO_DEP_CACHE" ||
      name === "MAVEN_ARGS" ||
      name === "MAVEN_CONFIG" ||
      name === "MAVEN_USER_HOME" ||
      name.startsWith("MAVEN_IT_") ||
      name.startsWith("CLOUDFLARE_") ||
      name.startsWith("CF_")
    ) {
      delete environment[name];
    }
  }
  environment.NO_COLOR = "1";
  environment.FORCE_COLOR = "0";
  environment.WRANGLER_SEND_METRICS = "false";
  environment.CI = "1";
  return { ...environment, ...overrides };
}

function sqlString(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function tokenMaterial() {
  const tokenId = `t_${randomBytes(12).toString("base64url")}`;
  const secret = randomBytes(32).toString("base64url");
  return {
    tokenId,
    secret,
    secretHash: sha256(`${tokenId}\0${secret}`),
  };
}

async function createDisposableSigningKey(secrets) {
  const keyRoot = resolve(runRoot, "pgp");
  mkdirSync(keyRoot, { recursive: true, mode: 0o700 });
  chmodSync(keyRoot, 0o700);
  const passphrase = randomBytes(32).toString("base64url");
  const generated = await openpgp.generateKey({
    type: "rsa",
    rsaBits: 2048,
    userIDs: [
      {
        name: "maven-serverless CP06 disposable signing key",
        email: "cp06-signing@example.invalid",
      },
    ],
    passphrase,
    format: "armored",
  });
  const publicKeyObject = await openpgp.readKey({ armoredKey: generated.publicKey });
  const keyId = publicKeyObject.getKeyID().toHex().toUpperCase().slice(-8);
  const privateKeyPath = resolve(keyRoot, "private.asc");
  const publicKeyPath = resolve(keyRoot, "public.asc");
  const passphrasePath = resolve(keyRoot, "passphrase.txt");
  modeFile(privateKeyPath, generated.privateKey);
  modeFile(publicKeyPath, generated.publicKey);
  modeFile(passphrasePath, `${passphrase}\n`);
  secrets.push(generated.privateKey, passphrase);
  return {
    keyId,
    privateKey: generated.privateKey,
    publicKey: generated.publicKey,
    privateKeyPath,
    publicKeyPath,
    passphrasePath,
    passphrase,
  };
}

function basicAuthorization(token) {
  return `Basic ${Buffer.from(`${token.tokenId}:${token.secret}`, "utf8").toString("base64")}`;
}

async function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createNetServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("could not allocate a loopback port"));
        return;
      }
      const port = address.port;
      server.close((error) => {
        if (error === undefined) {
          resolvePort(port);
        } else {
          reject(error);
        }
      });
    });
  });
}

function javaHomeForJdk21() {
  const java = spawnSync("java", ["-XshowSettings:properties", "-version"], {
    encoding: "utf8",
    env: sanitizedEnvironment(),
  });
  const output = `${java.stdout ?? ""}${java.stderr ?? ""}`;
  if (java.status !== 0 || !/java\.specification\.version = 21\b/u.test(output)) {
    throw new ClientHarnessError("JDK 21 is required for the Gradle client harness");
  }
  const match = /^\s*java\.home = (.+)$/mu.exec(output);
  if (match?.[1] === undefined) {
    throw new ClientHarnessError("could not determine JAVA_HOME for JDK 21");
  }
  return match[1].trim();
}

function gradleEnvironment(javaHome, userHome, overrides = {}) {
  return sanitizedEnvironment({
    JAVA_HOME: javaHome,
    GRADLE_USER_HOME: userHome,
    PATH: `${join(javaHome, "bin")}:${process.env.PATH ?? ""}`,
    ...overrides,
  });
}

function mavenEnvironment(javaHome, userHome, overrides = {}) {
  return sanitizedEnvironment({
    JAVA_HOME: javaHome,
    MAVEN_USER_HOME: userHome,
    PATH: `${join(javaHome, "bin")}:${process.env.PATH ?? ""}`,
    ...overrides,
  });
}

function sanitizeOutput(value, secrets) {
  let sanitized = value;
  for (const secret of secrets) {
    if (secret !== "") {
      sanitized = sanitized.replaceAll(secret, "[REDACTED]");
      sanitized = sanitized.replaceAll(
        Buffer.from(secret, "utf8").toString("base64"),
        "[REDACTED_BASE64]",
      );
    }
  }
  return sanitized;
}

async function runCommand(command, args, options) {
  const startedAt = Date.now();
  const commandRecord = {
    command: [command, ...args].join(" "),
    cwd: relative(repositoryRoot, options.cwd ?? repositoryRoot) || ".",
    label: options.label,
    timeoutMs: options.timeoutMs,
  };
  commands.push(commandRecord);
  modeFile(
    resolve(logRoot, `${options.label}.command.json`),
    `${JSON.stringify(commandRecord, null, 2)}\n`,
  );

  const child = spawn(command, args, {
    cwd: options.cwd ?? repositoryRoot,
    env: options.env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stdout = [];
  const stderr = [];
  let timedOut = false;
  let spawned = false;
  const timer = setTimeout(() => {
    timedOut = true;
    if (child.pid !== undefined) {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        child.kill("SIGTERM");
      }
    }
  }, options.timeoutMs);

  child.once("spawn", () => {
    spawned = true;
  });
  child.stdout.on("data", (chunk) => stdout.push(chunk));
  child.stderr.on("data", (chunk) => stderr.push(chunk));

  const result = await new Promise((resolveResult, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      resolveResult({ code, signal });
    });
  }).finally(() => clearTimeout(timer));

  const cleanStdout = sanitizeOutput(Buffer.concat(stdout).toString("utf8"), options.secrets);
  const cleanStderr = sanitizeOutput(Buffer.concat(stderr).toString("utf8"), options.secrets);
  modeFile(resolve(logRoot, `${options.label}.stdout.log`), cleanStdout);
  modeFile(resolve(logRoot, `${options.label}.stderr.log`), cleanStderr);
  const receipt = {
    ...commandRecord,
    exitCode: result.code,
    signal: result.signal,
    timedOut,
    spawned,
    durationMs: Date.now() - startedAt,
    stdout: relative(repositoryRoot, resolve(logRoot, `${options.label}.stdout.log`)),
    stderr: relative(repositoryRoot, resolve(logRoot, `${options.label}.stderr.log`)),
  };
  modeJson(resolve(logRoot, `${options.label}.result.json`), receipt);

  if (options.expectedFailure) {
    ensure(result.code !== 0, `${options.label} unexpectedly succeeded`, receipt);
  } else {
    ensure(
      result.code === 0 && !timedOut,
      `${options.label} failed; inspect ${relative(repositoryRoot, logRoot)}`,
      receipt,
    );
  }
  return { ...receipt, combined: `${cleanStdout}\n${cleanStderr}` };
}

function copyWrapperCache(userHome) {
  mkdirSync(userHome, { recursive: true, mode: 0o700 });
  chmodSync(userHome, 0o700);
  modeFile(resolve(userHome, "gradle.properties"), "org.gradle.mirror.maven.settings=false\n");
  const source = resolve(gradleSeedHome, "wrapper");
  const destination = resolve(userHome, "wrapper");
  ensure(existsSync(source), "Gradle wrapper seed cache is missing", source);
  if (!existsSync(destination)) {
    copyDirectory(source, destination);
  }
}

function copyDirectory(source, destination) {
  mkdirSync(destination, { recursive: true, mode: 0o700 });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const sourcePath = resolve(source, entry.name);
    const destinationPath = resolve(destination, entry.name);
    if (entry.isDirectory()) {
      copyDirectory(sourcePath, destinationPath);
    } else if (entry.isFile()) {
      copyFileSync(sourcePath, destinationPath);
    } else {
      throw new ClientHarnessError(`unsupported Gradle cache entry: ${sourcePath}`);
    }
  }
}

async function runGradle(project, tasks, input) {
  const relativeGradleHome = relative(runRoot, input.userHome);
  ensure(
    relativeGradleHome !== "" &&
      !relativeGradleHome.startsWith("..") &&
      !isAbsolute(relativeGradleHome),
    `${input.label} GRADLE_USER_HOME is outside the run root`,
    input.userHome,
  );
  copyWrapperCache(input.userHome);
  const environment = gradleEnvironment(input.javaHome, input.userHome, input.environment);
  const projectCacheDirectory =
    input.projectCacheDirectory ??
    resolve(runRoot, "project-caches", `${input.label}-${randomBytes(4).toString("hex")}`);
  ensure(
    !existsSync(projectCacheDirectory),
    `${input.label} project cache was not fresh`,
    projectCacheDirectory,
  );
  const relativeProjectCache = relative(runRoot, projectCacheDirectory);
  ensure(
    relativeProjectCache !== "" &&
      !relativeProjectCache.startsWith("..") &&
      !isAbsolute(relativeProjectCache),
    `${input.label} project cache is outside the run root`,
    projectCacheDirectory,
  );
  ensure(
    environment.GRADLE_USER_HOME === input.userHome,
    `${input.label} did not export the isolated GRADLE_USER_HOME`,
  );
  assertNoFixtureProjectCache(project);
  const args = [
    "-p",
    resolve(fixtureRoot, project),
    "--gradle-user-home",
    input.userHome,
    "--project-cache-dir",
    projectCacheDirectory,
    "--no-daemon",
    "--no-configuration-cache",
    "--no-build-cache",
    "--console=plain",
    "--warning-mode",
    "none",
    ...tasks,
  ];
  const projectWrapper = resolve(fixtureRoot, project, "gradlew");
  ensure(existsSync(projectWrapper), `${project} Gradle wrapper is missing`, projectWrapper);
  const result = await runCommand(projectWrapper, args, {
    label: input.label,
    env: environment,
    expectedFailure: input.expectedFailure ?? false,
    secrets: input.secrets,
    timeoutMs: input.timeoutMs ?? 180_000,
  }).finally(() => assertNoFixtureProjectCache(project));
  return result;
}

function workerConfiguration(port, workerName) {
  return {
    $schema: resolve(repositoryRoot, "node_modules/wrangler/config-schema.json"),
    name: workerName,
    main: resolve(repositoryRoot, "src/index.tsx"),
    compatibility_date: "2026-12-01",
    r2_buckets: [
      {
        binding: "R2_ARTIFACTS",
        bucket_name: workerName,
      },
    ],
    d1_databases: [
      {
        binding: "DB",
        database_name: workerName,
        database_id: "00000000-0000-0000-0000-000000000001",
        migrations_dir: resolve(repositoryRoot, "migrations"),
      },
    ],
    assets: {
      directory: resolve(repositoryRoot, "dist/client"),
      binding: "ASSETS",
      run_worker_first: true,
      not_found_handling: "none",
    },
    vars: {
      RUNTIME_CONFIG_VERSION: "1",
      ENVIRONMENT: "local",
      APP_ORIGIN: `http://127.0.0.1:${port}`,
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
    },
  };
}

function d1Args(command, workerName, extra) {
  return [
    "exec",
    "wrangler",
    "d1",
    command,
    workerName,
    "--local",
    "--config",
    wranglerConfigPath,
    "--persist-to",
    persistenceRoot,
    ...extra,
  ];
}

function migrationArgs(workerName) {
  return [
    "exec",
    "wrangler",
    "d1",
    "migrations",
    "apply",
    workerName,
    "--local",
    "--config",
    wranglerConfigPath,
    "--persist-to",
    persistenceRoot,
  ];
}

function seedSql(seed) {
  const now = Date.now();
  const expiresAt = now + 24 * 60 * 60 * 1000;
  const statements = [];
  for (const repository of seed.repositories) {
    statements.push(
      `
      INSERT INTO repositories (
        id, slug, display_name, visibility, version_policy, allow_redeploy,
        status, revision, created_at, updated_at
      ) VALUES (
        ${sqlString(repository.id)}, ${sqlString(repository.slug)},
        ${sqlString(repository.displayName)}, 'private',
        ${sqlString(repository.versionPolicy)}, ${repository.allowRedeploy ? 1 : 0},
        'active', 1, ${now}, ${now}
      );
    `,
      `
      INSERT INTO directories (
        repository_id, path, parent_path, name, created_at
      ) VALUES (
        ${sqlString(repository.id)}, '', NULL, '', ${now}
      );
    `,
    );
  }

  for (const token of [seed.publisher, seed.readOnly, seed.narrow]) {
    statements.push(`
      INSERT INTO tokens (
        id, label, secret_hash, role, expires_at, revoked_at, created_at
      ) VALUES (
        ${sqlString(token.tokenId)}, ${sqlString(token.label)},
        ${sqlString(token.secretHash)}, 'service', ${expiresAt}, NULL, ${now}
      );
    `);
  }

  const repositoryIds = new Map(
    seed.repositories.map((repository) => [repository.slug, repository.id]),
  );
  const grantDefinitions = [
    {
      token: seed.publisher,
      repositorySlug: seed.releaseRepositorySlug,
      prefix: seed.groupPath,
      capabilities: ["read", "deploy"],
    },
    {
      token: seed.publisher,
      repositorySlug: seed.snapshotRepositorySlug,
      prefix: seed.groupPath,
      capabilities: ["read", "deploy"],
    },
    {
      token: seed.readOnly,
      repositorySlug: seed.releaseRepositorySlug,
      prefix: seed.groupPath,
      capabilities: ["read"],
    },
    {
      token: seed.narrow,
      repositorySlug: seed.releaseRepositorySlug,
      prefix: seed.narrowPrefix,
      capabilities: ["read", "deploy"],
    },
    {
      token: seed.narrow,
      repositorySlug: seed.releaseRepositorySlug,
      prefix: seed.narrowParentMetadataPath,
      capabilities: ["read"],
    },
  ];
  for (const grant of grantDefinitions) {
    for (const capability of grant.capabilities) {
      statements.push(`
        INSERT INTO grants (
          token_id, repository_id, prefix, capability, created_at
        ) VALUES (
          ${sqlString(grant.token.tokenId)},
          ${sqlString(repositoryIds.get(grant.repositorySlug))},
          ${sqlString(grant.prefix)}, ${sqlString(capability)}, ${now}
        );
      `);
    }
  }
  return statements.join("\n");
}

async function readSeededRepositories(workerName, repositories, secrets) {
  const slugs = repositories.map((repository) => sqlString(repository.slug)).join(", ");
  const result = await runCommand(
    "pnpm",
    d1Args("execute", workerName, [
      "--command",
      `SELECT slug, version_policy, allow_redeploy FROM repositories WHERE slug IN (${slugs}) ORDER BY slug;`,
      "--json",
    ]),
    {
      label: "worker-verify-repositories",
      env: sanitizedEnvironment(),
      expectedFailure: false,
      secrets,
      timeoutMs: 120_000,
    },
  );
  const start = result.combined.indexOf("[");
  const end = result.combined.lastIndexOf("]");
  ensure(start >= 0 && end > start, "could not parse seeded repository verification");
  const parsed = JSON.parse(result.combined.slice(start, end + 1));
  return asArray(parsed?.[0]?.results);
}

async function waitForWorker(workerProcess, workerUrl) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (workerProcess.exitCode !== null) {
      throw new ClientHarnessError("Worker exited before becoming ready");
    }
    try {
      const response = await fetch(`${workerUrl}/healthz`, {
        signal: AbortSignal.timeout(1_000),
      });
      if (response.status === 200) {
        await response.body?.cancel();
        return;
      }
    } catch {
      // The local process is still starting.
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 200));
  }
  throw new ClientHarnessError("Worker did not become ready within 30 seconds");
}

async function terminateProcessGroup(child) {
  if (child.pid === undefined || child.exitCode !== null) {
    return;
  }
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    child.kill("SIGTERM");
  }
  await Promise.race([
    new Promise((resolveExit) => child.once("close", resolveExit)),
    new Promise((resolveDelay) => setTimeout(resolveDelay, 3_000)),
  ]);
  if (child.exitCode === null) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
}

function startRequestRecorder(workerUrl) {
  const requests = [];
  const metadataCapture = [];
  let sequence = 0;
  const workerTarget = new URL(workerUrl);
  const server = createHttpServer((request, response) => {
    const requestId = ++sequence;
    const startedAt = Date.now();
    const path = request.url ?? "/";
    const pathname = new URL(path, "http://127.0.0.1").pathname;
    const bodyHash = createHash("sha256");
    const metadataChunks = [];
    let bodyBytes = 0;
    let metadataTooLarge = false;
    const captureMetadata = request.method === "PUT" && pathname.endsWith("/maven-metadata.xml");

    request.on("data", (chunk) => {
      bodyHash.update(chunk);
      bodyBytes += chunk.byteLength;
      if (captureMetadata) {
        if (bodyBytes <= 1_048_576) {
          metadataChunks.push(Buffer.from(chunk));
        } else {
          metadataTooLarge = true;
          metadataChunks.length = 0;
        }
      }
    });

    const headers = { ...request.headers, host: workerTarget.host };
    delete headers["proxy-connection"];
    const upstream = httpRequest(
      {
        protocol: workerTarget.protocol,
        hostname: workerTarget.hostname,
        port: workerTarget.port,
        method: request.method,
        path,
        headers,
      },
      (upstreamResponse) => {
        const record = {
          id: requestId,
          method: request.method,
          path: pathname,
          requestBytes: bodyBytes,
          requestBodySha256: bodyHash.digest("hex"),
          status: upstreamResponse.statusCode ?? 0,
          contentType: upstreamResponse.headers["content-type"] ?? null,
          contentLength: upstreamResponse.headers["content-length"] ?? null,
          wwwAuthenticate: upstreamResponse.headers["www-authenticate"] ?? null,
          durationMs: Date.now() - startedAt,
        };
        requests.push(record);

        if (captureMetadata) {
          if (metadataTooLarge) {
            record.metadataCaptureError = "metadata PUT exceeded capture limit";
          } else {
            const body = Buffer.concat(metadataChunks);
            const fileName = `${String(requestId).padStart(4, "0")}-${sha256(pathname).slice(0, 12)}.xml`;
            const capturePath = resolve(captureRoot, fileName);
            writeFileSync(capturePath, body, { mode: 0o600 });
            chmodSync(capturePath, 0o600);
            const capture = {
              requestId,
              path: pathname,
              status: record.status,
              bytes: body.byteLength,
              sha256: sha256(body),
              file: relative(repositoryRoot, capturePath),
            };
            metadataCapture.push(capture);
            metadataCaptureFiles.push(capture);
            record.metadataCapture = capture;
          }
        }

        response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
        upstreamResponse.pipe(response);
      },
    );

    upstream.once("error", (error) => {
      requests.push({
        id: requestId,
        method: request.method,
        path: pathname,
        requestBytes: bodyBytes,
        requestBodySha256: bodyHash.copy().digest("hex"),
        status: 502,
        durationMs: Date.now() - startedAt,
        proxyError: error.name,
      });
      if (!response.headersSent) {
        response.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
      }
      response.end("Bad Gateway\n");
    });

    request.once("error", () => upstream.destroy());
    request.pipe(upstream);
  });

  return new Promise((resolveRecorder, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("could not allocate proxy port"));
        return;
      }
      resolveRecorder({
        proxyUrl: `http://127.0.0.1:${address.port}`,
        requests,
        metadataCapture,
        async close() {
          await new Promise((resolveClose) => server.close(resolveClose));
          server.closeAllConnections();
        },
      });
    });
  });
}

function requestPaths(requests, predicate) {
  return requests.filter(predicate);
}

function pathOf(groupPath, artifactId, version, fileName) {
  return `/${groupPath}/${artifactId}/${version}/${fileName}`;
}

function workerMavenPath(repositorySlug, artifactPath) {
  return `/maven/${repositorySlug}${artifactPath}`;
}

function basicToken(token) {
  return { tokenId: token.tokenId, secret: token.secret };
}

async function fetchArtifact(proxyUrl, repositorySlug, artifactPath, token) {
  const encodedPath = artifactPath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  const response = await fetch(`${proxyUrl}/maven/${repositorySlug}${encodedPath}`, {
    headers: { Authorization: basicAuthorization(token) },
    redirect: "manual",
    cache: "no-store",
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  ensure(response.status === 200, `artifact download failed for ${artifactPath}`, {
    status: response.status,
    bytes: bytes.byteLength,
  });
  return {
    bytes,
    sha256: sha256(bytes),
    contentType: response.headers.get("content-type"),
  };
}

function findFiles(root, suffix) {
  const found = [];
  if (!existsSync(root)) {
    return found;
  }
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = resolve(root, entry.name);
    if (entry.isDirectory()) {
      found.push(...findFiles(path, suffix));
    } else if (entry.isFile() && path.endsWith(suffix)) {
      found.push(path);
    }
  }
  return found;
}

function singleFile(root, suffix, label) {
  const files = findFiles(root, suffix);
  ensure(files.length === 1, `${label} expected exactly one ${suffix} file`, files);
  return files[0];
}

function singleDirectFile(root, suffix, label) {
  const files = existsSync(root)
    ? readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith(suffix))
        .map((entry) => resolve(root, entry.name))
    : [];
  ensure(files.length === 1, `${label} expected exactly one ${suffix} file`, files);
  return files[0];
}

function asArray(value) {
  if (value === undefined || value === null) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
}

function parseSnapshotMetadata(bytes, label) {
  let document;
  try {
    document = new XMLParser({
      ignoreAttributes: true,
      parseAttributeValue: false,
      parseTagValue: false,
      processEntities: false,
      trimValues: false,
    }).parse(bytes.toString("utf8"));
  } catch (error) {
    throw new ClientHarnessError(`${label} metadata XML is invalid`, { cause: error });
  }
  const versioning = asArray(document?.metadata?.versioning)[0];
  const snapshot = asArray(versioning?.snapshot)[0];
  const snapshotVersionsNode = asArray(versioning?.snapshotVersions)[0];
  const snapshotVersions = asArray(snapshotVersionsNode?.snapshotVersion);
  ensure(
    snapshot?.timestamp !== undefined && snapshot?.buildNumber !== undefined,
    `${label} metadata is missing snapshot timestamp/buildNumber`,
  );
  ensure(snapshotVersions.length > 0, `${label} metadata is missing snapshotVersions`);
  return {
    document,
    timestamp: String(snapshot.timestamp),
    buildNumber: Number(snapshot.buildNumber),
    versions: snapshotVersions.map((entry) => ({
      extension: String(entry?.extension ?? ""),
      classifier: entry?.classifier === undefined ? null : String(entry.classifier),
      value: String(entry?.value ?? ""),
      updated: entry?.updated === undefined ? null : String(entry.updated),
    })),
  };
}

function snapshotVersionFor(metadata, extension, classifier, label) {
  const match = metadata.versions.find(
    (entry) => entry.extension === extension && entry.classifier === classifier,
  );
  ensure(
    match !== undefined,
    `${label} metadata lacks ${extension} classifier ${classifier ?? "<none>"}`,
    metadata.versions,
  );
  return match.value;
}

function outputsFor(buildDirectory, artifactId, version) {
  return {
    jar: resolve(buildDirectory, "libs", `${artifactId}-${version}.jar`),
    sources: resolve(buildDirectory, "libs", `${artifactId}-${version}-sources.jar`),
    javadoc: resolve(buildDirectory, "libs", `${artifactId}-${version}-javadoc.jar`),
    linuxClassifier: resolve(buildDirectory, "libs", `${artifactId}-${version}-linux-x86_64.jar`),
    module: resolve(buildDirectory, "publications", "mavenJava", "module.json"),
    pom: resolve(buildDirectory, "publications", "mavenJava", "pom-default.xml"),
    aar: resolve(buildDirectory, "custom-payloads", "fixture-library.aar"),
  };
}

function bomOutputsFor(buildDirectory) {
  return {
    pom: resolve(buildDirectory, "publications", "bom", "pom-default.xml"),
    module: resolve(buildDirectory, "publications", "bom", "module.json"),
  };
}

function gradleModuleCache(userHome, group, artifactId) {
  return resolve(userHome, "caches/modules-2/files-2.1", group, artifactId);
}

function assertPublisherOutputs(outputs, label) {
  for (const [kind, path] of Object.entries(outputs)) {
    ensure(existsSync(path), `${label} is missing ${kind} output`, path);
  }
}

async function assertValidAar(aarPath, extractionDirectory, javaHome) {
  mkdirSync(extractionDirectory, { recursive: true, mode: 0o700 });
  chmodSync(extractionDirectory, 0o700);
  await runCommand("jar", ["--extract", "--file", aarPath], {
    cwd: extractionDirectory,
    label: "gradle-aar-extract",
    env: mavenEnvironment(javaHome, resolve(runRoot, "maven-aar-user-home")),
    expectedFailure: false,
    secrets: [],
    timeoutMs: 30_000,
  });
  const manifestPath = resolve(extractionDirectory, "AndroidManifest.xml");
  const classesJarPath = resolve(extractionDirectory, "classes.jar");
  ensure(existsSync(manifestPath), "structural AAR lacks AndroidManifest.xml");
  ensure(existsSync(classesJarPath), "structural AAR lacks classes.jar");
  ensure(
    readFileSync(manifestPath, "utf8").includes("<manifest"),
    "AAR AndroidManifest.xml does not contain a manifest root",
  );
  const classListing = await runCommand("jar", ["--list", "--file", classesJarPath], {
    label: "gradle-aar-classes-list",
    env: mavenEnvironment(javaHome, resolve(runRoot, "maven-aar-list-user-home")),
    expectedFailure: false,
    secrets: [],
    timeoutMs: 30_000,
  });
  ensure(
    classListing.combined.includes("dev/local/it/PublishedType.class"),
    "AAR classes.jar does not contain the published Java class",
  );
}

async function verifyDetachedJarSignature({ signature, jarPath, publicKeyPath }) {
  const publicKey = await openpgp.readKey({
    armoredKey: readFileSync(publicKeyPath, "utf8"),
  });
  const parsedSignature = await openpgp.readSignature({
    armoredSignature: signature.toString("utf8"),
  });
  const message = await openpgp.createMessage({ binary: readFileSync(jarPath) });
  const verification = await openpgp.verify({
    message,
    signature: parsedSignature,
    verificationKeys: publicKey,
  });
  ensure(verification.signatures.length > 0, "detached JAR signature contains no signatures");
  await verification.signatures[0].verified;
  return {
    verified: true,
    keyId: verification.signatures[0].keyID.toHex().toUpperCase(),
  };
}

function readWrapperConfiguration() {
  for (const project of wrapperProjects) {
    const projectRoot = resolve(fixtureRoot, project);
    const properties = readFileSync(
      resolve(projectRoot, "gradle/wrapper/gradle-wrapper.properties"),
      "utf8",
    );
    ensure(
      properties.includes(`distributionUrl=${expectedGradleDistribution}`),
      `${project} Gradle wrapper distribution URL is not fixed to 9.8.2`,
    );
    ensure(
      properties.includes(`distributionSha256Sum=${expectedGradleSha256}`),
      `${project} Gradle wrapper distribution SHA-256 is not fixed`,
    );
    ensure(
      existsSync(resolve(projectRoot, "gradle/wrapper/gradle-wrapper.jar")),
      `${project} Gradle wrapper JAR is missing`,
    );
    const launcher = resolve(projectRoot, "gradlew");
    ensure(existsSync(launcher), `${project} Gradle wrapper launcher is missing`);
    ensure(statSync(launcher).mode & 0o111, `${project} Gradle wrapper launcher is not executable`);
  }
}

function assertNoMavenLocal() {
  for (const file of [
    resolve(fixtureRoot, "publisher/build.gradle.kts"),
    resolve(fixtureRoot, "consumer/build.gradle.kts"),
    resolve(fixtureRoot, "auth-probe/build.gradle.kts"),
    resolve(fixtureRoot, "bom/build.gradle.kts"),
  ]) {
    ensure(
      !readFileSync(file, "utf8").includes("mavenLocal("),
      `${relative(repositoryRoot, file)} must not configure mavenLocal`,
    );
  }
}

function assertNoFixtureProjectCache(project) {
  const sharedCache = resolve(fixtureRoot, project, ".gradle");
  ensure(
    !existsSync(sharedCache),
    `${project} wrote a shared fixture .gradle directory`,
    sharedCache,
  );
}

function assertAllFixtureProjectCachesAbsent() {
  for (const project of wrapperProjects) {
    assertNoFixtureProjectCache(project);
  }
}

function isolatedMavenSettings(repositoryOrigin) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<settings xmlns="http://maven.apache.org/SETTINGS/1.3.0"
          xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
          xsi:schemaLocation="http://maven.apache.org/SETTINGS/1.3.0 https://maven.apache.org/xsd/settings-1.3.0.xsd">
  <servers>
    <server>
      <id>gradle-cross-client</id>
      <username>\${env.MAVEN_IT_TOKEN_ID}</username>
      <password>\${env.MAVEN_IT_SECRET}</password>
      <repositoryOrigins>
        <repositoryOrigin>${repositoryOrigin}</repositoryOrigin>
      </repositoryOrigins>
    </server>
  </servers>
</settings>
`;
}

async function main() {
  mkdirSync(reportRoot, { recursive: true, mode: 0o700 });
  mkdirSync(logRoot, { recursive: true, mode: 0o700 });
  mkdirSync(projectRoot, { recursive: true, mode: 0o700 });
  mkdirSync(captureRoot, { recursive: true, mode: 0o700 });
  for (const directory of [runRoot, reportRoot, logRoot, projectRoot, captureRoot]) {
    chmodSync(directory, 0o700);
  }

  readWrapperConfiguration();
  assertNoMavenLocal();
  ensure(
    openpgpVersion === "6.3.3",
    "OpenPGP verification dependency must be pinned to 6.3.3",
    openpgpVersion,
  );
  const javaHome = javaHomeForJdk21();
  const secrets = [];

  let workerProcess = null;
  let recorder = null;
  try {
    const webBuild = await runCommand("pnpm", ["build:web"], {
      label: "build-web",
      env: sanitizedEnvironment(),
      expectedFailure: false,
      secrets,
      timeoutMs: 120_000,
    });
    ensure(webBuild.exitCode === 0, "web asset build failed", webBuild);

    await prepareFreshGradleWrapperHome({
      toolCachePath: gradleWrapperToolCache,
      version: "9.8.2",
      distributionSha256: expectedGradleSha256,
      userHome: gradleSeedHome,
    });
    const seedProjectCache = resolve(runRoot, "project-caches", "gradle-wrapper-version");
    const relativeSeedHome = relative(runRoot, gradleSeedHome);
    ensure(
      relativeSeedHome !== "" &&
        !relativeSeedHome.startsWith("..") &&
        !isAbsolute(relativeSeedHome),
      "wrapper version GRADLE_USER_HOME is outside the run root",
    );
    ensure(
      !existsSync(seedProjectCache),
      "wrapper version project cache was not fresh",
      seedProjectCache,
    );
    assertNoFixtureProjectCache("publisher");
    const versionResult = await runCommand(
      wrapperPath,
      [
        "-p",
        resolve(fixtureRoot, "publisher"),
        "--gradle-user-home",
        gradleSeedHome,
        "--project-cache-dir",
        seedProjectCache,
        "--no-daemon",
        "--no-configuration-cache",
        "--no-build-cache",
        "--version",
      ],
      {
        label: "gradle-wrapper-version",
        env: gradleEnvironment(javaHome, gradleSeedHome),
        expectedFailure: false,
        secrets,
        timeoutMs: 600_000,
      },
    );
    assertNoFixtureProjectCache("publisher");
    ensure(existsSync(resolve(gradleSeedHome, "wrapper")), "wrapper cache was not created");
    ensure(
      /Gradle 9\.8\.2/u.test(versionResult.combined),
      "Gradle wrapper did not report version 9.8.2",
    );
    ensure(
      /Launcher JVM:\s+21\./u.test(versionResult.combined),
      "Gradle wrapper did not run on JDK 21",
    );
    const mavenVersionResult = await runCommand("mvn", ["--version"], {
      label: "maven-version",
      env: mavenEnvironment(javaHome, resolve(runRoot, "maven-version-user-home")),
      expectedFailure: false,
      secrets,
      timeoutMs: 30_000,
    });
    ensure(
      /Apache Maven 3\.10\.0\b/u.test(mavenVersionResult.combined),
      "Maven 3.10.0 is required for cross-client consumption",
    );
    ensure(
      /Java version: 21\./u.test(mavenVersionResult.combined),
      "Maven cross-client consumption did not run on JDK 21",
    );

    const workerPort = await freePort();
    const workerName = `maven-gradle-${randomBytes(5).toString("hex")}`;
    const workerUrl = `http://127.0.0.1:${workerPort}`;
    modeJson(wranglerConfigPath, workerConfiguration(workerPort, workerName));

    const migration = await runCommand("pnpm", migrationArgs(workerName), {
      label: "worker-migrate",
      env: sanitizedEnvironment(),
      expectedFailure: false,
      secrets,
      timeoutMs: 120_000,
    });
    ensure(migration.exitCode === 0, "isolated Worker migration failed", migration);

    const releaseRepository = {
      id: randomUUID(),
      slug: `gradle-release-${randomBytes(5).toString("hex")}`,
      displayName: "Gradle release integration",
      versionPolicy: "release",
      allowRedeploy: false,
    };
    const snapshotRepository = {
      id: randomUUID(),
      slug: `gradle-snapshots-${randomBytes(5).toString("hex")}`,
      displayName: "Gradle snapshot integration",
      versionPolicy: "snapshot",
      allowRedeploy: true,
    };
    const repositories = [releaseRepository, snapshotRepository];
    const group = `dev.local.it.g${randomBytes(8).toString("hex")}`;
    const groupPath = group.replaceAll(".", "/");
    const artifact = `fixture${randomBytes(5).toString("hex")}`;
    const releaseVersion = `1.0.${randomBytes(2).readUInt16BE(0)}`;
    const narrowVersion = `${releaseVersion}.narrow`;
    const narrowPrefix = `${groupPath}/${artifact}/${narrowVersion}`;
    const narrowParentMetadataPath = `/${groupPath}/${artifact}/maven-metadata.xml`;
    const snapshotBaseVersion = `1.0-${randomBytes(3).toString("hex")}-SNAPSHOT`;
    const publisher = { ...tokenMaterial(), label: "Gradle publisher" };
    const readOnly = { ...tokenMaterial(), label: "Gradle read only" };
    const narrow = { ...tokenMaterial(), label: "Gradle narrow scope" };
    const badSecret = randomBytes(32).toString("base64url");
    secrets.push(publisher.secret, readOnly.secret, narrow.secret, badSecret);
    const signingKey = await createDisposableSigningKey(secrets);
    const credentials = {
      publisher: basicToken(publisher),
      readOnly: basicToken(readOnly),
      narrow: basicToken(narrow),
      badCredential: { tokenId: publisher.tokenId, secret: badSecret },
      releaseRepositorySlug: releaseRepository.slug,
      snapshotRepositorySlug: snapshotRepository.slug,
      group,
      artifact,
      narrowPrefix,
      narrowParentMetadataPath: narrowParentMetadataPath.slice(1),
    };
    modeJson(credentialsPath, credentials);

    const seedPath = resolve(runRoot, "seed.sql");
    modeFile(
      seedPath,
      seedSql({
        repositories,
        releaseRepositorySlug: releaseRepository.slug,
        snapshotRepositorySlug: snapshotRepository.slug,
        groupPath,
        narrowPrefix,
        narrowParentMetadataPath: narrowParentMetadataPath.slice(1),
        publisher,
        readOnly,
        narrow,
      }),
    );
    const seedResult = await runCommand(
      "pnpm",
      d1Args("execute", workerName, ["--file", seedPath]),
      {
        label: "worker-seed",
        env: sanitizedEnvironment(),
        expectedFailure: false,
        secrets,
        timeoutMs: 120_000,
      },
    );
    ensure(seedResult.exitCode === 0, "isolated Worker seed failed", seedResult);
    const repositoryPolicies = await readSeededRepositories(workerName, repositories, secrets);
    ensure(
      repositoryPolicies.length === repositories.length,
      "seeded repository policy query returned an unexpected row count",
      repositoryPolicies,
    );
    for (const repository of repositories) {
      const policy = repositoryPolicies.find((row) => row.slug === repository.slug);
      ensure(
        policy?.version_policy === repository.versionPolicy &&
          Number(policy?.allow_redeploy) === (repository.allowRedeploy ? 1 : 0),
        `${repository.slug} did not persist the expected version/redeploy policy`,
        policy,
      );
    }

    recorder = await startRequestRecorder(workerUrl);
    const releaseRepositoryUrl = `${recorder.proxyUrl}/maven/${releaseRepository.slug}`;
    const snapshotRepositoryUrl = `${recorder.proxyUrl}/maven/${snapshotRepository.slug}`;

    workerProcess = spawn(
      "pnpm",
      [
        "exec",
        "wrangler",
        "dev",
        "--config",
        wranglerConfigPath,
        "--local",
        "--ip",
        "127.0.0.1",
        "--port",
        String(workerPort),
        "--persist-to",
        persistenceRoot,
      ],
      {
        cwd: repositoryRoot,
        env: sanitizedEnvironment(),
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    workerProcess.stdout.on("data", (chunk) => workerLogs.stdout.push(chunk));
    workerProcess.stderr.on("data", (chunk) => workerLogs.stderr.push(chunk));
    await waitForWorker(workerProcess, workerUrl);

    const publisherEnvironment = (version, label, token) => ({
      MAVEN_IT_GROUP: group,
      MAVEN_IT_VERSION: version,
      MAVEN_IT_ARTIFACT: artifact,
      MAVEN_IT_LABEL: label,
      MAVEN_IT_RELEASE_URL: releaseRepositoryUrl,
      MAVEN_IT_SNAPSHOT_URL: snapshotRepositoryUrl,
      MAVEN_IT_TOKEN_ID: token.tokenId,
      MAVEN_IT_SECRET: token.secret,
      MAVEN_IT_PGP_KEY_ID: signingKey.keyId,
      MAVEN_IT_PGP_PRIVATE_KEY: signingKey.privateKey,
      MAVEN_IT_PGP_PASSPHRASE: signingKey.passphrase,
      MAVEN_IT_SIGNING: "true",
    });

    const releaseBuild = resolve(projectRoot, "publisher-release-one");
    const releaseHome = resolve(runRoot, "gradle-home-publisher-release");
    const releaseRequestStart = recorder.requests.length;
    await runGradle("publisher", ["publish"], {
      label: "gradle-release-publish",
      javaHome,
      userHome: releaseHome,
      environment: {
        ...publisherEnvironment(releaseVersion, "release-one", publisher),
        MAVEN_IT_BUILD_DIR: releaseBuild,
      },
      expectedFailure: false,
      secrets,
    });
    const releaseOutputs = outputsFor(releaseBuild, artifact, releaseVersion);
    assertPublisherOutputs(releaseOutputs, "release publish");
    await assertValidAar(
      releaseOutputs.aar,
      resolve(projectRoot, "release-aar-extracted"),
      javaHome,
    );
    artifacts.release = {
      jarSha256: fileSha256(releaseOutputs.jar),
      sourcesSha256: fileSha256(releaseOutputs.sources),
      javadocSha256: fileSha256(releaseOutputs.javadoc),
      linuxClassifierSha256: fileSha256(releaseOutputs.linuxClassifier),
      moduleSha256: fileSha256(releaseOutputs.module),
      pomSha256: fileSha256(releaseOutputs.pom),
      aarSha256: fileSha256(releaseOutputs.aar),
      aarStructure: ["AndroidManifest.xml", "classes.jar"],
      aarValidZip: true,
      androidCompatibilityClaimed: false,
    };
    const releaseJarPath = pathOf(
      groupPath,
      artifact,
      releaseVersion,
      `${artifact}-${releaseVersion}.jar`,
    );
    ensure(
      recorder.requests
        .slice(releaseRequestStart)
        .some(
          (request) =>
            request.method === "PUT" &&
            request.path === workerMavenPath(releaseRepository.slug, releaseJarPath) &&
            request.status === 201,
        ),
      "release publish did not write the JAR to the release repository",
    );
    ensure(
      !recorder.requests
        .slice(releaseRequestStart)
        .some((request) => request.path.startsWith(`/maven/${snapshotRepository.slug}/`)),
      "release publish unexpectedly used the snapshot repository",
    );

    const releaseModulePath = pathOf(
      groupPath,
      artifact,
      releaseVersion,
      `${artifact}-${releaseVersion}.module`,
    );
    const downloadedReleaseJar = await fetchArtifact(
      recorder.proxyUrl,
      releaseRepository.slug,
      pathOf(groupPath, artifact, releaseVersion, `${artifact}-${releaseVersion}.jar`),
      publisher,
    );
    const downloadedReleaseModule = await fetchArtifact(
      recorder.proxyUrl,
      releaseRepository.slug,
      releaseModulePath,
      publisher,
    );
    ensure(
      downloadedReleaseJar.sha256 === artifacts.release.jarSha256,
      "downloaded release JAR SHA-256 differs from the publisher artifact",
    );
    ensure(
      downloadedReleaseModule.sha256 === artifacts.release.moduleSha256,
      "downloaded release module SHA-256 differs from the publisher artifact",
    );

    const releaseConsumerBuild = resolve(projectRoot, "consumer-release");
    const releaseConsumerHome = resolve(runRoot, "gradle-home-consumer-release");
    const releaseCoordinateCache = gradleModuleCache(releaseConsumerHome, group, artifact);
    ensure(
      !existsSync(releaseCoordinateCache),
      "release consumer cache was not fresh before resolution",
      releaseCoordinateCache,
    );
    await runGradle("consumer", ["--refresh-dependencies", "resolveAll"], {
      label: "gradle-release-consume",
      javaHome,
      userHome: releaseConsumerHome,
      environment: {
        MAVEN_IT_GROUP: group,
        MAVEN_IT_VERSION: releaseVersion,
        MAVEN_IT_ARTIFACT: artifact,
        MAVEN_IT_REPOSITORY_URL: releaseRepositoryUrl,
        MAVEN_IT_TOKEN_ID: publisher.tokenId,
        MAVEN_IT_SECRET: publisher.secret,
        MAVEN_IT_BUILD_DIR: releaseConsumerBuild,
      },
      expectedFailure: false,
      secrets,
    });
    const resolvedReleaseJar = singleDirectFile(
      resolve(releaseConsumerBuild, "resolved"),
      ".jar",
      "release consumer JAR",
    );
    const resolvedReleaseSources = singleFile(
      resolve(releaseConsumerBuild, "resolved/sources"),
      ".jar",
      "release consumer sources",
    );
    const resolvedReleaseJavadoc = singleFile(
      resolve(releaseConsumerBuild, "resolved/javadoc"),
      ".jar",
      "release consumer Javadoc",
    );
    const resolvedReleaseAar = singleFile(
      resolve(releaseConsumerBuild, "resolved/aar"),
      ".aar",
      "release consumer AAR",
    );
    const resolvedReleaseLinuxClassifier = singleFile(
      resolve(releaseConsumerBuild, "resolved/classifier"),
      ".jar",
      "release consumer linux-x86_64 classifier",
    );
    ensure(
      fileSha256(resolvedReleaseJar) === artifacts.release.jarSha256,
      "fresh Gradle consumer received a different release JAR",
    );
    ensure(
      fileSha256(resolvedReleaseSources) === artifacts.release.sourcesSha256,
      "fresh Gradle consumer received different sources",
    );
    ensure(
      fileSha256(resolvedReleaseJavadoc) === artifacts.release.javadocSha256,
      "fresh Gradle consumer received different Javadocs",
    );
    ensure(
      fileSha256(resolvedReleaseAar) === artifacts.release.aarSha256,
      "fresh Gradle consumer received different AAR bytes",
    );
    ensure(
      fileSha256(resolvedReleaseLinuxClassifier) === artifacts.release.linuxClassifierSha256,
      "fresh Gradle consumer received different linux-x86_64 classifier bytes",
    );
    ensure(
      artifacts.release.linuxClassifierSha256 !== artifacts.release.jarSha256,
      "linux-x86_64 classifier bytes are not independent from the main JAR",
    );
    const releaseLinuxClassifierPath = pathOf(
      groupPath,
      artifact,
      releaseVersion,
      `${artifact}-${releaseVersion}-linux-x86_64.jar`,
    );
    ensure(
      recorder.requests.some(
        (request) =>
          request.method === "GET" &&
          request.path === workerMavenPath(releaseRepository.slug, releaseLinuxClassifierPath) &&
          request.status === 200,
      ),
      "Gradle consumer did not GET the linux-x86_64 classifier from the Worker",
    );
    const releaseAarPath = pathOf(
      groupPath,
      `${artifact}-aar`,
      releaseVersion,
      `${artifact}-aar-${releaseVersion}.aar`,
    );
    ensure(
      recorder.requests.some(
        (request) =>
          request.method === "GET" &&
          request.path === workerMavenPath(releaseRepository.slug, releaseAarPath) &&
          request.status === 200,
      ),
      "Gradle consumer did not GET the structural AAR from the Worker",
    );
    ensure(
      requestPaths(
        recorder.requests,
        (request) => request.path === workerMavenPath(releaseRepository.slug, releaseModulePath),
      ).some((request) => request.status === 200),
      "Gradle consumer did not fetch release module metadata from the Worker",
    );

    const crossClientStart = recorder.requests.length;
    const mavenUserHome = resolve(runRoot, "maven-user-home");
    const mavenLocalRepository = resolve(runRoot, "m2-gradle-to-maven");
    const mavenSettingsPath = resolve(runRoot, "maven-settings.xml");
    const mavenCoordinatePath = resolve(mavenLocalRepository, groupPath, artifact, releaseVersion);
    mkdirSync(mavenUserHome, { recursive: true, mode: 0o700 });
    chmodSync(mavenUserHome, 0o700);
    ensure(
      !existsSync(mavenLocalRepository),
      "Maven cross-client local repository was not fresh",
      mavenLocalRepository,
    );
    if (existsSync(localMavenPrewarmCache)) {
      copyDirectory(localMavenPrewarmCache, mavenLocalRepository);
      ensure(
        !existsSync(mavenCoordinatePath),
        "Maven cross-client target coordinate leaked from the tool prewarm",
      );
    }
    modeFile(mavenSettingsPath, isolatedMavenSettings(new URL(recorder.proxyUrl).origin));
    const mavenGetResult = await runCommand(
      "mvn",
      [
        "--batch-mode",
        "--no-transfer-progress",
        "-nsu",
        "-gs",
        mavenSettingsPath,
        "-s",
        mavenSettingsPath,
        `-Duser.home=${mavenUserHome}`,
        `-Dmaven.repo.local=${mavenLocalRepository}`,
        "-Daether.connector.connectTimeout=5000",
        "-Daether.connector.requestTimeout=10000",
        "org.apache.maven.plugins:maven-dependency-plugin:3.11.0:get",
        `-Dartifact=${group}:${artifact}:${releaseVersion}:jar`,
        "-Dtransitive=false",
        `-DremoteRepositories=gradle-cross-client::default::${releaseRepositoryUrl}`,
      ],
      {
        label: "maven-consume-gradle-release",
        env: mavenEnvironment(javaHome, mavenUserHome, {
          MAVEN_IT_TOKEN_ID: publisher.tokenId,
          MAVEN_IT_SECRET: publisher.secret,
        }),
        expectedFailure: false,
        secrets,
        timeoutMs: 180_000,
      },
    );
    ensure(mavenGetResult.exitCode === 0, "Maven cross-client dependency:get failed");
    const mavenDownloadedJar = resolve(mavenCoordinatePath, `${artifact}-${releaseVersion}.jar`);
    ensure(
      existsSync(mavenDownloadedJar),
      "Maven cross-client did not store the Gradle-published JAR",
      mavenDownloadedJar,
    );
    const mavenDownloadedJarSha256 = fileSha256(mavenDownloadedJar);
    ensure(
      mavenDownloadedJarSha256 === artifacts.release.jarSha256,
      "Maven cross-client JAR SHA-256 differs from the Gradle publisher bytes",
    );
    const releaseJarWorkerPath = workerMavenPath(
      releaseRepository.slug,
      pathOf(groupPath, artifact, releaseVersion, `${artifact}-${releaseVersion}.jar`),
    );
    const crossClientGet = recorder.requests
      .slice(crossClientStart)
      .find(
        (request) =>
          request.method === "GET" &&
          request.path === releaseJarWorkerPath &&
          request.status === 200,
      );
    ensure(
      crossClientGet !== undefined,
      "Maven cross-client did not GET the Gradle release JAR from the Worker",
      recorder.requests.slice(crossClientStart),
    );
    const crossClientEvidence = {
      status: "passed",
      direction: "Gradle release -> Maven 3.10.0 dependency:get",
      mavenVersion: "3.10.0",
      mavenDependencyPlugin: "3.11.0",
      settingsFile: relative(repositoryRoot, mavenSettingsPath),
      mavenUserHome: relative(repositoryRoot, mavenUserHome),
      userHomeCommandProperty: `-Duser.home=${mavenUserHome}`,
      userHomeIsRunLocal: true,
      localRepository: relative(repositoryRoot, mavenLocalRepository),
      freshLocalRepository: true,
      userSettingsReused: false,
      coordinate: {
        group,
        artifact,
        version: releaseVersion,
        type: "jar",
        repositorySlug: releaseRepository.slug,
      },
      workerRequest: {
        method: crossClientGet.method,
        path: crossClientGet.path,
        status: crossClientGet.status,
        contentLength: crossClientGet.contentLength,
      },
      gradleArtifactSha256: artifacts.release.jarSha256,
      mavenDownloadedJarSha256,
      hashesMatch: mavenDownloadedJarSha256 === artifacts.release.jarSha256,
      commandLog: {
        command: mavenGetResult.command,
        stdout: mavenGetResult.stdout,
        stderr: mavenGetResult.stderr,
        result: `logs/maven-consume-gradle-release.result.json`,
      },
    };
    const signatureRequest = requestPaths(
      recorder.requests.slice(releaseRequestStart),
      (request) =>
        request.method === "PUT" &&
        request.path.endsWith(`${artifact}-${releaseVersion}.jar.asc`) &&
        request.status >= 200 &&
        request.status < 300,
    )[0];
    ensure(
      signatureRequest !== undefined,
      "Gradle publisher did not upload the signed JAR detached signature",
    );
    const downloadedSignature = await fetchArtifact(
      recorder.proxyUrl,
      releaseRepository.slug,
      signatureRequest.path.slice(`/maven/${releaseRepository.slug}`.length),
      publisher,
    );
    const pgpVerification = await verifyDetachedJarSignature({
      signature: downloadedSignature.bytes,
      jarPath: releaseOutputs.jar,
      publicKeyPath: signingKey.publicKeyPath,
    });
    ensure(
      pgpVerification.keyId.endsWith(signingKey.keyId),
      "detached JAR signature used an unexpected OpenPGP key",
      { expected: signingKey.keyId, actual: pgpVerification.keyId },
    );
    artifacts.release.detachedSignature = {
      path: signatureRequest.path,
      uploadStatus: signatureRequest.status,
      downloadStatus: 200,
      sha256: downloadedSignature.sha256,
      keyId: pgpVerification.keyId,
      verified: pgpVerification.verified,
    };

    const bomBuild = resolve(projectRoot, "publisher-bom");
    const bomRequestStart = recorder.requests.length;
    await runGradle("bom", ["publish"], {
      label: "gradle-bom-publish",
      javaHome,
      userHome: resolve(runRoot, "gradle-home-publisher-bom"),
      environment: {
        MAVEN_IT_GROUP: group,
        MAVEN_IT_VERSION: releaseVersion,
        MAVEN_IT_ARTIFACT: artifact,
        MAVEN_IT_REPOSITORY_URL: releaseRepositoryUrl,
        MAVEN_IT_TOKEN_ID: publisher.tokenId,
        MAVEN_IT_SECRET: publisher.secret,
        MAVEN_IT_BUILD_DIR: bomBuild,
      },
      expectedFailure: false,
      secrets,
    });
    const bomOutputs = bomOutputsFor(bomBuild);
    assertPublisherOutputs(bomOutputs, "BOM publish");
    artifacts.bom = {
      pomSha256: fileSha256(bomOutputs.pom),
      moduleSha256: fileSha256(bomOutputs.module),
    };
    const bomArtifact = `${artifact}-bom`;
    const bomPomPath = pathOf(
      groupPath,
      bomArtifact,
      releaseVersion,
      `${bomArtifact}-${releaseVersion}.pom`,
    );
    const downloadedBomPom = await fetchArtifact(
      recorder.proxyUrl,
      releaseRepository.slug,
      bomPomPath,
      publisher,
    );
    ensure(
      downloadedBomPom.sha256 === fileSha256(bomOutputs.pom),
      "downloaded BOM POM SHA-256 differs from the Gradle publisher bytes",
    );
    const mavenBomLocalRepository = resolve(runRoot, "m2-bom-consumer");
    const mavenBomCoordinatePath = resolve(
      mavenBomLocalRepository,
      groupPath,
      bomArtifact,
      releaseVersion,
    );
    mkdirSync(mavenUserHome, { recursive: true, mode: 0o700 });
    chmodSync(mavenUserHome, 0o700);
    ensure(
      !existsSync(mavenBomCoordinatePath),
      "Maven BOM consumer target coordinate was already cached",
      mavenBomCoordinatePath,
    );
    copyDirectory(mavenLocalRepository, mavenBomLocalRepository);
    rmSync(resolve(mavenBomLocalRepository, groupPath), {
      recursive: true,
      force: true,
    });
    ensure(
      !existsSync(mavenBomCoordinatePath),
      "Maven BOM consumer coordinate cache was not fresh after tooling prewarm",
      mavenBomCoordinatePath,
    );
    const mavenBomGetResult = await runCommand(
      "mvn",
      [
        "--batch-mode",
        "--no-transfer-progress",
        "-nsu",
        "-gs",
        mavenSettingsPath,
        "-s",
        mavenSettingsPath,
        `-Duser.home=${mavenUserHome}`,
        `-Dmaven.repo.local=${mavenBomLocalRepository}`,
        "-Daether.connector.connectTimeout=5000",
        "-Daether.connector.requestTimeout=10000",
        "org.apache.maven.plugins:maven-dependency-plugin:3.11.0:get",
        `-Dartifact=${group}:${bomArtifact}:${releaseVersion}:pom`,
        "-Dtransitive=false",
        `-DremoteRepositories=gradle-cross-client::default::${releaseRepositoryUrl}`,
      ],
      {
        label: "maven-consume-gradle-bom",
        env: mavenEnvironment(javaHome, mavenUserHome, {
          MAVEN_IT_TOKEN_ID: publisher.tokenId,
          MAVEN_IT_SECRET: publisher.secret,
        }),
        expectedFailure: false,
        secrets,
        timeoutMs: 180_000,
      },
    );
    const mavenBomPom = resolve(mavenBomCoordinatePath, `${bomArtifact}-${releaseVersion}.pom`);
    ensure(existsSync(mavenBomPom), "Maven BOM consumer did not store the published POM");
    ensure(
      fileSha256(mavenBomPom) === fileSha256(bomOutputs.pom),
      "Maven BOM consumer POM SHA-256 differs from the Gradle publisher bytes",
    );
    const bomWorkerPath = workerMavenPath(releaseRepository.slug, bomPomPath);
    const bomGetRequest = recorder.requests
      .slice(bomRequestStart)
      .find(
        (request) =>
          request.method === "GET" && request.path === bomWorkerPath && request.status === 200,
      );
    ensure(
      bomGetRequest !== undefined,
      "Maven BOM consumer did not GET the Gradle-published POM",
      recorder.requests.slice(bomRequestStart),
    );
    const bomMavenEvidence = {
      status: "passed",
      direction: "Gradle java-platform BOM -> Maven 3.10.0 dependency:get",
      coordinate: {
        group,
        artifact: bomArtifact,
        version: releaseVersion,
        type: "pom",
        repositorySlug: releaseRepository.slug,
      },
      gradlePomSha256: fileSha256(bomOutputs.pom),
      gradleModuleSha256: fileSha256(bomOutputs.module),
      mavenDownloadedPomSha256: fileSha256(mavenBomPom),
      hashesMatch: fileSha256(mavenBomPom) === fileSha256(bomOutputs.pom),
      localRepository: relative(repositoryRoot, mavenBomLocalRepository),
      mavenUserHome: relative(repositoryRoot, mavenUserHome),
      userHomeCommandProperty: `-Duser.home=${mavenUserHome}`,
      userHomeIsRunLocal: true,
      freshLocalRepository: true,
      targetCoordinateFresh: true,
      toolingCachePrewarmedFromMavenConsumer: true,
      workerRequest: {
        method: bomGetRequest.method,
        path: bomGetRequest.path,
        status: bomGetRequest.status,
      },
      commandLog: {
        command: mavenBomGetResult.command,
        stdout: mavenBomGetResult.stdout,
        stderr: mavenBomGetResult.stderr,
        result: "logs/maven-consume-gradle-bom.result.json",
      },
    };
    modeJson(resolve(reportRoot, "cross-client.json"), {
      gradleToMaven: crossClientEvidence,
      bomToMaven: bomMavenEvidence,
    });

    const missingClassifier = `missing-${randomBytes(4).toString("hex")}`;
    const classifierProbeHome = resolve(runRoot, "gradle-home-missing-classifier");
    const classifierProbeStart = recorder.requests.length;
    const classifierProbeResult = await runGradle("auth-probe", ["probeClassifier"], {
      label: "gradle-missing-classifier",
      javaHome,
      userHome: classifierProbeHome,
      environment: {
        MAVEN_IT_GROUP: group,
        MAVEN_IT_VERSION: releaseVersion,
        MAVEN_IT_ARTIFACT: artifact,
        MAVEN_IT_CLASSIFIER: missingClassifier,
        MAVEN_IT_REPOSITORY_URL: releaseRepositoryUrl,
        MAVEN_IT_TOKEN_ID: publisher.tokenId,
        MAVEN_IT_SECRET: publisher.secret,
        MAVEN_IT_BUILD_DIR: resolve(projectRoot, "missing-classifier-probe"),
      },
      expectedFailure: true,
      secrets,
    });
    const missingClassifierPath = pathOf(
      groupPath,
      artifact,
      releaseVersion,
      `${artifact}-${releaseVersion}-${missingClassifier}.jar`,
    );
    ensure(
      recorder.requests
        .slice(classifierProbeStart)
        .some(
          (request) =>
            request.method === "GET" &&
            request.path === workerMavenPath(releaseRepository.slug, missingClassifierPath) &&
            request.status === 404,
        ),
      "missing classifier did not produce the expected Worker GET 404",
    );
    ensure(
      classifierProbeResult.combined.includes(
        `${artifact}-${releaseVersion}-${missingClassifier}.jar`,
      ),
      "missing classifier path was not visible in the Gradle failure",
    );
    const classifierProbeCache = gradleModuleCache(classifierProbeHome, group, artifact);
    const cachedMissingClassifierFiles = findFiles(
      classifierProbeCache,
      `${missingClassifier}.jar`,
    );
    ensure(
      cachedMissingClassifierFiles.length === 0,
      "missing classifier was incorrectly cached by the Gradle consumer",
      cachedMissingClassifierFiles,
    );
    const classifierEvidence = {
      status: "passed",
      classifier: "linux-x86_64",
      artifactPath: releaseLinuxClassifierPath,
      sha256: artifacts.release.linuxClassifierSha256,
      independentFromMainJar: true,
      workerGetStatus: 200,
      missingClassifier,
      missingClassifierPath,
      missingClassifierWorkerStatus: 404,
      missingClassifierCached: false,
    };
    modeJson(resolve(reportRoot, "classifier.json"), classifierEvidence);

    const releaseRequestsBeforeRetry = recorder.requests.length;
    const retryBuild = resolve(projectRoot, "publisher-release-retry");
    await runGradle("publisher", ["publish"], {
      label: "gradle-identical-retry",
      javaHome,
      userHome: resolve(runRoot, "gradle-home-publisher-retry"),
      environment: {
        ...publisherEnvironment(releaseVersion, "release-one", publisher),
        MAVEN_IT_BUILD_DIR: retryBuild,
        MAVEN_IT_SIGNING: "false",
      },
      expectedFailure: false,
      secrets,
    });
    const retryOutputs = outputsFor(retryBuild, artifact, releaseVersion);
    ensure(
      fileSha256(retryOutputs.jar) === artifacts.release.jarSha256,
      "identical retry rebuilt a different JAR",
    );
    ensure(
      recorder.requests
        .slice(releaseRequestsBeforeRetry)
        .some(
          (request) =>
            request.method === "PUT" &&
            request.path === workerMavenPath(releaseRepository.slug, releaseJarPath) &&
            request.status === 204,
        ),
      "identical retry did not receive HTTP 204 for the unchanged JAR",
    );

    const challengeStart = recorder.requests.length;
    const challengeResult = await runGradle("auth-probe", ["probePrivateRepository"], {
      label: "gradle-private-401-challenge",
      javaHome,
      userHome: resolve(runRoot, "gradle-home-auth-challenge"),
      environment: {
        MAVEN_IT_GROUP: group,
        MAVEN_IT_VERSION: releaseVersion,
        MAVEN_IT_ARTIFACT: artifact,
        MAVEN_IT_REPOSITORY_URL: releaseRepositoryUrl,
        MAVEN_IT_BUILD_DIR: resolve(projectRoot, "auth-challenge"),
      },
      expectedFailure: true,
      secrets,
    });
    const challengeRequests = recorder.requests.slice(challengeStart);
    ensure(
      challengeRequests.some(
        (request) =>
          request.status === 401 &&
          typeof request.wwwAuthenticate === "string" &&
          request.wwwAuthenticate.includes('Basic realm="maven-serverless"'),
      ),
      "Gradle did not receive the private Basic authentication challenge",
      challengeRequests,
    );
    ensure(
      /401/u.test(challengeResult.combined),
      "Gradle 401 challenge failure was not visible in the client result",
    );

    const badCredentialStart = recorder.requests.length;
    const badCredentialResult = await runGradle("auth-probe", ["probePrivateRepository"], {
      label: "gradle-bad-credential",
      javaHome,
      userHome: resolve(runRoot, "gradle-home-bad-credential"),
      environment: {
        MAVEN_IT_GROUP: group,
        MAVEN_IT_VERSION: releaseVersion,
        MAVEN_IT_ARTIFACT: artifact,
        MAVEN_IT_REPOSITORY_URL: releaseRepositoryUrl,
        MAVEN_IT_TOKEN_ID: publisher.tokenId,
        MAVEN_IT_SECRET: badSecret,
        MAVEN_IT_BUILD_DIR: resolve(projectRoot, "bad-credential"),
      },
      expectedFailure: true,
      secrets,
    });
    ensure(
      recorder.requests.slice(badCredentialStart).some((request) => request.status === 401),
      "bad Gradle credentials did not receive HTTP 401",
    );
    ensure(
      /401/u.test(badCredentialResult.combined),
      "bad credential failure was not visible in the Gradle result",
    );

    const readOnlyStart = recorder.requests.length;
    const readOnlyResult = await runGradle("publisher", ["publish"], {
      label: "gradle-read-only-publish",
      javaHome,
      userHome: resolve(runRoot, "gradle-home-read-only"),
      environment: {
        ...publisherEnvironment(`${releaseVersion}.readonly`, "readonly", readOnly),
        MAVEN_IT_BUILD_DIR: resolve(projectRoot, "read-only-attempt"),
      },
      expectedFailure: true,
      secrets,
    });
    ensure(
      recorder.requests
        .slice(readOnlyStart)
        .some((request) => request.method === "PUT" && request.status === 403),
      "read-only Gradle publish did not receive HTTP 403",
    );
    ensure(
      /403/u.test(readOnlyResult.combined),
      "read-only failure was not visible in the Gradle result",
    );

    const narrowStart = recorder.requests.length;
    const narrowResult = await runGradle(
      "publisher",
      ["publishMavenJavaPublicationToIntegrationRepository"],
      {
        label: "gradle-narrow-scope-publish",
        javaHome,
        userHome: resolve(runRoot, "gradle-home-narrow-scope"),
        environment: {
          ...publisherEnvironment(narrowVersion, "narrow", narrow),
          MAVEN_IT_BUILD_DIR: resolve(projectRoot, "narrow-scope-attempt"),
        },
        expectedFailure: true,
        secrets,
      },
    );
    const narrowJarPath = pathOf(
      groupPath,
      artifact,
      narrowVersion,
      `${artifact}-${narrowVersion}.jar`,
    );
    const narrowMainPut = recorder.requests
      .slice(narrowStart)
      .find(
        (request) =>
          request.method === "PUT" &&
          request.path === workerMavenPath(releaseRepository.slug, narrowJarPath) &&
          (request.status === 201 || request.status === 204),
      );
    ensure(
      narrowMainPut !== undefined,
      "narrow-scope publish did not successfully write the granted main JAR",
    );
    const narrowMetadataGet = recorder.requests
      .slice(narrowStart)
      .find(
        (request) =>
          request.method === "GET" &&
          request.path === workerMavenPath(releaseRepository.slug, narrowParentMetadataPath) &&
          request.status === 200,
      );
    ensure(
      narrowMetadataGet !== undefined,
      "narrow-scope publish could not read the existing parent metadata",
    );
    const narrowMetadataPut = recorder.requests
      .slice(narrowStart)
      .find(
        (request) =>
          request.method === "PUT" &&
          request.path === workerMavenPath(releaseRepository.slug, narrowParentMetadataPath) &&
          request.status === 403,
      );
    ensure(
      narrowMetadataPut !== undefined,
      "narrow-scope publish did not reject parent GA metadata with HTTP 403",
    );
    ensure(
      /403/u.test(narrowResult.combined),
      "narrow-scope failure was not visible in the Gradle result",
    );

    const snapshotMetadataPath = `/${groupPath}/${artifact}/${snapshotBaseVersion}/maven-metadata.xml`;
    const snapshotMetadataWorkerPath = workerMavenPath(
      snapshotRepository.slug,
      snapshotMetadataPath,
    );
    const firstSnapshotBuild = resolve(projectRoot, "publisher-snapshot-one");
    const firstSnapshotMetadataStart = recorder.requests.length;
    await runGradle("publisher", ["publish"], {
      label: "gradle-snapshot-one",
      javaHome,
      userHome: resolve(runRoot, "gradle-home-publisher-snapshot-one"),
      environment: {
        ...publisherEnvironment(snapshotBaseVersion, "snapshot-one", publisher),
        MAVEN_IT_BUILD_DIR: firstSnapshotBuild,
      },
      expectedFailure: false,
      secrets,
    });
    const firstSnapshotOutputs = outputsFor(firstSnapshotBuild, artifact, snapshotBaseVersion);
    assertPublisherOutputs(firstSnapshotOutputs, "first SNAPSHOT publish");
    const firstSnapshotCaptures = recorder.metadataCapture.filter(
      (capture) =>
        capture.path === snapshotMetadataWorkerPath &&
        capture.requestId > firstSnapshotMetadataStart &&
        capture.status >= 200 &&
        capture.status < 300,
    );
    ensure(
      firstSnapshotCaptures.length >= 1,
      "first Gradle SNAPSHOT publish did not PUT snapshot metadata",
    );
    const firstSnapshotMetadata = parseSnapshotMetadata(
      readFileSync(resolve(repositoryRoot, firstSnapshotCaptures.at(-1).file)),
      "first SNAPSHOT",
    );
    const snapshotVersionPrefix = snapshotBaseVersion.slice(0, -"-SNAPSHOT".length);
    const firstSnapshotResolved =
      `${snapshotVersionPrefix}-${firstSnapshotMetadata.timestamp}-` +
      firstSnapshotMetadata.buildNumber;
    const firstSnapshotJarPath = pathOf(
      groupPath,
      artifact,
      snapshotBaseVersion,
      `${artifact}-${firstSnapshotResolved}.jar`,
    );
    ensure(
      recorder.requests
        .slice(firstSnapshotMetadataStart)
        .some(
          (request) =>
            request.method === "PUT" &&
            request.path === workerMavenPath(snapshotRepository.slug, firstSnapshotJarPath) &&
            request.status === 201,
        ),
      "first SNAPSHOT publish did not write the JAR to the snapshot repository",
    );
    const firstSnapshotEnd = recorder.requests.length;
    ensure(
      !recorder.requests
        .slice(firstSnapshotMetadataStart, firstSnapshotEnd)
        .some((request) => request.path.startsWith(`/maven/${releaseRepository.slug}/`)),
      "first SNAPSHOT publish unexpectedly used the release repository",
    );
    for (const [extension, classifier] of [
      ["jar", null],
      ["module", null],
      ["jar", "sources"],
      ["jar", "javadoc"],
    ]) {
      ensure(
        firstSnapshotMetadata.versions.some(
          (entry) =>
            entry.extension === extension &&
            entry.classifier === classifier &&
            entry.value === firstSnapshotResolved,
        ),
        `first SNAPSHOT metadata lacks ${extension}/${classifier ?? "none"}`,
        firstSnapshotMetadata.versions,
      );
    }

    const firstSnapshotConsumerBuild = resolve(projectRoot, "consumer-snapshot-one");
    await runGradle("consumer", ["--refresh-dependencies", "resolveAll"], {
      label: "gradle-snapshot-one-consume",
      javaHome,
      userHome: resolve(runRoot, "gradle-home-consumer-snapshot-one"),
      environment: {
        MAVEN_IT_GROUP: group,
        MAVEN_IT_VERSION: snapshotBaseVersion,
        MAVEN_IT_ARTIFACT: artifact,
        MAVEN_IT_REPOSITORY_URL: snapshotRepositoryUrl,
        MAVEN_IT_TOKEN_ID: publisher.tokenId,
        MAVEN_IT_SECRET: publisher.secret,
        MAVEN_IT_BUILD_DIR: firstSnapshotConsumerBuild,
      },
      expectedFailure: false,
      secrets,
    });
    const consumedFirstSnapshotJar = singleDirectFile(
      resolve(firstSnapshotConsumerBuild, "resolved"),
      ".jar",
      "first SNAPSHOT consumer JAR",
    );
    ensure(
      fileSha256(consumedFirstSnapshotJar) === fileSha256(firstSnapshotOutputs.jar),
      "first fresh snapshot consumer received different JAR bytes",
    );

    const secondSnapshotBuild = resolve(projectRoot, "publisher-snapshot-two");
    const secondSnapshotMetadataStart = recorder.requests.length;
    await runGradle("publisher", ["publish"], {
      label: "gradle-snapshot-two",
      javaHome,
      userHome: resolve(runRoot, "gradle-home-publisher-snapshot-two"),
      environment: {
        ...publisherEnvironment(snapshotBaseVersion, "snapshot-two", publisher),
        MAVEN_IT_BUILD_DIR: secondSnapshotBuild,
      },
      expectedFailure: false,
      secrets,
    });
    const secondSnapshotOutputs = outputsFor(secondSnapshotBuild, artifact, snapshotBaseVersion);
    assertPublisherOutputs(secondSnapshotOutputs, "second SNAPSHOT publish");
    const firstSnapshotJarSha256 = fileSha256(firstSnapshotOutputs.jar);
    const secondSnapshotJarSha256 = fileSha256(secondSnapshotOutputs.jar);
    ensure(
      firstSnapshotJarSha256 !== secondSnapshotJarSha256,
      "the two SNAPSHOT publishes produced identical main JAR bytes",
    );

    const secondSnapshotCaptures = recorder.metadataCapture.filter(
      (capture) =>
        capture.path === snapshotMetadataWorkerPath &&
        capture.requestId > secondSnapshotMetadataStart &&
        capture.status >= 200 &&
        capture.status < 300,
    );
    ensure(
      secondSnapshotCaptures.length >= 1,
      "second Gradle SNAPSHOT publish did not PUT snapshot metadata",
    );
    const latestSnapshotCapture = secondSnapshotCaptures.at(-1);
    const latestSnapshotMetadataBytes = readFileSync(
      resolve(repositoryRoot, latestSnapshotCapture.file),
    );
    const secondSnapshotMetadata = parseSnapshotMetadata(
      latestSnapshotMetadataBytes,
      "second SNAPSHOT",
    );
    ensure(
      secondSnapshotMetadata.buildNumber > firstSnapshotMetadata.buildNumber,
      "second SNAPSHOT buildNumber did not increase",
      {
        first: firstSnapshotMetadata.buildNumber,
        second: secondSnapshotMetadata.buildNumber,
      },
    );
    const secondSnapshotResolvedForPath =
      `${snapshotVersionPrefix}-${secondSnapshotMetadata.timestamp}-` +
      secondSnapshotMetadata.buildNumber;
    const secondSnapshotJarPath = pathOf(
      groupPath,
      artifact,
      snapshotBaseVersion,
      `${artifact}-${secondSnapshotResolvedForPath}.jar`,
    );
    ensure(
      recorder.requests
        .slice(secondSnapshotMetadataStart)
        .some(
          (request) =>
            request.method === "PUT" &&
            request.path === workerMavenPath(snapshotRepository.slug, secondSnapshotJarPath) &&
            request.status === 201,
        ),
      "second SNAPSHOT publish did not write a new JAR to the snapshot repository",
    );
    ensure(
      !recorder.requests
        .slice(secondSnapshotMetadataStart)
        .some((request) => request.path.startsWith(`/maven/${releaseRepository.slug}/`)),
      "second SNAPSHOT publish unexpectedly used the release repository",
    );
    const downloadedSnapshotMetadata = await fetchArtifact(
      recorder.proxyUrl,
      snapshotRepository.slug,
      snapshotMetadataPath,
      publisher,
    );
    ensure(
      downloadedSnapshotMetadata.sha256 === latestSnapshotCapture.sha256,
      "stored SNAPSHOT metadata bytes differ from the final Gradle PUT",
      {
        put: latestSnapshotCapture.sha256,
        get: downloadedSnapshotMetadata.sha256,
      },
    );

    const resolvedSnapshotVersion =
      `${snapshotVersionPrefix}-${secondSnapshotMetadata.timestamp}-` +
      secondSnapshotMetadata.buildNumber;
    const snapshotJarVersion = snapshotVersionFor(
      secondSnapshotMetadata,
      "jar",
      null,
      "second SNAPSHOT",
    );
    const snapshotModuleVersion = snapshotVersionFor(
      secondSnapshotMetadata,
      "module",
      null,
      "second SNAPSHOT",
    );
    const snapshotSourcesVersion = snapshotVersionFor(
      secondSnapshotMetadata,
      "jar",
      "sources",
      "second SNAPSHOT",
    );
    const snapshotJavadocVersion = snapshotVersionFor(
      secondSnapshotMetadata,
      "jar",
      "javadoc",
      "second SNAPSHOT",
    );
    ensure(
      snapshotJarVersion === resolvedSnapshotVersion,
      "second SNAPSHOT JAR value does not match snapshot timestamp/buildNumber",
    );

    const downloadedSecondSnapshotJar = await fetchArtifact(
      recorder.proxyUrl,
      snapshotRepository.slug,
      `/${groupPath}/${artifact}/${snapshotBaseVersion}/${artifact}-${snapshotJarVersion}.jar`,
      publisher,
    );
    const downloadedSecondSnapshotModule = await fetchArtifact(
      recorder.proxyUrl,
      snapshotRepository.slug,
      `/${groupPath}/${artifact}/${snapshotBaseVersion}/${artifact}-${snapshotModuleVersion}.module`,
      publisher,
    );
    ensure(
      downloadedSecondSnapshotJar.sha256 === secondSnapshotJarSha256,
      "second SNAPSHOT JAR download hash differs from the publisher artifact",
    );
    ensure(
      downloadedSecondSnapshotModule.sha256 === fileSha256(secondSnapshotOutputs.module),
      "second SNAPSHOT module download hash differs from the publisher artifact",
    );

    const secondSnapshotConsumerBuild = resolve(projectRoot, "consumer-snapshot-two");
    const secondSnapshotConsumerCache = gradleModuleCache(
      resolve(runRoot, "gradle-home-consumer-snapshot-two"),
      group,
      artifact,
    );
    ensure(
      !existsSync(secondSnapshotConsumerCache),
      "second SNAPSHOT consumer cache was not fresh",
      secondSnapshotConsumerCache,
    );
    await runGradle("consumer", ["--refresh-dependencies", "resolveAll"], {
      label: "gradle-snapshot-two-consume",
      javaHome,
      userHome: resolve(runRoot, "gradle-home-consumer-snapshot-two"),
      environment: {
        MAVEN_IT_GROUP: group,
        MAVEN_IT_VERSION: snapshotBaseVersion,
        MAVEN_IT_ARTIFACT: artifact,
        MAVEN_IT_REPOSITORY_URL: snapshotRepositoryUrl,
        MAVEN_IT_TOKEN_ID: publisher.tokenId,
        MAVEN_IT_SECRET: publisher.secret,
        MAVEN_IT_BUILD_DIR: secondSnapshotConsumerBuild,
      },
      expectedFailure: false,
      secrets,
    });
    const consumedSecondSnapshotJar = singleDirectFile(
      resolve(secondSnapshotConsumerBuild, "resolved"),
      ".jar",
      "second SNAPSHOT consumer JAR",
    );
    const consumedSecondSnapshotSources = singleFile(
      resolve(secondSnapshotConsumerBuild, "resolved/sources"),
      ".jar",
      "second SNAPSHOT consumer sources",
    );
    const consumedSecondSnapshotJavadoc = singleFile(
      resolve(secondSnapshotConsumerBuild, "resolved/javadoc"),
      ".jar",
      "second SNAPSHOT consumer Javadoc",
    );
    ensure(
      fileSha256(consumedSecondSnapshotJar) === secondSnapshotJarSha256,
      "fresh second SNAPSHOT consumer received stale JAR bytes",
    );
    ensure(
      fileSha256(consumedSecondSnapshotSources) === fileSha256(secondSnapshotOutputs.sources),
      "fresh second SNAPSHOT consumer received stale sources",
    );
    ensure(
      fileSha256(consumedSecondSnapshotJavadoc) === fileSha256(secondSnapshotOutputs.javadoc),
      "fresh second SNAPSHOT consumer received stale Javadocs",
    );

    artifacts.snapshot = {
      firstJarSha256: firstSnapshotJarSha256,
      secondJarSha256: secondSnapshotJarSha256,
      secondModuleSha256: fileSha256(secondSnapshotOutputs.module),
      metadataSha256: downloadedSnapshotMetadata.sha256,
      firstBuildNumber: firstSnapshotMetadata.buildNumber,
      secondBuildNumber: secondSnapshotMetadata.buildNumber,
      repository: {
        slug: snapshotRepository.slug,
        versionPolicy: snapshotRepository.versionPolicy,
        allowRedeploy: snapshotRepository.allowRedeploy,
        twoPublishWindowsCovered: true,
      },
      snapshotVersions: secondSnapshotMetadata.versions,
      resolvedValues: {
        jar: snapshotJarVersion,
        module: snapshotModuleVersion,
        sources: snapshotSourcesVersion,
        javadoc: snapshotJavadocVersion,
      },
    };
    assertAllFixtureProjectCachesAbsent();
    const gradleWrapperCommands = commands.filter((command) =>
      command.command.includes("/gradlew "),
    );
    ensure(
      gradleWrapperCommands.every(
        (command) =>
          command.command.includes("--gradle-user-home") &&
          command.command.includes("--project-cache-dir") &&
          command.command.includes("--no-build-cache"),
      ),
      "not every Gradle wrapper invocation declared isolated home/cache flags",
      gradleWrapperCommands,
    );

    const statusCounts = Object.fromEntries(
      [...new Set(recorder.requests.map((request) => request.status))]
        .sort((left, right) => left - right)
        .map((status) => [
          String(status),
          recorder.requests.filter((request) => request.status === status).length,
        ]),
    );
    const report = {
      status: "passed",
      runId,
      versions: {
        node: process.version,
        javaHome,
        gradle: "9.8.2",
        maven: "3.10.0",
        mavenDependencyPlugin: "3.11.0",
        openpgp: openpgpVersion,
        wrapperDistributionUrl: "https://services.gradle.org/distributions/gradle-9.8.2-bin.zip",
        wrapperSha256: expectedGradleSha256,
      },
      isolation: {
        runRoot: relative(repositoryRoot, runRoot),
        workerConfig: relative(repositoryRoot, wranglerConfigPath),
        workerPersistence: relative(repositoryRoot, persistenceRoot),
        credentials: relative(repositoryRoot, credentialsPath),
        gradleHomesUnderRun: true,
        userGradleHomeUsed: false,
        userMavenSettingsUsed: false,
        isolatedMavenSettingsUsed: true,
        mavenLocalRepositoryFresh: true,
        mavenLocalConfigured: false,
        mavenUserHome: relative(repositoryRoot, mavenUserHome),
        projectCachesUnderRun: true,
        fixtureProjectCachesAbsent: true,
        gradleWrapperCalls: gradleWrapperCommands.length,
        allGradleWrapperCallsIsolated: true,
      },
      fixtures: {
        repositories: [
          {
            slug: releaseRepository.slug,
            versionPolicy: releaseRepository.versionPolicy,
            allowRedeploy: releaseRepository.allowRedeploy,
          },
          {
            slug: snapshotRepository.slug,
            versionPolicy: snapshotRepository.versionPolicy,
            allowRedeploy: snapshotRepository.allowRedeploy,
          },
        ],
        group,
        artifact,
        releaseVersion,
        snapshotBaseVersion,
      },
      assertions: {
        total: checks.length,
        passed: checks.filter((check) => check.ok).length,
      },
      requests: {
        total: recorder.requests.length,
        statusCounts,
        methods: [...new Set(recorder.requests.map((request) => request.method))].sort(),
        transcript: "requests.json",
      },
      limitations: [
        "AAR validation covers ZIP structure, manifest/classes entries, and raw byte transport; no Android runtime compatibility is claimed.",
        "BOM validation covers Gradle java-platform publication plus fresh Maven POM transport, not semantic versionless platform import.",
      ],
      accessControl: {
        narrowGrantPrefix: narrowPrefix,
        narrowParentMetadataGrant: narrowParentMetadataPath.slice(1),
        narrowMainJarPutStatus: narrowMainPut.status,
        parentGaMetadataGetStatus: narrowMetadataGet.status,
        parentGaMetadataPutStatus: narrowMetadataPut.status,
      },
      artifacts,
      crossClient: {
        gradleToMaven: crossClientEvidence,
        bomToMaven: bomMavenEvidence,
      },
      classifier: classifierEvidence,
      commands,
      metadataCaptureFiles,
    };
    modeJson(resolve(reportRoot, "summary.json"), report, 0o600);
    modeJson(resolve(reportRoot, "requests.json"), recorder.requests, 0o600);
    modeJson(resolve(reportRoot, "checks.json"), checks, 0o600);
    console.log(
      JSON.stringify({
        status: "passed",
        report: relative(repositoryRoot, resolve(reportRoot, "summary.json")),
        assertions: report.assertions,
        requests: recorder.requests.length,
        statusCounts,
      }),
    );
  } catch (error) {
    const safeMessage = sanitizeOutput(
      error instanceof Error ? error.message : "Gradle client harness failed",
      secrets,
    );
    const failureReport = {
      status: "failed",
      runId,
      message: safeMessage,
      assertions: {
        total: checks.length,
        passed: checks.filter((check) => check.ok).length,
        failed: checks.filter((check) => !check.ok).length,
      },
      commands,
      requestsFile: "requests.json",
    };
    modeJson(resolve(reportRoot, "summary.json"), failureReport, 0o600);
    modeFile(resolve(reportRoot, "checks.json"), `${JSON.stringify(checks, null, 2)}\n`);
    if (recorder !== null) {
      modeJson(resolve(reportRoot, "requests.json"), recorder.requests, 0o600);
    }
    console.error(
      JSON.stringify({
        status: "failed",
        report: relative(repositoryRoot, resolve(reportRoot, "summary.json")),
        message: safeMessage,
      }),
    );
    process.exitCode = 1;
  } finally {
    if (recorder !== null) {
      await recorder.close();
    }
    if (workerProcess !== null) {
      await terminateProcessGroup(workerProcess);
      modeFile(
        resolve(logRoot, "worker.stdout.log"),
        sanitizeOutput(Buffer.concat(workerLogs.stdout).toString("utf8"), secrets),
      );
      modeFile(
        resolve(logRoot, "worker.stderr.log"),
        sanitizeOutput(Buffer.concat(workerLogs.stderr).toString("utf8"), secrets),
      );
    }
  }
}

await main();
