import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

const ANSI_ESCAPE_PATTERN = new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, "gu");
const HASH_PATTERN = /^[a-f0-9]{64}$/u;
const CLIENT_VERSION_KEYS = [
  "maven",
  "java",
  "gradle",
  "gpgPlugin",
  "deployPlugin",
  "dependencyPlugin",
  "node",
  "mavenDependencyPlugin",
  "openpgp",
  "wrapperSha256",
];
const LOAD_ARTIFACT_SIZES = [8 * 1024 * 1024, 32 * 1024 * 1024, 64 * 1024 * 1024];
const LOAD_LENGTH_MODES = ["known", "unknown"];
const LOAD_CONCURRENCY_LEVELS = [1, 4];

function loadScenarioKey(sizeBytes, lengthMode, concurrency) {
  return `${sizeBytes}:${lengthMode}:${concurrency}`;
}

const EXPECTED_LOAD_SCENARIOS = new Set(
  LOAD_ARTIFACT_SIZES.flatMap((sizeBytes) =>
    LOAD_LENGTH_MODES.flatMap((lengthMode) =>
      LOAD_CONCURRENCY_LEVELS.map((concurrency) =>
        loadScenarioKey(sizeBytes, lengthMode, concurrency),
      ),
    ),
  ),
);

function emptyCounts() {
  return {
    total: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    flaky: 0,
  };
}

function failedResult(reasons, summary = null, references = []) {
  return {
    status: "failed",
    reasons,
    counts: emptyCounts(),
    summary,
    references,
  };
}

function passedResult(counts, summary, references = []) {
  return {
    status: "passed",
    reasons: [],
    counts,
    summary,
    references,
  };
}

function asSafeInteger(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function asObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
}

function asString(value) {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function normalizeRepositoryPath(value) {
  return value.split(sep).join("/");
}

export function normalizeOutput(value) {
  return String(value ?? "")
    .replaceAll(ANSI_ESCAPE_PATTERN, "")
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n");
}

function findJsonObjectEnd(text, start) {
  let depth = 0;
  let escaped = false;
  let inString = false;

  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === '"') {
        inString = false;
      }
      continue;
    }

    if (character === '"') {
      inString = true;
    } else if (character === "{") {
      depth += 1;
    } else if (character === "}") {
      depth -= 1;
      if (depth === 0) {
        return index + 1;
      }
    }
  }

  return null;
}

export function extractJsonObjects(value) {
  const output = normalizeOutput(value);
  const objects = [];

  for (let index = 0; index < output.length; index += 1) {
    if (output[index] !== "{") {
      continue;
    }
    const end = findJsonObjectEnd(output, index);
    if (end === null) {
      continue;
    }
    try {
      const parsed = JSON.parse(output.slice(index, end));
      if (asObject(parsed) !== null) {
        objects.push(parsed);
      }
      index = end - 1;
    } catch {
      // Continue scanning because logs may contain non-JSON braces.
    }
  }

  return objects;
}

function parseVitestSegment(segment) {
  let normalized = segment.trim();
  const totalMatch = normalized.match(/\s+\((\d+)\)$/u);
  const total = totalMatch === null ? null : asSafeInteger(Number(totalMatch[1]));
  if (totalMatch !== null) {
    normalized = normalized.slice(0, totalMatch.index).trim();
  }
  const countMatch = normalized.match(/^(\d+)\s+(.+)$/u);
  if (countMatch === null) {
    return { total, count: null, state: null };
  }
  const count = asSafeInteger(Number(countMatch[1]));
  const state = (countMatch[2] ?? "").toLowerCase();
  return { total, count, state };
}

export function parseVitestOutput(value) {
  const output = normalizeOutput(value);
  const failedTests = output
    .split("\n")
    .map((line) => line.match(/^\s*[×✗]\s+(.+)$/u)?.[1] ?? null)
    .filter((name) => name !== null)
    .map((name) => name.replace(/\s+\d+(?:\.\d+)?m?s$/u, "").trim())
    .filter((name) => name.length > 0)
    .slice(0, 10);
  const summaries = output
    .split("\n")
    .filter((line) => /^\s*Tests\s+/u.test(line))
    .map((line) => line.replace(/^\s*Tests\s+/u, ""));
  const reasons = [];

  if (summaries.length === 0) {
    return failedResult([
      output.includes("no tests") ? "Vitest reported zero tests" : "missing Vitest test summary",
    ]);
  }
  if (summaries.length > 1) {
    return failedResult(["Vitest emitted more than one test summary"]);
  }

  const counts = emptyCounts();
  let declaredTotal = null;
  for (const segment of (summaries[0] ?? "").split("|")) {
    const parsed = parseVitestSegment(segment);
    if (parsed.total !== null) {
      declaredTotal = parsed.total;
    }
    if (parsed.count === null || parsed.state === null) {
      reasons.push(`unrecognized Vitest summary segment: ${segment.trim()}`);
      continue;
    }
    if (parsed.state === "passed") counts.passed += parsed.count;
    else if (parsed.state === "failed") counts.failed += parsed.count;
    else if (parsed.state === "skipped" || parsed.state === "todo") {
      counts.skipped += parsed.count;
    } else if (parsed.state === "flaky") {
      counts.flaky += parsed.count;
    } else {
      reasons.push(`unsupported Vitest result state: ${parsed.state}`);
    }
  }

  counts.total = counts.passed + counts.failed + counts.skipped + counts.flaky;
  if (declaredTotal === null) {
    reasons.push("Vitest summary did not declare a total");
  } else if (declaredTotal !== counts.total) {
    reasons.push(`Vitest count mismatch: declared ${declaredTotal}, parsed ${counts.total}`);
  }
  if (counts.total === 0) reasons.push("Vitest reported zero tests");
  if (counts.failed > 0) {
    reasons.push(`Vitest reported ${counts.failed} failed tests`);
    reasons.push(...failedTests.map((name) => `failing test: ${name}`));
  }
  if (counts.skipped > 0) reasons.push(`Vitest reported ${counts.skipped} skipped tests`);
  if (counts.flaky > 0) reasons.push(`Vitest reported ${counts.flaky} flaky tests`);

  return reasons.length === 0
    ? passedResult(counts, { total: counts.total, passed: counts.passed })
    : {
        ...failedResult(reasons, failedTests.length === 0 ? null : { failedTests }),
        counts,
      };
}

function parseInventoryEvidence(value) {
  const output = normalizeOutput(value);
  const lines = output
    .split("\n")
    .filter((line) => line.startsWith("[CP11 inventory] "))
    .map((line) => line.slice("[CP11 inventory] ".length));
  if (lines.length !== 1) {
    return {
      status: "failed",
      reasons: [`expected exactly one CP11 inventory summary, received ${lines.length}`],
      inventory: null,
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(lines[0]);
  } catch {
    return {
      status: "failed",
      reasons: ["CP11 inventory summary is malformed JSON"],
      inventory: null,
    };
  }
  const root = asObject(parsed);
  const seed = asObject(root?.seed);
  const seeded = asObject(root?.seeded);
  const afterCleanup = asObject(root?.afterCleanup);
  const summaries = root?.summaries;
  const reasons = [];
  if (seed === null) reasons.push("CP11 inventory seed summary is missing");
  if (seeded === null) reasons.push("CP11 inventory seeded-row summary is missing");
  if (afterCleanup === null) reasons.push("CP11 inventory cleanup summary is missing");
  if (!Array.isArray(summaries) || summaries.length === 0) {
    reasons.push("CP11 inventory traversal summaries are missing");
  }

  const traversals = [];
  if (Array.isArray(summaries)) {
    for (const entry of summaries) {
      const traversal = asObject(entry);
      if (traversal === null) {
        reasons.push("CP11 inventory contains a malformed traversal summary");
        continue;
      }
      const viewer =
        traversal.viewer === "anonymous"
          ? "anonymous"
          : (asString(traversal.viewer)?.split(":")[0] ?? "unknown");
      const queryPlan = Array.isArray(traversal.queryPlan)
        ? traversal.queryPlan.map((row) => {
            if (typeof row === "string") return row;
            const objectRow = asObject(row);
            return objectRow === null
              ? null
              : {
                  id: asSafeInteger(objectRow.id),
                  parent: asSafeInteger(objectRow.parent),
                  notused: asSafeInteger(objectRow.notused),
                  detail: asString(objectRow.detail),
                };
          })
        : null;
      const sanitizedQueryPlan = queryPlan?.filter((row) => row !== null) ?? null;
      traversals.push({
        viewer,
        elapsedMs: asSafeInteger(traversal.elapsedMs),
        pages: asSafeInteger(traversal.pages),
        items: asSafeInteger(traversal.items),
        minimumPageSize: asSafeInteger(traversal.minimumPageSize),
        maximumPageSize: asSafeInteger(traversal.maximumPageSize),
        p95PageMs:
          typeof traversal.p95PageMs === "number" && Number.isFinite(traversal.p95PageMs)
            ? traversal.p95PageMs
            : null,
        rowsRead: asSafeInteger(traversal.rowsRead),
        rowsWritten: asSafeInteger(traversal.rowsWritten),
        queryPlan: sanitizedQueryPlan,
      });
    }
  }

  const hundredK = traversals.find((traversal) => {
    const details = (traversal.queryPlan ?? [])
      .map((row) => String(typeof row === "string" ? row : row?.detail))
      .join("\n");
    const exactPrimaryKey =
      /SEARCH d USING PRIMARY KEY \(repository_id=\? AND path=\?\)/u.test(details) &&
      /SEARCH f USING PRIMARY KEY \(repository_id=\? AND path=\?\)/u.test(details);
    const paginatedIndexes =
      details.includes("directories_parent_name_idx") && details.includes("files_parent_name_idx");
    return (
      traversal.viewer === "anonymous" &&
      traversal.items === 100_000 &&
      traversal.pages === 1_000 &&
      traversal.maximumPageSize === 100 &&
      traversal.rowsRead !== null &&
      traversal.rowsWritten === 0 &&
      Array.isArray(traversal.queryPlan) &&
      traversal.queryPlan.length > 0 &&
      (exactPrimaryKey || paginatedIndexes) &&
      !/\bSCAN [df]\b/u.test(details)
    );
  });
  if (seed === null || asSafeInteger(seed.rows) === null || seed.rows < 100_000) {
    reasons.push("CP11 inventory did not record a 100k seed scale");
  }
  if (seeded === null || asSafeInteger(seeded.files) === null || seeded.files < 100_000) {
    reasons.push("CP11 inventory did not record the seeded database counts");
  }
  const cleanupClosed =
    afterCleanup !== null &&
    Object.values(afterCleanup).every((value) => asSafeInteger(value) === 0);
  if (!cleanupClosed) {
    reasons.push("CP11 inventory cleanup did not return the catalog counts to zero");
  }
  if (hundredK === undefined) {
    reasons.push(
      "CP11 inventory did not record a complete indexed 100k traversal with rows and query plan",
    );
  }

  const inventory = {
    seeded,
    afterCleanup,
    seed: {
      rows: asSafeInteger(seed?.rows),
      batches: asSafeInteger(seed?.batches),
      elapsedMs: asSafeInteger(seed?.elapsedMs),
    },
    traversals,
    completeness: {
      hasHundredThousandRows: hundredK !== undefined,
      cleanupReturnedToZero: cleanupClosed,
      expectedPages: 1_000,
      maxPageLimit: 100,
    },
  };
  return {
    status: reasons.length === 0 ? "passed" : "failed",
    reasons,
    inventory,
  };
}

export function parseWorkersOutput(value) {
  const vitest = parseVitestOutput(value);
  const inventory = parseInventoryEvidence(value);
  const reasons = [...vitest.reasons, ...inventory.reasons];
  if (reasons.length > 0) {
    return {
      ...failedResult(
        reasons,
        inventory.status === "passed"
          ? { ...vitest.summary, inventory: inventory.inventory }
          : vitest.summary,
      ),
      counts: vitest.counts,
    };
  }
  return passedResult(
    vitest.counts,
    { ...vitest.summary, inventory: inventory.inventory },
    vitest.references,
  );
}

function stateReference(repositoryRoot, value) {
  const absolutePath = isAbsolute(value) ? resolve(value) : resolve(repositoryRoot, value);
  const repositoryPath = normalizeRepositoryPath(relative(repositoryRoot, absolutePath));
  const components = repositoryPath.split("/");
  if (
    repositoryPath === "" ||
    repositoryPath === ".." ||
    repositoryPath.startsWith("../") ||
    !components.includes(".state")
  ) {
    throw new Error("receipt reference must remain under .state");
  }
  return { absolutePath, path: repositoryPath };
}

async function readJsonFile(absolutePath, label) {
  let contents;
  try {
    const fileStat = await stat(absolutePath);
    if (!fileStat.isFile()) throw new Error("not a regular file");
    contents = await readFile(absolutePath);
  } catch {
    throw new Error(`${label} is missing or unreadable`);
  }
  let parsed;
  try {
    parsed = JSON.parse(contents.toString("utf8"));
  } catch {
    throw new Error(`${label} is malformed JSON`);
  }
  const object = asObject(parsed);
  if (object === null) throw new Error(`${label} must contain a JSON object`);
  return { value: object, contents };
}

function hashBytes(contents) {
  return createHash("sha256").update(contents).digest("hex");
}

function assertionCounts(value) {
  if (typeof value === "number") {
    const total = asSafeInteger(value);
    return total === null ? null : { total, passed: total, failed: 0, skipped: 0, flaky: 0 };
  }
  const object = asObject(value);
  if (object === null) return null;
  const total = asSafeInteger(object.total);
  const passed = asSafeInteger(object.passed);
  const failed = asSafeInteger(object.failed) ?? 0;
  const skipped = asSafeInteger(object.skipped) ?? 0;
  const flaky = asSafeInteger(object.flaky) ?? 0;
  if (total === null || passed === null) return null;
  return { total, passed, failed, skipped, flaky };
}

function requestCount(value) {
  if (typeof value === "number") return asSafeInteger(value);
  const object = asObject(value);
  return object === null ? null : asSafeInteger(object.total);
}

function clientVersions(value) {
  const versions = asObject(value);
  if (versions === null) return {};
  return Object.fromEntries(
    CLIENT_VERSION_KEYS.filter((key) => versions[key] !== undefined).map((key) => [
      key,
      versions[key],
    ]),
  );
}

async function parseClientSummary(repositoryRoot, candidate, clientName) {
  const reportValue = asString(candidate.report);
  if (reportValue === null) throw new Error("client result is missing its report path");
  const reportReference = stateReference(repositoryRoot, reportValue);
  const report = await readJsonFile(reportReference.absolutePath, "client report");
  if (report.value.status !== "passed") throw new Error("client report status is not passed");

  const counts = assertionCounts(candidate.assertions ?? report.value.assertions);
  if (counts === null) throw new Error("client result is missing assertion counts");
  if (counts.total === 0) throw new Error("client result reported zero assertions");
  if (counts.passed !== counts.total || counts.failed + counts.skipped + counts.flaky > 0) {
    throw new Error("client result contains failing, skipped, or flaky assertions");
  }
  const requests = requestCount(candidate.requests ?? report.value.requests ?? report.value.counts);
  if (requests === null || requests === 0) {
    throw new Error("client result is missing a nonzero request count");
  }

  const reportCounts = assertionCounts(report.value.assertions);
  if (reportCounts !== null && reportCounts.total !== counts.total) {
    throw new Error("client stdout and report assertion totals differ");
  }

  const references = [
    {
      kind: "report",
      path: reportReference.path,
      sha256: hashBytes(report.contents),
    },
  ];
  const siblingReceiptPath = resolve(reportReference.absolutePath, "..", "receipt.json");
  const requiresReceipt = clientName === "maven";
  try {
    const receipt = await readJsonFile(siblingReceiptPath, "client receipt");
    if (receipt.value.status !== "passed") throw new Error("client receipt status is not passed");
    const receiptCounts = assertionCounts(receipt.value.assertions);
    if (receiptCounts !== null && receiptCounts.total !== counts.total) {
      throw new Error("client receipt assertion total differs from report");
    }
    references.push({
      kind: "receipt",
      path: normalizeRepositoryPath(relative(repositoryRoot, siblingReceiptPath)),
      sha256: hashBytes(receipt.contents),
    });
  } catch (error) {
    if (requiresReceipt) {
      throw new Error(`${clientName} client receipt is missing or unreadable`);
    }
    if (!(error instanceof Error && /missing or unreadable/u.test(error.message))) {
      throw error;
    }
  }

  const versions = clientVersions(report.value.versions);
  return {
    reportPath: reportReference.path,
    receiptPath:
      references.find((reference) => reference.kind === "receipt")?.path ?? reportReference.path,
    assertions: counts.total,
    requests,
    versions,
    references,
  };
}

export async function parseClientOutput(value, repositoryRoot) {
  const candidates = extractJsonObjects(value).filter(
    (candidate) => typeof candidate.status === "string" && typeof candidate.report === "string",
  );
  const reasons = [];

  if (candidates.length !== 2) {
    return failedResult([
      `expected exactly two client result objects, received ${candidates.length}`,
    ]);
  }

  const byClient = new Map();
  const references = [];
  const summary = {};
  const versions = {};
  const counts = emptyCounts();
  for (const candidate of candidates) {
    const report = asString(candidate.report);
    const clientName = report?.includes("gradle-clients-") ? "gradle" : "maven";
    if (candidate.status !== "passed") {
      reasons.push(`${clientName} client failed`);
      if (report !== null) {
        try {
          const reportReference = stateReference(repositoryRoot, report);
          const reportFile = await readJsonFile(reportReference.absolutePath, "client report");
          const reportCounts = assertionCounts(reportFile.value.assertions);
          if (reportCounts === null) {
            counts.total += 1;
            counts.failed += 1;
          } else {
            counts.total += reportCounts.total;
            counts.passed += reportCounts.passed;
            counts.failed +=
              reportCounts.failed +
              (reportCounts.failed + reportCounts.skipped + reportCounts.flaky === 0 ? 1 : 0);
            counts.skipped += reportCounts.skipped;
            counts.flaky += reportCounts.flaky;
            if (reportCounts.failed + reportCounts.skipped + reportCounts.flaky === 0) {
              counts.total += 1;
            }
          }
          references.push({
            kind: "report",
            path: reportReference.path,
            sha256: hashBytes(reportFile.contents),
          });
          summary[clientName] = {
            status: "failed",
            reportPath: reportReference.path,
          };
        } catch (error) {
          reasons.push(
            `${clientName} client: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      byClient.set(clientName, null);
      continue;
    }
    if (byClient.has(clientName)) {
      reasons.push(`received duplicate ${clientName} client results`);
      continue;
    }
    try {
      const parsed = await parseClientSummary(repositoryRoot, candidate, clientName);
      byClient.set(clientName, parsed);
      references.push(...parsed.references);
      counts.total += parsed.assertions;
      counts.passed += parsed.assertions;
      Object.assign(versions, parsed.versions);
      summary[clientName] = {
        assertions: parsed.assertions,
        requests: parsed.requests,
        reportPath: parsed.reportPath,
        receiptPath: parsed.receiptPath,
      };
    } catch (error) {
      reasons.push(
        `${clientName} client: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  for (const name of ["maven", "gradle"]) {
    if (!byClient.has(name)) reasons.push(`missing ${name} client result`);
  }
  if (reasons.length > 0) {
    return { ...failedResult(reasons, summary, references), counts };
  }

  return passedResult(counts, { ...summary, versions }, references);
}

export async function parseRecoveryOutput(value, repositoryRoot) {
  const candidates = extractJsonObjects(value).filter(
    (candidate) =>
      candidate.manifestVersion !== undefined && asObject(candidate.paths)?.receipt !== undefined,
  );
  if (candidates.length !== 1) {
    return failedResult([
      `expected exactly one recovery receipt object, received ${candidates.length}`,
    ]);
  }

  const candidate = candidates[0];
  const reasons = [];
  if (candidate.status !== "passed") reasons.push("recovery status is not passed");
  if (candidate.manifestVersion !== 3) reasons.push("recovery manifest version is not 3");
  const commandCount = asSafeInteger(candidate.commandCount);
  if (commandCount === null || commandCount === 0) {
    reasons.push("recovery command count is missing or zero");
  }
  if (asObject(candidate.completeRestore) === null)
    reasons.push("complete recovery result is missing");
  if (asObject(candidate.repeatedValidation) === null) {
    reasons.push("repeat recovery validation is missing");
  }
  if (typeof candidate.missingObjectRejected !== "string") {
    reasons.push("missing object rejection is absent");
  }
  if (typeof candidate.inconsistentObjectRejected !== "string") {
    reasons.push("inconsistent object rejection is absent");
  }

  let reference = null;
  const rawReceipt = asString(asObject(candidate.paths)?.receipt);
  if (rawReceipt === null) {
    reasons.push("recovery receipt path is missing");
  } else {
    try {
      const resolved = stateReference(repositoryRoot, rawReceipt);
      const receipt = await readJsonFile(resolved.absolutePath, "recovery receipt");
      if (receipt.value.status !== "passed") reasons.push("recovery receipt status is not passed");
      if (receipt.value.manifestVersion !== 3) {
        reasons.push("recovery receipt manifest version is not 3");
      }
      reference = {
        kind: "receipt",
        path: resolved.path,
        sha256: hashBytes(receipt.contents),
      };
    } catch (error) {
      reasons.push(error instanceof Error ? error.message : String(error));
    }
  }

  const references = reference === null ? [] : [reference];
  if (reasons.length > 0) {
    return failedResult(reasons, { commandCount }, references);
  }
  const checks =
    candidate.missingObjectRejected === "R2_OBJECT_MISSING" &&
    candidate.inconsistentObjectRejected === "R2_OBJECT_INCONSISTENT"
      ? 5
      : 0;
  if (checks === 0) {
    return failedResult(
      ["recovery negative receipt codes do not match the contract"],
      {
        commandCount,
      },
      references,
    );
  }
  return passedResult(
    { total: checks, passed: checks, failed: 0, skipped: 0, flaky: 0 },
    {
      commandCount,
      missingObjectRejected: candidate.missingObjectRejected,
      inconsistentObjectRejected: candidate.inconsistentObjectRejected,
    },
    references,
  );
}

export async function parseBrowserOutput(value, repositoryRoot) {
  const candidates = extractJsonObjects(value).filter(
    (candidate) =>
      candidate.status !== undefined &&
      typeof candidate.receipt === "string" &&
      asObject(candidate.tests) !== null,
  );
  if (candidates.length !== 1) {
    return failedResult([
      `expected exactly one browser receipt object, received ${candidates.length}`,
    ]);
  }

  const candidate = candidates[0];
  const reasons = [];
  if (candidate.status !== "passed") reasons.push("browser command status is not passed");
  let reference = null;
  let receiptTests = null;
  try {
    const resolved = stateReference(repositoryRoot, candidate.receipt);
    const receipt = await readJsonFile(resolved.absolutePath, "browser receipt");
    if (receipt.value.status !== "passed") reasons.push("browser receipt status is not passed");
    receiptTests = asObject(receipt.value.tests);
    const commands = receipt.value.commands;
    if (
      !Array.isArray(commands) ||
      commands.length === 0 ||
      !commands.every((command) => asObject(command)?.success === true)
    ) {
      reasons.push("browser receipt contains an unsuccessful or missing command");
    }
    if (asObject(receipt.value.files)?.bootstrapSecretInLogsOrReports !== false) {
      reasons.push("browser receipt does not prove secret-free logs and reports");
    }
    if (receiptTests === null) reasons.push("browser receipt test summary is missing");
    reference = {
      kind: "receipt",
      path: resolved.path,
      sha256: hashBytes(receipt.contents),
    };
  } catch (error) {
    reasons.push(error instanceof Error ? error.message : String(error));
  }

  const counts = {
    total: asSafeInteger(receiptTests?.total) ?? 0,
    passed: asSafeInteger(receiptTests?.passed) ?? 0,
    failed: asSafeInteger(receiptTests?.failed) ?? 0,
    skipped: asSafeInteger(receiptTests?.skipped) ?? 0,
    flaky: asSafeInteger(receiptTests?.flaky) ?? 0,
  };
  const runnerErrors = asSafeInteger(receiptTests?.runnerErrors) ?? 0;
  const failuresTotal = asSafeInteger(receiptTests?.failuresTotal) ?? 0;
  if (counts.total === 0) reasons.push("browser receipt reported zero tests");
  if (counts.passed !== counts.total)
    reasons.push("browser receipt did not contain only passing tests");
  if (counts.failed > 0) reasons.push(`browser receipt reported ${counts.failed} failed tests`);
  if (counts.skipped > 0) reasons.push(`browser receipt reported ${counts.skipped} skipped tests`);
  if (counts.flaky > 0) reasons.push(`browser receipt reported ${counts.flaky} flaky tests`);
  if (runnerErrors > 0) reasons.push(`browser receipt reported ${runnerErrors} runner errors`);
  if (failuresTotal > 0) reasons.push(`browser receipt reported ${failuresTotal} failures`);

  const references = reference === null ? [] : [reference];
  return reasons.length === 0
    ? passedResult(counts, { receiptPath: reference?.path ?? null }, references)
    : { ...failedResult(reasons, { receiptPath: reference?.path ?? null }, references), counts };
}

function zeroAuditVulnerabilities(value) {
  const vulnerabilities = asObject(value);
  return (
    vulnerabilities !== null &&
    ["info", "low", "moderate", "high", "critical"].every(
      (level) => asSafeInteger(vulnerabilities[level]) === 0,
    )
  );
}

export async function parseSecurityOutput(value, repositoryRoot) {
  const candidates = extractJsonObjects(value).filter(
    (candidate) => candidate.schemaVersion === 1 && candidate.kind === "security-gate",
  );
  if (candidates.length !== 1) {
    return failedResult([
      `expected exactly one security gate result, received ${candidates.length}`,
    ]);
  }

  const marker = candidates[0];
  const reasons = [];
  if (marker.status !== "passed") reasons.push("security command status is not passed");
  if (asString(marker.receipt) === null) {
    return failedResult([...reasons, "security receipt path is missing"]);
  }

  let receiptFile;
  try {
    const resolved = stateReference(repositoryRoot, marker.receipt);
    receiptFile = await readJsonFile(resolved.absolutePath, "security receipt");
    receiptFile.path = resolved.path;
  } catch (error) {
    return failedResult([...reasons, error instanceof Error ? error.message : String(error)]);
  }
  const receipt = receiptFile.value;
  if (receipt.schemaVersion !== 1 || receipt.format !== "maven-serverless-security") {
    reasons.push("security receipt format is invalid");
  }
  if (receipt.status !== "passed") reasons.push("security receipt status is not passed");
  if (!Array.isArray(receipt.reasons) || receipt.reasons.length !== 0) {
    reasons.push("security receipt contains failure details");
  }

  const expectedBehaviorIds = [
    "SEC-01",
    "SEC-02",
    "SEC-03",
    "SEC-04",
    "SEC-05",
    "SEC-06",
    "SEC-07",
  ];
  const behaviors = Array.isArray(receipt.behaviors) ? receipt.behaviors : [];
  const observedBehaviorIds = behaviors.map((behavior) => asString(asObject(behavior)?.id));
  if (
    observedBehaviorIds.length !== expectedBehaviorIds.length ||
    expectedBehaviorIds.some((id, index) => observedBehaviorIds[index] !== id) ||
    behaviors.some((behavior) => asObject(behavior)?.status !== "passed")
  ) {
    reasons.push("security receipt does not prove every SEC-01 through SEC-07 behavior");
  }

  const workers = asObject(receipt.workers);
  const workerCounts = asObject(workers?.counts);
  if (
    workers?.status !== "passed" ||
    !Array.isArray(workers.reasons) ||
    workers.reasons.length !== 0 ||
    asSafeInteger(workerCounts?.total) === null ||
    workerCounts.total === 0 ||
    workerCounts.passed !== workerCounts.total ||
    workerCounts.failed !== 0 ||
    workerCounts.skipped !== 0 ||
    workerCounts.flaky !== 0
  ) {
    reasons.push("security receipt does not contain a clean Workers security run");
  }

  const browser = asObject(receipt.browser);
  const browserCounts = asObject(browser?.counts);
  if (
    browser?.status !== "passed" ||
    !Array.isArray(browser.reasons) ||
    browser.reasons.length !== 0 ||
    asSafeInteger(browserCounts?.total) === null ||
    browserCounts.total === 0 ||
    browserCounts.passed !== browserCounts.total ||
    browserCounts.failed !== 0 ||
    browserCounts.skipped !== 0 ||
    browserCounts.flaky !== 0
  ) {
    reasons.push("security receipt does not contain a clean Chromium security run");
  }

  const dependencies = asObject(receipt.dependencies);
  const auditAll = asObject(dependencies?.auditAll);
  const auditProd = asObject(dependencies?.auditProd);
  const wsResolution = asObject(dependencies?.wsResolution);
  if (
    dependencies?.status !== "passed" ||
    auditAll?.status !== "passed" ||
    auditProd?.status !== "passed" ||
    wsResolution?.status !== "passed" ||
    !zeroAuditVulnerabilities(auditAll?.vulnerabilities) ||
    !zeroAuditVulnerabilities(auditProd?.vulnerabilities) ||
    auditAll?.advisoryCount !== 0 ||
    auditProd?.advisoryCount !== 0 ||
    (Array.isArray(auditAll?.advisories) && auditAll.advisories.length !== 0) ||
    (Array.isArray(auditProd?.advisories) && auditProd.advisories.length !== 0) ||
    wsResolution?.expectedVersion !== "8.23.0" ||
    !Array.isArray(wsResolution?.resolvedVersions) ||
    wsResolution.resolvedVersions.length === 0 ||
    wsResolution.resolvedVersions.some((version) => version !== "8.23.0")
  ) {
    reasons.push("security receipt does not prove clean audits and fixed ws resolution");
  }

  const references = [
    {
      kind: "receipt",
      path: receiptFile.path,
      sha256: hashBytes(receiptFile.contents),
    },
  ];
  for (const [label, dependency] of [
    ["audit-all", auditAll],
    ["audit-prod", auditProd],
    ["ws-paths", wsResolution],
  ]) {
    const path = asString(dependency?.path);
    const expectedHash = asString(dependency?.sha256);
    if (path === null || expectedHash === null || !HASH_PATTERN.test(expectedHash)) {
      reasons.push(`security ${label} evidence path or hash is missing`);
      continue;
    }
    try {
      const resolved = stateReference(repositoryRoot, path);
      const contents = await readFile(resolved.absolutePath);
      if (hashBytes(contents) !== expectedHash) {
        reasons.push(`security ${label} evidence hash does not match`);
      }
      references.push({ kind: "evidence", path: resolved.path, sha256: expectedHash });
    } catch (error) {
      reasons.push(
        `security ${label} evidence is missing or unreadable: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  const browserReceiptPath = asString(browser?.receipt);
  if (browserReceiptPath === null) {
    reasons.push("security Chromium receipt path is missing");
  } else {
    try {
      const resolved = stateReference(repositoryRoot, browserReceiptPath);
      const browserReceipt = await readJsonFile(resolved.absolutePath, "security browser receipt");
      if (
        browserReceipt.value.status !== "passed" ||
        asObject(browserReceipt.value.browser)?.project !== "chromium" ||
        asObject(browserReceipt.value.browser)?.suite !== "security" ||
        asObject(browserReceipt.value.files)?.bootstrapSecretInLogsOrReports !== false
      ) {
        reasons.push("security Chromium receipt is incomplete or unsuccessful");
      }
      references.push({
        kind: "receipt",
        path: resolved.path,
        sha256: hashBytes(browserReceipt.contents),
      });
    } catch (error) {
      reasons.push(
        `security Chromium receipt is missing or unreadable: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  const computedCounts = {
    total:
      (asSafeInteger(workerCounts?.total) ?? 0) + (asSafeInteger(browserCounts?.total) ?? 0) + 3,
    passed:
      (asSafeInteger(workerCounts?.passed) ?? 0) + (asSafeInteger(browserCounts?.passed) ?? 0) + 3,
    failed: 0,
    skipped: 0,
    flaky: 0,
  };
  const receiptCounts = asObject(receipt.counts);
  if (
    !["total", "passed", "failed", "skipped", "flaky"].every(
      (key) => asSafeInteger(receiptCounts?.[key]) === computedCounts[key],
    )
  ) {
    reasons.push("security receipt aggregate counts are inconsistent");
  }
  const markerCounts = asObject(marker.counts);
  if (
    !["total", "passed", "failed", "skipped", "flaky"].every(
      (key) => asSafeInteger(markerCounts?.[key]) === computedCounts[key],
    )
  ) {
    reasons.push("security gate marker counts are inconsistent");
  }

  const summary = {
    receiptPath: receiptFile.path,
    behaviors: expectedBehaviorIds,
    workers: workerCounts,
    browser: browserCounts,
    audits: {
      all: auditAll?.vulnerabilities ?? null,
      prod: auditProd?.vulnerabilities ?? null,
      wsVersions: wsResolution?.resolvedVersions ?? null,
    },
  };
  return reasons.length === 0
    ? passedResult(computedCounts, summary, references)
    : { ...failedResult(reasons, summary, references), counts: computedCounts };
}

export function parseBudgetOutput(value) {
  const candidates = extractJsonObjects(value).filter(
    (candidate) =>
      candidate.schemaVersion === 1 &&
      candidate.status !== undefined &&
      asObject(candidate.client) !== null &&
      Array.isArray(candidate.findings),
  );
  if (candidates.length !== 1) {
    return failedResult([`expected exactly one budget receipt, received ${candidates.length}`]);
  }

  const receipt = candidates[0];
  const client = asObject(receipt.client) ?? {};
  const js = asObject(client.js) ?? {};
  const css = asObject(client.css) ?? {};
  const summary = {
    jsGzipBytes: asSafeInteger(js.gzipBytes),
    jsLimitGzipBytes: asSafeInteger(js.limitGzipBytes),
    cssGzipBytes: asSafeInteger(css.gzipBytes),
    cssLimitGzipBytes: asSafeInteger(css.limitGzipBytes),
    workerGzipBytes: asSafeInteger(asObject(receipt.worker)?.gzipBytes),
    entryCount: asSafeInteger(client.entryCount),
    assetReferenceCount: asSafeInteger(client.assetReferenceCount),
  };
  const reasons = [];
  if (receipt.status !== "pass") reasons.push("budget status is not pass");
  if (receipt.findings.length !== 0) reasons.push("budget receipt contains findings");
  if (summary.entryCount === null || summary.entryCount === 0) {
    reasons.push("budget receipt has no client entry");
  }
  if (summary.assetReferenceCount === null || summary.assetReferenceCount === 0) {
    reasons.push("budget receipt has no asset references");
  }
  if (
    summary.jsGzipBytes === null ||
    summary.jsLimitGzipBytes === null ||
    summary.jsGzipBytes > summary.jsLimitGzipBytes
  ) {
    reasons.push("JavaScript gzip budget is missing or exceeded");
  }
  if (
    summary.cssGzipBytes === null ||
    summary.cssLimitGzipBytes === null ||
    summary.cssGzipBytes > summary.cssLimitGzipBytes
  ) {
    reasons.push("CSS gzip budget is missing or exceeded");
  }
  if (summary.workerGzipBytes === null || summary.workerGzipBytes === 0) {
    reasons.push("Worker gzip size is missing");
  }

  if (reasons.length > 0) return failedResult(reasons, summary);
  return passedResult({ total: 1, passed: 1, failed: 0, skipped: 0, flaky: 0 }, summary);
}

export async function parseLoadOutput(value, repositoryRoot) {
  const candidates = extractJsonObjects(value).filter(
    (candidate) =>
      typeof candidate.status === "string" &&
      typeof candidate.receipt === "string" &&
      candidate.uploadScenarioCount !== undefined,
  );
  if (candidates.length !== 1) {
    return failedResult([`expected exactly one load gate result, received ${candidates.length}`]);
  }

  const commandResult = candidates[0];
  const reasons = [];
  if (commandResult.status !== "passed") reasons.push("load command status is not passed");
  if (!Array.isArray(commandResult.findings) || commandResult.findings.length !== 0) {
    reasons.push("load command reported findings");
  }
  if (asObject(commandResult.memoryGate)?.passed !== true) {
    reasons.push("load command memory gate did not pass");
  }

  let parsedReceipt;
  let reference = null;
  try {
    const resolved = stateReference(repositoryRoot, commandResult.receipt);
    parsedReceipt = await readJsonFile(resolved.absolutePath, "load receipt");
    reference = {
      kind: "receipt",
      path: resolved.path,
      sha256: hashBytes(parsedReceipt.contents),
    };
  } catch (error) {
    return failedResult([error instanceof Error ? error.message : String(error)]);
  }

  const receipt = parsedReceipt.value;
  if (receipt.schemaVersion !== 1) reasons.push("load receipt schema version is not 1");
  if (receipt.format !== "maven-serverless-load") {
    reasons.push("load receipt format is invalid");
  }
  if (receipt.status !== "passed") reasons.push("load receipt status is not passed");
  if (!Array.isArray(receipt.findings) || receipt.findings.length !== 0) {
    reasons.push("load receipt contains findings");
  }

  const reads = asObject(receipt.reads);
  const ttfb = asObject(reads?.ttfbMs);
  if (reads === null) {
    reasons.push("load receipt read profile is missing");
  } else {
    if (reads.warmupRequests !== 50) reasons.push("load read warmup count is not 50");
    if (reads.concurrency !== 20) reasons.push("load read concurrency is not 20");
    if (reads.requestedRequests !== 2_000) reasons.push("load read request target is not 2000");
    if (reads.completedRequests !== 2_000) reasons.push("load read request count is not 2000");
    if (reads.errors !== 0) reasons.push("load read errors are nonzero");
    if (typeof ttfb?.p95 !== "number" || !Number.isFinite(ttfb.p95) || ttfb.p95 > 200) {
      reasons.push("load read TTFB p95 is missing or above 200 ms");
    }
  }

  if (!Array.isArray(receipt.uploads) || receipt.uploads.length < 12) {
    reasons.push("load receipt does not contain all 12 upload scenarios");
  }
  const uploadScenarios = new Set();
  if (Array.isArray(receipt.uploads)) {
    for (const upload of receipt.uploads) {
      const scenario = asObject(upload);
      if (scenario === null) {
        reasons.push("load receipt contains a malformed upload scenario");
        continue;
      }
      const key = loadScenarioKey(
        asSafeInteger(scenario.sizeBytes),
        scenario.lengthMode,
        asSafeInteger(scenario.concurrency),
      );
      if (!EXPECTED_LOAD_SCENARIOS.has(key)) {
        reasons.push(`load receipt contains an unexpected upload scenario ${key}`);
      } else if (uploadScenarios.has(key)) {
        reasons.push(`load receipt duplicates upload scenario ${key}`);
      }
      uploadScenarios.add(key);
      if (scenario.status !== "passed") {
        reasons.push(`load receipt upload scenario ${key} did not pass`);
      }
      if (asSafeInteger(scenario.requestCount) !== scenario.concurrency) {
        reasons.push(`load receipt upload scenario ${key} has an invalid request count`);
      }
      if (
        !Array.isArray(scenario.artifacts) ||
        scenario.artifacts.length !== scenario.concurrency ||
        !scenario.artifacts.every(
          (artifact) =>
            asObject(artifact)?.sizeBytes === scenario.sizeBytes &&
            asObject(artifact)?.getVerified === true &&
            /^[a-f0-9]{64}$/u.test(asObject(artifact)?.sha256 ?? ""),
        )
      ) {
        reasons.push(`load receipt upload scenario ${key} did not verify every request`);
      }
      if (
        scenario.lengthMode === "unknown" &&
        scenario.concurrency === 4 &&
        (scenario.fifthUnknownStatus !== 429 ||
          scenario.slotReleaseProbeStatus !== 201 ||
          asObject(scenario.slotReleaseProbeVerification)?.getVerified !== true ||
          asObject(scenario.abortedUnknownUpload)?.outcome !== "client_aborted" ||
          asObject(scenario.rejectedUploadVerification)?.published !== false)
      ) {
        reasons.push(`load receipt admission probe ${key} has invalid statuses`);
      }
    }
  }
  if (uploadScenarios.size !== EXPECTED_LOAD_SCENARIOS.size) {
    reasons.push("load receipt upload scenario matrix is incomplete");
  }
  if (asObject(receipt.uploadGate)?.passed !== true) {
    reasons.push("load receipt upload gate did not pass");
  }
  if (asSafeInteger(commandResult.uploadScenarioCount) !== receipt.uploads?.length) {
    reasons.push("load stdout and receipt upload scenario counts differ");
  }
  const slowConsumer = asObject(receipt.slowConsumer);
  const verifiedSlowGet = asObject(slowConsumer?.verifiedGet);
  if (
    slowConsumer === null ||
    slowConsumer.cancellation !== "after_2MiB" ||
    slowConsumer.postCancelHeadStatus !== 200 ||
    verifiedSlowGet === null ||
    typeof verifiedSlowGet.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(verifiedSlowGet.sha256) ||
    asSafeInteger(verifiedSlowGet.bytes) === null ||
    verifiedSlowGet.bytes === 0 ||
    verifiedSlowGet.bytes !== asSafeInteger(slowConsumer.sizeBytes)
  ) {
    reasons.push("load receipt slow consumer result is missing");
  }

  const memory = asObject(receipt.memory);
  const memoryGate = asObject(memory?.gate);
  const memoryEvidence = asObject(memory?.evidence);
  if (memory === null) reasons.push("load receipt memory profile is missing");
  if (memoryGate?.passed !== true) reasons.push("load receipt memory gate did not pass");
  if (asObject(memory?.profileGate)?.passed !== true) {
    reasons.push("load receipt inspector profile gate did not pass");
  }
  if (!Array.isArray(memory?.profiles) || memory.profiles.length < 12) {
    reasons.push("load receipt does not contain all 12 streaming memory profiles");
  }
  const memoryScenarios = new Set();
  if (Array.isArray(memory?.profiles)) {
    for (const profile of memory.profiles) {
      const scenario = asObject(profile);
      if (scenario === null) {
        reasons.push("load receipt contains a malformed memory profile");
        continue;
      }
      const key = loadScenarioKey(
        asSafeInteger(scenario.artifactBytes),
        scenario.lengthMode,
        asSafeInteger(scenario.concurrency),
      );
      if (!EXPECTED_LOAD_SCENARIOS.has(key)) {
        reasons.push(`load receipt contains an unexpected memory profile ${key}`);
      } else if (memoryScenarios.has(key)) {
        reasons.push(`load receipt duplicates memory profile ${key}`);
      }
      memoryScenarios.add(key);
      if (
        asSafeInteger(scenario.baselineBackingBytes) === null ||
        asSafeInteger(scenario.peakBackingBytes) === null
      ) {
        reasons.push(`load receipt memory profile ${key} is incomplete`);
      }
    }
  }
  if (memoryScenarios.size !== EXPECTED_LOAD_SCENARIOS.size) {
    reasons.push("load receipt streaming memory matrix is incomplete");
  }
  if (memoryEvidence?.largestArtifactBytes !== 67_108_864) {
    reasons.push("load receipt did not measure a 64 MiB artifact");
  }
  const isolation = asObject(receipt.isolation);
  if (isolation === null) {
    reasons.push("load receipt isolation summary is missing");
  } else {
    if (isolation.cloudCredentialsPresent !== false) {
      reasons.push("load receipt did not prove cloud-credential isolation");
    }
    if (
      isolation.persistenceRemoved !== true ||
      isolation.configRemoved !== true ||
      isolation.devVarsRemoved !== true
    ) {
      reasons.push("load receipt did not clean all private run artifacts");
    }
    if (
      !Array.isArray(isolation.cleanup) ||
      isolation.cleanup.length === 0 ||
      !isolation.cleanup.every((entry) => asObject(entry)?.success === true)
    ) {
      reasons.push("load receipt cleanup status contains a failure");
    }
  }
  const sources = asObject(receipt.sources);
  if (
    sources === null ||
    asObject(sources.gate)?.passed !== true ||
    !Array.isArray(sources.before) ||
    sources.before.length === 0 ||
    !Array.isArray(sources.after) ||
    sources.after.length === 0
  ) {
    reasons.push("load receipt source stability gate did not pass");
  } else {
    const beforeHashes = new Map();
    const afterHashes = new Map();
    for (const [label, entries, target] of [
      ["before", sources.before, beforeHashes],
      ["after", sources.after, afterHashes],
    ]) {
      for (const entry of entries) {
        const source = asObject(entry);
        const sourcePath = asString(source?.path);
        const sourceHash = asString(source?.sha256);
        if (sourcePath === null || sourceHash === null || !HASH_PATTERN.test(sourceHash)) {
          reasons.push(`load receipt ${label} source entry is malformed`);
          continue;
        }
        const absolutePath = resolve(repositoryRoot, sourcePath);
        const relativePath = relative(repositoryRoot, absolutePath);
        if (
          isAbsolute(sourcePath) ||
          relativePath === "" ||
          relativePath === ".." ||
          relativePath.startsWith(`..${sep}`)
        ) {
          reasons.push(`load receipt ${label} source path escapes the repository`);
          continue;
        }
        target.set(normalizeRepositoryPath(relativePath), sourceHash);
        try {
          const currentHash = createHash("sha256")
            .update(await readFile(absolutePath))
            .digest("hex");
          if (currentHash !== sourceHash) {
            reasons.push(`load receipt source hash changed for ${sourcePath}`);
          }
        } catch {
          reasons.push(`load receipt source is missing or unreadable: ${sourcePath}`);
        }
      }
    }
    if (JSON.stringify([...beforeHashes]) !== JSON.stringify([...afterHashes])) {
      reasons.push("load receipt source manifest changed during the run");
    }
  }
  if (!Array.isArray(receipt.limitations) || receipt.limitations.length === 0) {
    reasons.push("load receipt limitations are missing");
  }

  const profile = {
    versions: asObject(receipt.versions),
    reads,
    uploads: receipt.uploads,
    uploadGate: receipt.uploadGate,
    slowConsumer: receipt.slowConsumer,
    memory,
    isolation,
    sources: receipt.sources,
    limitations: receipt.limitations,
  };
  const references = [reference];
  if (reasons.length > 0) return failedResult(reasons, { profile }, references);

  const checks = 3;
  return passedResult(
    { total: checks, passed: checks, failed: 0, skipped: 0, flaky: 0 },
    { profile },
    references,
  );
}

export async function evaluateParsedGate(kind, output, repositoryRoot) {
  if (kind === "vitest") return parseVitestOutput(output);
  if (kind === "workers") return parseWorkersOutput(output);
  if (kind === "clients") return parseClientOutput(output, repositoryRoot);
  if (kind === "recovery") return parseRecoveryOutput(output, repositoryRoot);
  if (kind === "browser") return parseBrowserOutput(output, repositoryRoot);
  if (kind === "security") return parseSecurityOutput(output, repositoryRoot);
  if (kind === "budget") return parseBudgetOutput(output);
  if (kind === "load") return parseLoadOutput(output, repositoryRoot);
  throw new Error(`Unknown release gate kind: ${kind}`);
}

export function isSha256(value) {
  return typeof value === "string" && HASH_PATTERN.test(value);
}
