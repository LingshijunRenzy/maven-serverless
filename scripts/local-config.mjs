import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";

export const repositoryRoot = resolve(import.meta.dirname, "..");
export const localConfigPath = resolve(repositoryRoot, "wrangler.local.jsonc");
export const persistencePath = resolve(repositoryRoot, ".state/dev");
export const developmentVarsPath = resolve(repositoryRoot, ".dev.vars");
export const fixtureDirectory = resolve(repositoryRoot, ".state/local-fixtures");
export const credentialsPath = resolve(fixtureDirectory, "credentials.json");

const loopbackHosts = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
export const CLOUD_CREDENTIAL_VARIABLES = [
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_API_KEY",
  "CLOUDFLARE_EMAIL",
  "CLOUDFLARE_API_BASE_URL",
  "CF_API_TOKEN",
  "CF_ACCOUNT_ID",
];

export function buildChildEnvironment(source = process.env) {
  const environment = { ...source };
  for (const name of CLOUD_CREDENTIAL_VARIABLES) {
    delete environment[name];
  }
  environment.NO_COLOR = "1";
  environment.FORCE_COLOR = "0";
  environment.WRANGLER_SEND_METRICS = "false";
  return environment;
}

export function loadLocalConfig() {
  let config;
  try {
    config = JSON.parse(readFileSync(localConfigPath, "utf8"));
  } catch {
    throw new Error("wrangler.local.jsonc must be valid JSON");
  }

  if (
    config.name !== "maven-serverless-local" ||
    config.main !== "src/index.tsx" ||
    config.env !== undefined
  ) {
    throw new Error("local Worker identity or entrypoint is invalid");
  }
  if (config.vars?.ENVIRONMENT !== "local") {
    throw new Error("local config must set ENVIRONMENT=local");
  }

  let origin;
  try {
    origin = new URL(config.vars?.APP_ORIGIN);
  } catch {
    throw new Error("local APP_ORIGIN is invalid");
  }
  if (
    origin.protocol !== "http:" ||
    !loopbackHosts.has(origin.hostname) ||
    origin.port !== "8787" ||
    origin.pathname !== "/" ||
    origin.search !== "" ||
    origin.hash !== ""
  ) {
    throw new Error("local APP_ORIGIN must be the 127.0.0.1 loopback origin on port 8787");
  }

  const d1 = Array.isArray(config.d1_databases)
    ? config.d1_databases.find((binding) => binding?.binding === "DB")
    : undefined;
  if (
    d1?.database_name !== "maven-local" ||
    d1?.database_id !== "00000000-0000-0000-0000-000000000001"
  ) {
    throw new Error("local DB binding must target the isolated maven-local database");
  }
  const r2 = Array.isArray(config.r2_buckets)
    ? config.r2_buckets.find((binding) => binding?.binding === "R2_ARTIFACTS")
    : undefined;
  if (r2?.bucket_name !== "maven-local") {
    throw new Error("local R2 binding must target the isolated maven-local bucket");
  }
  if (
    config.assets?.directory !== "dist/client" ||
    config.assets?.binding !== "ASSETS" ||
    config.assets?.run_worker_first !== true ||
    config.assets?.not_found_handling !== "none"
  ) {
    throw new Error("local assets routing is not fail-closed");
  }

  return config;
}

export function validateBootstrapSecret(value) {
  if (typeof value !== "string") {
    return false;
  }
  const bytes = Buffer.from(value, "utf8");
  return (
    bytes.byteLength >= 32 &&
    bytes.byteLength <= 512 &&
    !Array.from(value).some((character) => {
      const code = character.charCodeAt(0);
      return code <= 31 || code === 127;
    }) &&
    new Set(bytes).size >= 16
  );
}

export function parseBootstrapSecret(contents) {
  const values = [];
  for (const line of contents.split(/\r?\n/u)) {
    const match = /^\s*BOOTSTRAP_SECRET\s*=\s*(.*?)\s*$/u.exec(line);
    if (match === null) {
      continue;
    }
    let value = match[1] ?? "";
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    values.push(value);
  }
  if (values.length > 1) {
    throw new Error(".dev.vars contains multiple BOOTSTRAP_SECRET entries");
  }
  return values[0];
}

export function ensureBootstrapSecretFile() {
  mkdirSync(repositoryRoot, { recursive: true });
  if (!existsSync(developmentVarsPath)) {
    const fd = openSync(developmentVarsPath, "wx", 0o600);
    try {
      writeFileSync(fd, `BOOTSTRAP_SECRET=${randomBootstrapSecret()}\n`, {
        encoding: "utf8",
      });
    } finally {
      closeSync(fd);
    }
  }

  let contents = readFileSync(developmentVarsPath, "utf8");
  let secret = parseBootstrapSecret(contents);
  if (secret === undefined) {
    const suffix = contents === "" || contents.endsWith("\n") ? "" : "\n";
    writeFileSync(developmentVarsPath, `${suffix}BOOTSTRAP_SECRET=${randomBootstrapSecret()}\n`, {
      encoding: "utf8",
      flag: "a",
      mode: 0o600,
    });
    contents = readFileSync(developmentVarsPath, "utf8");
    secret = parseBootstrapSecret(contents);
  }
  chmodSync(developmentVarsPath, 0o600);
  if (!validateBootstrapSecret(secret)) {
    throw new Error(".dev.vars contains an invalid BOOTSTRAP_SECRET; it was not overwritten");
  }
}

export function randomBootstrapSecret() {
  return randomBytes(32).toString("base64url");
}

export function runDoctor(scope = "full") {
  if (scope === "full") {
    run("node", ["scripts/doctor.mjs"]);
    return;
  }
  if (scope !== "runtime") {
    throw new Error("Doctor scope must be runtime or full");
  }

  const packageJson = JSON.parse(readFileSync(resolve(repositoryRoot, "package.json"), "utf8"));
  const pinnedNodeVersion = readFileSync(resolve(repositoryRoot, ".node-version"), "utf8").trim();
  const expected = {
    node: `v${pinnedNodeVersion}`,
    pnpm: "10.32.1",
    wrangler: packageJson.devDependencies?.wrangler,
  };
  const actual = {
    node: process.version,
    pnpm: run("pnpm", ["--version"], { capture: true }).trim(),
    wrangler: run("pnpm", ["exec", "wrangler", "--version"], { capture: true })
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .find((line) => /^[0-9]+\.[0-9]+\.[0-9]+$/u.test(line)),
  };
  const failures = [];
  if (packageJson.engines?.node !== pinnedNodeVersion) {
    failures.push(".node-version and package.json engines.node do not match");
  }
  if (
    packageJson.engines?.pnpm !== expected.pnpm ||
    packageJson.packageManager?.split("+", 1)[0] !== `pnpm@${expected.pnpm}`
  ) {
    failures.push("packageManager and engines.pnpm must match pnpm 10.32.1");
  }
  if (
    typeof expected.wrangler !== "string" ||
    !/^[0-9]+\.[0-9]+\.[0-9]+$/u.test(expected.wrangler)
  ) {
    failures.push("Wrangler must be pinned to an exact version in devDependencies");
  }
  for (const name of ["node", "pnpm", "wrangler"]) {
    if (actual[name] !== expected[name]) {
      failures.push(`${name} ${actual[name] ?? "<missing>"}; expected ${expected[name]}`);
    }
  }
  if (failures.length > 0) {
    throw new Error(failures.join("\n"));
  }
  console.log(
    JSON.stringify({ scope, actual, expected, packageManager: packageJson.packageManager }),
  );
}

export function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: repositoryRoot,
    encoding: "utf8",
    env: buildChildEnvironment(),
    stdio: options.capture ? "pipe" : "inherit",
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  if (result.status !== 0) {
    const details = options.capture ? `\n${result.stdout ?? ""}${result.stderr ?? ""}`.trim() : "";
    throw new Error(`${command} exited with status ${result.status ?? "unknown"}${details}`);
  }
  return `${result.stdout ?? ""}${result.stderr ?? ""}`;
}

export function runLocalD1(sql, capture = false) {
  return run(
    "pnpm",
    [
      "exec",
      "wrangler",
      "d1",
      "execute",
      "maven-local",
      "--local",
      "--config",
      "wrangler.local.jsonc",
      "--persist-to",
      ".state/dev",
      "--command",
      sql,
      ...(capture ? ["--json"] : []),
    ],
    { capture },
  );
}

export function runLocalMigration() {
  run("pnpm", ["db:migrate:local"]);
}

export function sqlString(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}
