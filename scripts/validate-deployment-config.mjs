import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildChildEnvironment } from "./local-config.mjs";

const repositoryRoot = resolve(import.meta.dirname, "..");
const configPath = resolve(repositoryRoot, "wrangler.jsonc");
const wranglerEntrypoint = resolve(repositoryRoot, "node_modules/wrangler/bin/wrangler.js");
const schemaPath = resolve(repositoryRoot, "node_modules/wrangler/config-schema.json");
const assetsDirectory = resolve(repositoryRoot, "dist/client");
const runRoot = resolve(
  repositoryRoot,
  ".state",
  "deployment-config-checks",
  `${new Date().toISOString().replaceAll(/[:.]/gu, "-")}-${randomBytes(4).toString("hex")}`,
);
const templatePlaceholders = [
  "REPLACE_WITH_STAGING_BUCKET",
  "REPLACE_WITH_STAGING_DATABASE",
  "REPLACE_WITH_STAGING_DATABASE_ID",
  "REPLACE_WITH_STAGING_HOST",
  "REPLACE_WITH_PRODUCTION_BUCKET",
  "REPLACE_WITH_PRODUCTION_DATABASE",
  "REPLACE_WITH_PRODUCTION_DATABASE_ID",
  "REPLACE_WITH_PRODUCTION_HOST",
];
const replacements = {
  staging: {
    bucket: "maven-serverless-staging-artifacts",
    database: "maven-serverless-staging-db",
    databaseId: "11111111-1111-4111-8111-111111111111",
    host: "staging.example.invalid",
  },
  production: {
    bucket: "maven-serverless-production-artifacts",
    database: "maven-serverless-production-db",
    databaseId: "22222222-2222-4222-8222-222222222222",
    host: "production.example.invalid",
  },
};
const defaultSiteSubtitle = "Public Maven repository hosted with Maven Serverless";
const validationState = {
  templateSha256: null,
  mode: null,
  checks: {},
};

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function recordCheck(checks, name, condition) {
  checks[name] = Boolean(condition);
}

function allChecksPassed(checks) {
  return Object.keys(checks).length > 0 && Object.values(checks).every(Boolean);
}

function failedChecks(checks) {
  return Object.entries(checks)
    .filter(([, passed]) => !passed)
    .map(([name]) => name);
}

function validBoundedInteger(value, maximum) {
  return (
    typeof value === "string" &&
    /^[1-9][0-9]*$/u.test(value) &&
    Number.isSafeInteger(Number(value)) &&
    Number(value) <= maximum
  );
}

function uploadWriteBudgetsWithinGcCapacity(vars) {
  const windowSeconds = validBoundedInteger(vars?.UPLOAD_BUDGET_WINDOW_SECONDS, 86_400)
    ? Number(vars.UPLOAD_BUDGET_WINDOW_SECONDS)
    : null;
  const scheduleSeconds = validBoundedInteger(vars?.GC_SCHEDULE_SECONDS, 86_400)
    ? Number(vars.GC_SCHEDULE_SECONDS)
    : null;
  const batchLimit = validBoundedInteger(vars?.GC_BATCH_LIMIT, 49)
    ? Number(vars.GC_BATCH_LIMIT)
    : null;
  const repositoryWrites = validBoundedInteger(vars?.UPLOAD_WRITES_PER_REPOSITORY_WINDOW, 1_000_000)
    ? Number(vars.UPLOAD_WRITES_PER_REPOSITORY_WINDOW)
    : null;
  const tokenWrites = validBoundedInteger(vars?.UPLOAD_WRITES_PER_TOKEN_WINDOW, 1_000_000)
    ? Number(vars.UPLOAD_WRITES_PER_TOKEN_WINDOW)
    : null;
  if (
    windowSeconds === null ||
    scheduleSeconds === null ||
    batchLimit === null ||
    repositoryWrites === null ||
    tokenWrites === null
  ) {
    return false;
  }
  const capacity = Math.floor(Math.floor(windowSeconds / scheduleSeconds) / 2) * batchLimit;
  return repositoryWrites <= capacity && tokenWrites <= capacity;
}

function validUuid(value) {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value)
  );
}

function validBoundedUtf8(value, maximumBytes, { nonempty = false } = {}) {
  return (
    typeof value === "string" &&
    (!nonempty || value.length > 0) &&
    Buffer.byteLength(value, "utf8") <= maximumBytes
  );
}

function validAbsoluteHttpUrl(value) {
  if (
    !validBoundedUtf8(value, 2_048) ||
    hasUnsafeControlCharacter(value) ||
    !/^https?:\/\//iu.test(value)
  ) {
    return false;
  }
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.username === "" &&
      url.password === ""
    );
  } catch {
    return false;
  }
}

function hasUnsafeControlCharacter(value) {
  return [...value].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return (codePoint >= 0 && codePoint <= 31) || (codePoint >= 127 && codePoint <= 159);
  });
}

function safeRelativeIconPath(value) {
  if (
    !validBoundedUtf8(value, 2_048) ||
    value.length === 0 ||
    value.startsWith("//") ||
    value.includes("://") ||
    value.includes("\\") ||
    hasUnsafeControlCharacter(value)
  ) {
    return false;
  }
  const pathname = value.split(/[?#]/u, 1)[0];
  return !pathname.split("/").includes("..");
}

function validBrandColor(value) {
  return typeof value === "string" && /^#[0-9a-f]{6}$/iu.test(value);
}

function siteCustomizationValid(vars) {
  return (
    validBoundedUtf8(vars?.SITE_TITLE, 100, { nonempty: true }) &&
    !hasUnsafeControlCharacter(vars.SITE_TITLE) &&
    validBoundedUtf8(vars?.SITE_SUBTITLE, 500) &&
    !hasUnsafeControlCharacter(vars.SITE_SUBTITLE) &&
    validBoundedUtf8(vars?.SITE_LINK, 2_048) &&
    (vars.SITE_LINK === "" || validAbsoluteHttpUrl(vars.SITE_LINK)) &&
    validBoundedUtf8(vars?.SITE_ICON, 2_048) &&
    (vars.SITE_ICON === "" ||
      safeRelativeIconPath(vars.SITE_ICON) ||
      validAbsoluteHttpUrl(vars.SITE_ICON)) &&
    validBoundedUtf8(vars?.SITE_FOOTER, 500) &&
    !hasUnsafeControlCharacter(vars.SITE_FOOTER) &&
    validBrandColor(vars?.SITE_BRAND_COLOR)
  );
}

function siteCustomizationsConsistent(environments) {
  const values = environments.map((environment) => ({
    title: environment?.vars?.SITE_TITLE,
    subtitle: environment?.vars?.SITE_SUBTITLE,
    link: environment?.vars?.SITE_LINK,
    icon: environment?.vars?.SITE_ICON,
    footer: environment?.vars?.SITE_FOOTER,
    brandColor: environment?.vars?.SITE_BRAND_COLOR,
  }));
  return (
    values.every(
      (value) =>
        typeof value.title === "string" &&
        typeof value.subtitle === "string" &&
        typeof value.link === "string" &&
        typeof value.icon === "string" &&
        typeof value.footer === "string" &&
        typeof value.brandColor === "string",
    ) &&
    values[0].title === values[1].title &&
    values[0].subtitle === values[1].subtitle &&
    values[0].link === values[1].link &&
    values[0].icon === values[1].icon &&
    values[0].footer === values[1].footer &&
    values[0].brandColor.toLowerCase() === values[1].brandColor.toLowerCase()
  );
}

function runtimeBudgetsConfigured(vars) {
  return (
    vars?.RUNTIME_CONFIG_VERSION === "1" &&
    validBoundedInteger(vars.MAX_ARTIFACT_BYTES, 67_108_864) &&
    validBoundedInteger(vars.MAX_METADATA_BYTES, 1_048_576) &&
    validBoundedInteger(vars.SESSION_TTL_SECONDS, 28_800) &&
    validBoundedInteger(vars.MAX_ACTIVE_SESSIONS_PER_TOKEN, 20) &&
    validBoundedInteger(vars.MAX_NEW_SESSIONS_PER_TOKEN_WINDOW, 100) &&
    validBoundedInteger(vars.SESSION_CREATE_WINDOW_SECONDS, 86_400) &&
    validBoundedInteger(vars.MAX_REQUEST_BODIES_PER_ISOLATE, 32) &&
    validBoundedInteger(vars.MAX_METADATA_PREPROCESSING_PER_ISOLATE, 8) &&
    validBoundedInteger(vars.REQUEST_BODY_READ_DEADLINE_MS, 60_000) &&
    validBoundedInteger(vars.UPLOAD_BYTES_PER_REPOSITORY_WINDOW, 1_099_511_627_776) &&
    validBoundedInteger(vars.UPLOAD_BYTES_PER_TOKEN_WINDOW, 1_099_511_627_776) &&
    validBoundedInteger(vars.UPLOAD_WRITES_PER_REPOSITORY_WINDOW, 1_000_000) &&
    validBoundedInteger(vars.UPLOAD_WRITES_PER_TOKEN_WINDOW, 1_000_000) &&
    validBoundedInteger(vars.UPLOAD_BUDGET_WINDOW_SECONDS, 86_400) &&
    validBoundedInteger(vars.GC_SCHEDULE_SECONDS, 86_400) &&
    validBoundedInteger(vars.GC_BATCH_LIMIT, 49) &&
    validBoundedInteger(vars.GC_CONCURRENCY, 4) &&
    validBoundedInteger(vars.GC_BACKLOG_LIMIT, 10_000) &&
    validBoundedInteger(vars.CLEANUP_BATCH_LIMIT, 100)
  );
}

function normalizedUuid(value) {
  return validUuid(value) ? value.toLowerCase() : null;
}

function normalizeHttpsOrigin(value) {
  if (typeof value !== "string") return null;
  try {
    const origin = new URL(value);
    if (
      origin.protocol !== "https:" ||
      origin.username !== "" ||
      origin.password !== "" ||
      origin.port !== "" ||
      (origin.pathname !== "/" && origin.pathname !== "") ||
      origin.search !== "" ||
      origin.hash !== ""
    ) {
      return null;
    }
    return origin;
  } catch {
    return null;
  }
}

function writeResult(status, environments, checks, reasons = []) {
  const result = {
    schemaVersion: 1,
    status,
    mode: validationState.mode,
    runRoot: relative(repositoryRoot, runRoot),
    templateSha256: validationState.templateSha256,
    environments,
    checks,
    reasons,
  };
  process.stdout.write(`DEPLOY_CONFIG_RESULT:${JSON.stringify(result)}\n`);
  return result;
}

async function writeReceipt(result) {
  await mkdir(runRoot, { recursive: true, mode: 0o700 });
  await chmod(runRoot, 0o700);
  const target = resolve(runRoot, "receipt.json");
  await writeFile(target, `${JSON.stringify(result, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await chmod(target, 0o600);
}

export function validateEnvironmentSet(generated, checks) {
  const staging = generated.env?.staging;
  const production = generated.env?.production;
  const environments = [staging, production];
  const environmentNames = ["staging", "production"];

  recordCheck(
    checks,
    "environmentsPresent",
    environments.every(
      (environment) =>
        environment !== null && typeof environment === "object" && !Array.isArray(environment),
    ),
  );
  recordCheck(
    checks,
    "environmentBindingsComplete",
    environments.every(
      (environment, index) =>
        environment?.vars?.ENVIRONMENT === environmentNames[index] &&
        runtimeBudgetsConfigured(environment.vars),
    ),
  );
  recordCheck(
    checks,
    "requiredBindingNames",
    environments.every(
      (environment) =>
        Array.isArray(environment?.r2_buckets) &&
        environment.r2_buckets.length === 1 &&
        environment.r2_buckets[0]?.binding === "R2_ARTIFACTS" &&
        Array.isArray(environment.d1_databases) &&
        environment.d1_databases.length === 1 &&
        environment.d1_databases[0]?.binding === "DB",
    ),
  );
  recordCheck(
    checks,
    "bootstrapSecretRequired",
    environments.every((environment) =>
      environment?.secrets?.required?.includes("BOOTSTRAP_SECRET"),
    ),
  );
  recordCheck(
    checks,
    "cronsConfigured",
    environments.every(
      (environment) =>
        Array.isArray(environment?.triggers?.crons) &&
        environment.triggers.crons.length === 1 &&
        environment.triggers.crons[0] === "*/5 * * * *",
    ),
  );
  recordCheck(
    checks,
    "gcScheduleConfigured",
    environments.every(
      (environment) =>
        environment?.vars?.GC_SCHEDULE_SECONDS === "300" &&
        environment?.triggers?.crons?.length === 1 &&
        environment.triggers.crons[0] === "*/5 * * * *",
    ),
  );
  recordCheck(
    checks,
    "uploadWriteBudgetsWithinGcCapacity",
    environments.every((environment) => uploadWriteBudgetsWithinGcCapacity(environment?.vars)),
  );
  recordCheck(checks, "siteCustomizationsConsistent", siteCustomizationsConsistent(environments));
  recordCheck(
    checks,
    "siteCustomizationValid",
    environments.every((environment) => siteCustomizationValid(environment?.vars)),
  );

  const workerNames = environments.map((environment) => environment?.name);
  const bucketNames = environments.map((environment) => environment?.r2_buckets?.[0]?.bucket_name);
  const databaseNames = environments.map(
    (environment) => environment?.d1_databases?.[0]?.database_name,
  );
  const databaseIds = environments.map(
    (environment) => environment?.d1_databases?.[0]?.database_id,
  );
  const normalizedDatabaseIds = databaseIds.map(normalizedUuid);
  const origins = environments.map((environment) =>
    normalizeHttpsOrigin(environment?.vars?.APP_ORIGIN),
  );
  const routeHosts = environments.map((environment) => environment?.routes?.[0]?.pattern);

  recordCheck(
    checks,
    "workerNamesDistinct",
    workerNames.every((name) => typeof name === "string" && name.length > 0) &&
      workerNames[0] !== workerNames[1],
  );
  recordCheck(
    checks,
    "bucketsDistinct",
    bucketNames.every((name) => typeof name === "string" && name.length > 0) &&
      bucketNames[0] !== bucketNames[1],
  );
  recordCheck(
    checks,
    "databaseNamesDistinct",
    databaseNames.every((name) => typeof name === "string" && name.length > 0) &&
      databaseNames[0] !== databaseNames[1],
  );
  recordCheck(
    checks,
    "databaseIdsDistinct",
    normalizedDatabaseIds.every((id) => id !== null) &&
      normalizedDatabaseIds[0] !== normalizedDatabaseIds[1],
  );
  recordCheck(checks, "databaseIdsValid", databaseIds.every(validUuid));
  recordCheck(
    checks,
    "originsUseHttps",
    origins.every((origin) => origin !== null),
  );
  recordCheck(
    checks,
    "hstsPolicyConfigured",
    environments.every((environment) => environment?.vars?.HSTS_MAX_AGE_SECONDS === "31536000"),
  );
  recordCheck(
    checks,
    "originsDistinct",
    origins.every((origin) => origin !== null) && origins[0]?.origin !== origins[1]?.origin,
  );
  recordCheck(
    checks,
    "customDomainsConfigured",
    environments.every(
      (environment, index) =>
        environment?.workers_dev === false &&
        environment.preview_urls === false &&
        Array.isArray(environment.routes) &&
        environment.routes.length === 1 &&
        environment.routes[0]?.custom_domain === true &&
        routeHosts[index] === origins[index]?.hostname,
    ),
  );
}

async function main() {
  await mkdir(runRoot, { recursive: true, mode: 0o700 });
  await chmod(runRoot, 0o700);
  const templateBytes = await readFile(configPath);
  const templateText = templateBytes.toString("utf8");
  validationState.templateSha256 = sha256(templateBytes);
  const template = JSON.parse(templateText);

  const placeholdersFound = [
    ...new Set(templateText.match(/REPLACE_WITH_[A-Z0-9_]+/gu) ?? []),
  ].sort();
  const expectedPlaceholders = [...templatePlaceholders].sort();
  validationState.mode = placeholdersFound.length === 0 ? "configured" : "template";
  const checks = validationState.checks;
  recordCheck(
    checks,
    "templateInputWellFormed",
    validationState.mode === "configured" ||
      JSON.stringify(placeholdersFound) === JSON.stringify(expectedPlaceholders),
  );
  recordCheck(
    checks,
    "noFixtureValues",
    !["dev.local.it", "local-fixtures", "maven-local"].some((forbidden) =>
      templateText.includes(forbidden),
    ),
  );
  recordCheck(checks, "noPublicR2UrlInConfig", !templateText.includes("r2.dev"));
  recordCheck(
    checks,
    "assetsConfigured",
    template.assets?.directory === "dist/client" &&
      template.assets?.binding === "ASSETS" &&
      template.assets?.run_worker_first === true &&
      template.assets?.not_found_handling === "none",
  );

  const generated = structuredClone(template);
  generated.$schema = schemaPath;
  generated.main = resolve(repositoryRoot, template.main);
  generated.assets.directory = assetsDirectory;
  if (validationState.mode === "template") {
    for (const environmentName of ["staging", "production"]) {
      const environment = generated.env?.[environmentName];
      const values = replacements[environmentName];
      if (environment === undefined) continue;
      if (environment.r2_buckets?.[0]) {
        environment.r2_buckets[0].bucket_name = values.bucket;
      }
      if (environment.d1_databases?.[0]) {
        environment.d1_databases[0].database_name = values.database;
        environment.d1_databases[0].database_id = values.databaseId;
      }
      if (environment.routes?.[0]) environment.routes[0].pattern = values.host;
      if (environment.vars) environment.vars.APP_ORIGIN = `https://${values.host}`;
    }
    const siteValues = {
      SITE_TITLE: generated.name,
      SITE_SUBTITLE: defaultSiteSubtitle,
      SITE_LINK: `https://${replacements.production.host}`,
      SITE_ICON: "",
      SITE_FOOTER: "Private by default. Maven compatible by design.",
      SITE_BRAND_COLOR: "#2563eb",
    };
    for (const environmentName of ["staging", "production"]) {
      const vars = generated.env?.[environmentName]?.vars;
      if (vars) Object.assign(vars, siteValues);
    }
    for (const environment of Object.values(generated.env ?? {})) {
      if (environment?.d1_databases?.[0]) {
        environment.d1_databases[0].migrations_dir = resolve(repositoryRoot, "migrations");
      }
    }
  }
  validateEnvironmentSet(generated, checks);
  recordCheck(
    checks,
    "generatedValuesComplete",
    !JSON.stringify(generated).includes("REPLACE_WITH_"),
  );

  if (!allChecksPassed(checks)) {
    throw new Error(`deployment config checks failed: ${failedChecks(checks).join(", ")}`);
  }

  const generatedConfigPath = resolve(runRoot, "wrangler.generated.json");
  await writeFile(generatedConfigPath, `${JSON.stringify(generated, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await chmod(generatedConfigPath, 0o600);

  const childEnvironment = {
    ...buildChildEnvironment(),
    WRANGLER_SEND_METRICS: "false",
    NO_COLOR: "1",
    FORCE_COLOR: "0",
  };
  const environments = [];
  const reasons = [];
  for (const environmentName of ["staging", "production"]) {
    const outdir = resolve(runRoot, environmentName);
    await mkdir(outdir, { recursive: true, mode: 0o700 });
    const result = spawnSync(
      process.execPath,
      [
        wranglerEntrypoint,
        "deploy",
        "--dry-run",
        "--config",
        generatedConfigPath,
        "--env",
        environmentName,
        "--outdir",
        outdir,
      ],
      {
        cwd: repositoryRoot,
        env: childEnvironment,
        encoding: "utf8",
        timeout: 120_000,
        maxBuffer: 8 * 1024 * 1024,
      },
    );
    let outputFile = null;
    let outputSha256 = null;
    try {
      const output = await stat(resolve(outdir, "index.js"));
      if (!output.isFile() || output.size === 0) throw new Error("dry-run output is empty");
      const bytes = await readFile(resolve(outdir, "index.js"));
      outputFile = relative(repositoryRoot, resolve(outdir, "index.js"));
      outputSha256 = sha256(bytes);
    } catch (error) {
      reasons.push(
        `${environmentName} dry-run output is missing: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    const succeeded = result.status === 0 && !result.signal && !result.error;
    if (!succeeded) reasons.push(`${environmentName} Wrangler dry-run failed`);
    environments.push({
      name: environmentName,
      workerName: generated.env[environmentName].name,
      bucketName: generated.env[environmentName].r2_buckets[0].bucket_name,
      databaseName: generated.env[environmentName].d1_databases[0].database_name,
      status: succeeded ? "passed" : "failed",
      exitCode: result.status,
      signal: result.signal ?? null,
      timedOut: result.error?.code === "ETIMEDOUT",
      outputFile,
      outputSha256,
    });
  }

  const parent = resolve(runRoot, "..");
  if (
    !isAbsolute(runRoot) ||
    relative(repositoryRoot, runRoot).startsWith("..") ||
    relative(repositoryRoot, parent).startsWith("..")
  ) {
    reasons.push("deployment validation path escaped the repository");
  }
  const receipt = writeResult(
    reasons.length === 0 ? "passed" : "failed",
    environments,
    checks,
    reasons,
  );
  await writeReceipt(receipt);
  if (receipt.status !== "passed") process.exitCode = 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(async (error) => {
    const reason = error instanceof Error ? error.message : String(error);
    const receipt = writeResult("failed", [], validationState.checks, [reason]);
    try {
      await writeReceipt(receipt);
    } catch {
      // The process still fails closed if the ignored evidence directory is unavailable.
    }
    process.exitCode = 1;
  });
}
