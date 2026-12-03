import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildChildEnvironment, CLOUD_CREDENTIAL_VARIABLES } from "./local-config.mjs";
import {
  aggregateCounts,
  evaluateGate,
  parseJsonObjectOutput,
  parseReleaseGateOutput,
  writeReleaseReceipt,
} from "./release-gate.mjs";
import { runPackageScript } from "./release-gate-child.mjs";

const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CHILD_ENVIRONMENT = buildChildEnvironment(process.env);
const CLOUD_CREDENTIALS_FORWARDED = CLOUD_CREDENTIAL_VARIABLES.some(
  (name) => CHILD_ENVIRONMENT[name] !== undefined,
);
const REQUIRED_DEPLOYMENT_CHECKS = [
  "templateInputWellFormed",
  "environmentsPresent",
  "environmentBindingsComplete",
  "requiredBindingNames",
  "workerNamesDistinct",
  "bucketsDistinct",
  "databaseNamesDistinct",
  "databaseIdsDistinct",
  "databaseIdsValid",
  "originsDistinct",
  "bootstrapSecretRequired",
  "noFixtureValues",
  "noPublicR2UrlInConfig",
  "assetsConfigured",
  "originsUseHttps",
  "hstsPolicyConfigured",
  "customDomainsConfigured",
  "cronsConfigured",
  "generatedValuesComplete",
];
const LIMITS = {
  localOnly: true,
  cloudVerified: false,
  statements: [
    "This receipt covers the current host, local Node processes, workerd, local D1, and local R2 only.",
    "It does not prove Cloudflare production request limits, CPU, isolate memory, private bucket configuration, Cron delivery, regional latency, or plan capacity.",
    "Local performance samples are regression evidence and are not a production SLA.",
  ],
};

function cleanReason(value) {
  return String(value).replaceAll(/\s+/gu, " ").trim().slice(0, 500);
}

async function packageVersions() {
  const packageJson = JSON.parse(await readFile(resolve(REPOSITORY_ROOT, "package.json"), "utf8"));
  const all = { ...packageJson.dependencies, ...packageJson.devDependencies };
  return {
    node: process.versions.node,
    pnpm: String(packageJson.packageManager ?? "")
      .split("+")[0]
      .replace(/^pnpm@/u, ""),
    platform: process.platform,
    architecture: process.arch,
    packages: Object.fromEntries(
      Object.entries(all)
        .filter(([, version]) => typeof version === "string")
        .sort(([left], [right]) => left.localeCompare(right)),
    ),
  };
}

function failedTestAll(reason) {
  return {
    schemaVersion: 1,
    kind: "test-all",
    status: "failed",
    durationMs: 0,
    gates: [],
    totals: {
      gates: { total: 0, passed: 0, failed: 1, skipped: 0 },
      tests: { total: 0, passed: 0, failed: 0, skipped: 0, flaky: 0 },
    },
    reasons: [cleanReason(reason)],
  };
}

async function main() {
  const startedAt = new Date().toISOString();
  const started = Date.now();
  const runId = `${startedAt.replaceAll(/[:.]/gu, "-")}-${process.pid}`;

  process.stderr.write("[release:check:local] deploy-config: running\n");
  const configChild = await runPackageScript("validate:deploy", {
    cwd: REPOSITORY_ROOT,
    env: CHILD_ENVIRONMENT,
  });
  let configResult = null;
  const configReasons = [];
  try {
    configResult = parseJsonObjectOutput(`${configChild.stdout}\n${configChild.stderr}`);
  } catch (error) {
    configReasons.push(error instanceof Error ? error.message : String(error));
  }
  if (configResult?.status !== "passed")
    configReasons.push("deployment config status is not passed");
  if (
    (configResult?.mode !== "template" && configResult?.mode !== "configured") ||
    typeof configResult?.templateSha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(configResult.templateSha256) ||
    !Array.isArray(configResult.environments) ||
    configResult.environments.length !== 2 ||
    !configResult.environments.every(
      (environment) =>
        environment?.status === "passed" &&
        environment?.exitCode === 0 &&
        typeof environment?.outputSha256 === "string" &&
        /^[a-f0-9]{64}$/u.test(environment.outputSha256),
    )
  ) {
    configReasons.push("deployment config evidence is incomplete");
  }
  if (
    configResult?.checks === null ||
    typeof configResult?.checks !== "object" ||
    REQUIRED_DEPLOYMENT_CHECKS.some((name) => configResult.checks[name] !== true)
  ) {
    configReasons.push("deployment isolation checks are incomplete or failed");
  }
  if (configChild.exitCode !== 0) {
    configReasons.push(`pnpm validate:deploy exited with code ${configChild.exitCode}`);
  }
  if (configChild.timedOut) configReasons.push("pnpm validate:deploy timed out");
  if (configChild.overflowed) {
    configReasons.push("pnpm validate:deploy output exceeded the safe capture limit");
  }
  const configGate = {
    id: "deploy-config",
    script: "validate:deploy",
    command: configChild.command,
    status: configReasons.length === 0 ? "passed" : "failed",
    exitCode: configChild.exitCode,
    signal: configChild.signal,
    durationMs: configChild.durationMs,
    counts: {
      total: 1,
      passed: configReasons.length === 0 ? 1 : 0,
      failed: configReasons.length === 0 ? 0 : 1,
      skipped: 0,
      flaky: 0,
    },
    reasons: [...new Set(configReasons.map(cleanReason))],
    summary:
      configResult === null
        ? null
        : {
            templateSha256: configResult.templateSha256,
            mode: configResult.mode,
            runRoot: configResult.runRoot,
            environments: configResult.environments,
            checks: configResult.checks,
          },
    references: [],
  };
  process.stderr.write(`[release:check:local] deploy-config: ${configGate.status}\n`);

  process.stderr.write("[release:check:local] test:all: running\n");
  const allChild = await runPackageScript("test:all", {
    cwd: REPOSITORY_ROOT,
    env: CHILD_ENVIRONMENT,
  });
  let testAll;
  const testAllReasons = [];
  try {
    testAll = parseReleaseGateOutput(`${allChild.stdout}\n${allChild.stderr}`);
  } catch (error) {
    testAll = failedTestAll(error instanceof Error ? error.message : String(error));
    testAllReasons.push(cleanReason(error instanceof Error ? error.message : String(error)));
  }
  if (allChild.exitCode !== 0) {
    testAllReasons.push(`pnpm test:all exited with code ${allChild.exitCode}`);
  }
  if (allChild.signal !== null) {
    testAllReasons.push(`pnpm test:all terminated with signal ${allChild.signal}`);
  }
  if (allChild.timedOut) testAllReasons.push("pnpm test:all timed out");
  if (allChild.overflowed)
    testAllReasons.push("pnpm test:all output exceeded the safe capture limit");
  if (testAllReasons.length > 0) testAll.status = "failed";
  process.stderr.write(`[release:check:local] test:all: ${testAll.status}\n`);

  process.stderr.write("[release:check:local] test:load: running\n");
  const loadChild = await runPackageScript("test:load", {
    cwd: REPOSITORY_ROOT,
    env: CHILD_ENVIRONMENT,
  });
  const load = await evaluateGate({
    kind: "load",
    exitCode: loadChild.exitCode,
    signal: loadChild.signal,
    output: `${loadChild.stdout}\n${loadChild.stderr}`,
    repositoryRoot: REPOSITORY_ROOT,
  });
  const loadReasons = [...load.reasons];
  if (loadChild.timedOut) loadReasons.push("pnpm test:load timed out");
  if (loadChild.overflowed)
    loadReasons.push("pnpm test:load output exceeded the safe capture limit");
  const loadGate = {
    id: "load",
    script: "test:load",
    command: loadChild.command,
    status:
      loadChild.exitCode === 0 &&
      loadChild.signal === null &&
      !loadChild.timedOut &&
      !loadChild.overflowed &&
      load.status === "passed" &&
      loadReasons.length === 0
        ? "passed"
        : "failed",
    exitCode: loadChild.exitCode,
    signal: loadChild.signal,
    durationMs: loadChild.durationMs,
    counts: load.counts,
    reasons: [...new Set(loadReasons.map(cleanReason))],
    summary: load.summary,
    references: load.references,
  };
  process.stderr.write(`[release:check:local] test:load: ${loadGate.status}\n`);

  const gates = [configGate, ...testAll.gates, loadGate];
  const tests = aggregateCounts(gates);
  const status =
    testAll.status === "passed" &&
    testAllReasons.length === 0 &&
    !CLOUD_CREDENTIALS_FORWARDED &&
    configGate.status === "passed" &&
    gates.length > 0 &&
    gates.every((gate) => gate.status === "passed")
      ? "passed"
      : "failed";
  const clientGate = testAll.gates.find((gate) => gate.id === "clients");
  const workerGate = testAll.gates.find((gate) => gate.id === "workers");
  const securityGate = testAll.gates.find((gate) => gate.id === "security");
  const budgetGate = testAll.gates.find((gate) => gate.id === "budget");
  const clientVersions =
    typeof clientGate?.summary === "object" &&
    clientGate.summary !== null &&
    typeof clientGate.summary.versions === "object"
      ? clientGate.summary.versions
      : {};
  const clients =
    typeof clientGate?.summary === "object" && clientGate.summary !== null
      ? Object.entries(clientGate.summary)
          .filter(([name]) => name === "maven" || name === "gradle")
          .map(([name, summary]) => ({
            name,
            ...summary,
            references: clientGate.references.filter((reference) =>
              String(reference.path).includes(name === "maven" ? "maven" : "gradle-clients-"),
            ),
          }))
      : [];
  const receipt = {
    schemaVersion: 1,
    kind: "local-release-check",
    runId,
    status,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    versions: {
      ...(await packageVersions()),
      clients: clientVersions,
    },
    gates,
    totals: {
      gates: {
        total: gates.length,
        passed: gates.filter((gate) => gate.status === "passed").length,
        failed: gates.filter((gate) => gate.status === "failed").length,
        skipped: 0,
      },
      tests,
    },
    clients,
    behaviorManifest: testAll.behaviorManifest,
    deploymentConfig: configGate.summary,
    inventory: workerGate?.summary?.inventory ?? null,
    budget: budgetGate?.summary ?? null,
    security: securityGate?.summary ?? null,
    load: loadGate.summary,
    environmentIsolation: {
      cloudCredentialVariablesForwarded: CLOUD_CREDENTIALS_FORWARDED,
    },
    limits: LIMITS,
    ...(testAllReasons.length === 0 &&
    loadGate.reasons.length === 0 &&
    configGate.reasons.length === 0 &&
    !CLOUD_CREDENTIALS_FORWARDED
      ? {}
      : {
          reasons: [
            ...new Set(
              [
                ...testAllReasons,
                ...loadGate.reasons,
                ...configGate.reasons,
                ...(CLOUD_CREDENTIALS_FORWARDED
                  ? ["cloud credential variables reached the release-gate child environment"]
                  : []),
              ].map(cleanReason),
            ),
          ],
        }),
  };

  const receiptPath = await writeReleaseReceipt(REPOSITORY_ROOT, receipt);
  process.stdout.write(
    `${JSON.stringify({
      status,
      receipt: receiptPath,
      gates: receipt.totals.gates,
      tests: receipt.totals.tests,
    })}\n`,
  );
  if (status !== "passed") process.exitCode = 1;
}

main().catch((error) => {
  process.stderr.write(
    `[release:check:local] failed: ${cleanReason(error instanceof Error ? error.message : String(error))}\n`,
  );
  process.exitCode = 1;
});
