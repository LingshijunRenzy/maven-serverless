import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, open, readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import {
  evaluateParsedGate,
  extractJsonObjects,
  isSha256,
  normalizeOutput,
} from "./release-gate-parsers.mjs";

const FORBIDDEN_KEYS = new Set([
  "authorization",
  "cookie",
  "credential",
  "credentials",
  "password",
  "privatekey",
  "secret",
  "token",
]);

function isForbiddenReceiptKey(key) {
  const normalized = key.toLowerCase().replaceAll(/[_-]/gu, "");
  return (
    FORBIDDEN_KEYS.has(normalized) ||
    /secret(?:hash|value)?$/u.test(normalized) ||
    /(?:access|auth|bearer|client|refresh|session|token)(?:token|secret|hash|value)$/u.test(
      normalized,
    )
  );
}
const REQUIRED_TEST_ALL_GATES = [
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
];
const BEHAVIOR_MANIFEST_PATH = "scripts/p0-behavior-manifest.json";
const REQUIRED_BEHAVIOR_GROUPS = new Map([
  ["PATH", 6],
  ["AUTH", 8],
  ["STORE", 6],
  ["MAVEN", 12],
  ["CLIENT", 6],
  ["REPO", 4],
  ["OPS", 7],
  ["UI", 6],
  ["SEC", 7],
]);
export const REQUIRED_GATE_MINIMUM_TESTS = {
  unit: 324,
  workers: 310,
  security: 88,
  clients: 412,
  recovery: 5,
  browser: 21,
  budget: 1,
};

const SENSITIVE_PATTERNS = [
  /\bAuthorization\s*:\s*(?:Basic|Bearer)\s+[^\s]+/giu,
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gu,
  /\bBasic\s+[A-Za-z0-9+/]+=*/gu,
  /\b(?:password|secret|token|cookie)\s*[:=]\s*[^\s]+/giu,
  /\b__Host-[A-Za-z0-9_-]+=[^;\s]+/gu,
];

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

export async function validateBehaviorManifest(repositoryRoot) {
  const manifestPath = resolve(repositoryRoot, BEHAVIOR_MANIFEST_PATH);
  const manifestBytes = await readFile(manifestPath);
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  if (
    manifest === null ||
    typeof manifest !== "object" ||
    Array.isArray(manifest) ||
    manifest.schemaVersion !== 1 ||
    !Array.isArray(manifest.groups) ||
    manifest.files === null ||
    typeof manifest.files !== "object" ||
    Array.isArray(manifest.files)
  ) {
    throw new Error("P0 behavior manifest has an invalid schema");
  }

  const groups = new Map();
  const behaviorIds = new Set();
  const referencedFiles = new Set();
  for (const group of manifest.groups) {
    if (
      group === null ||
      typeof group !== "object" ||
      typeof group.id !== "string" ||
      !Array.isArray(group.behaviorIds) ||
      !Array.isArray(group.files) ||
      groups.has(group.id)
    ) {
      throw new Error("P0 behavior manifest contains a malformed or duplicate group");
    }
    const expectedCount = REQUIRED_BEHAVIOR_GROUPS.get(group.id);
    if (expectedCount === undefined || group.behaviorIds.length !== expectedCount) {
      throw new Error(`P0 behavior group ${group.id} has an invalid behavior count`);
    }
    for (const [index, behaviorId] of group.behaviorIds.entries()) {
      const expectedId = `${group.id}-${String(index + 1).padStart(2, "0")}`;
      if (behaviorId !== expectedId || behaviorIds.has(behaviorId)) {
        throw new Error(`P0 behavior group ${group.id} has an invalid behavior ID`);
      }
      behaviorIds.add(behaviorId);
    }
    for (const file of group.files) {
      if (typeof file !== "string" || !Object.hasOwn(manifest.files, file)) {
        throw new Error(`P0 behavior group ${group.id} references an undeclared file`);
      }
      referencedFiles.add(file);
    }
    groups.set(group.id, {
      behaviorIds: [...group.behaviorIds],
      files: [...group.files],
    });
  }

  const requiredGroups = [...REQUIRED_BEHAVIOR_GROUPS.keys()];
  if (
    groups.size !== requiredGroups.length ||
    requiredGroups.some((id) => !groups.has(id)) ||
    behaviorIds.size !==
      [...REQUIRED_BEHAVIOR_GROUPS.values()].reduce((total, count) => total + count, 0)
  ) {
    throw new Error("P0 behavior manifest does not contain the complete required matrix");
  }

  const declaredFiles = Object.keys(manifest.files).sort();
  if (
    declaredFiles.length !== referencedFiles.size ||
    declaredFiles.some((file) => !referencedFiles.has(file))
  ) {
    throw new Error("P0 behavior manifest files and group references do not match");
  }
  for (const file of declaredFiles) {
    const expectedSha256 = manifest.files[file];
    if (
      typeof expectedSha256 !== "string" ||
      !/^[a-f0-9]{64}$/u.test(expectedSha256) ||
      isAbsolute(file) ||
      file.includes("\\") ||
      relative(repositoryRoot, resolve(repositoryRoot, file)).startsWith("..")
    ) {
      throw new Error(`P0 behavior manifest file entry is invalid: ${file}`);
    }
    const actualSha256 = sha256(await readFile(resolve(repositoryRoot, file)));
    if (actualSha256 !== expectedSha256) {
      throw new Error(`P0 behavior test file changed without manifest review: ${file}`);
    }
  }

  return {
    status: "passed",
    manifestSha256: sha256(manifestBytes),
    groups: groups.size,
    behaviorIds: behaviorIds.size,
    files: declaredFiles.length,
  };
}

function emptyCounts() {
  return {
    total: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    flaky: 0,
  };
}

function assertExitState(exitCode, signal) {
  if (signal !== null && signal !== undefined) {
    return `child terminated with signal ${signal}`;
  }
  if (exitCode !== 0) {
    return `child exited with code ${exitCode ?? "unknown"}`;
  }
  return null;
}

export async function evaluateGate(input) {
  const exitReason = assertExitState(input.exitCode, input.signal);
  if (input.kind === "command") {
    return {
      status: exitReason === null ? "passed" : "failed",
      reasons: exitReason === null ? [] : [exitReason],
      counts: emptyCounts(),
      summary: null,
      references: [],
    };
  }

  let parsed;
  try {
    parsed = await evaluateParsedGate(input.kind, input.output ?? "", input.repositoryRoot);
  } catch (error) {
    parsed = {
      status: "failed",
      reasons: [error instanceof Error ? error.message : String(error)],
      counts: emptyCounts(),
      summary: null,
      references: [],
    };
  }

  const reasons = [...parsed.reasons];
  if (exitReason !== null) reasons.unshift(exitReason);
  return {
    ...parsed,
    status: reasons.length === 0 && parsed.status === "passed" ? "passed" : "failed",
    reasons: [...new Set(reasons)],
  };
}

export function redactText(value) {
  let output = normalizeOutput(value);
  for (const pattern of SENSITIVE_PATTERNS) {
    output = output.replaceAll(pattern, "[redacted]");
  }
  return output;
}

function sanitizeValue(value, seen = new Set()) {
  if (typeof value === "string") return redactText(value);
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[circular]";
  const ancestors = new Set(seen);
  ancestors.add(value);
  if (Array.isArray(value)) return value.map((entry) => sanitizeValue(entry, ancestors));

  const sanitized = {};
  for (const [key, entry] of Object.entries(value)) {
    if (isForbiddenReceiptKey(key)) {
      sanitized[key] = "[redacted]";
    } else {
      sanitized[key] = sanitizeValue(entry, ancestors);
    }
  }
  return sanitized;
}

function forbiddenReceiptKey(value, path = "receipt") {
  if (value === null || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const nested = forbiddenReceiptKey(value[index], `${path}[${index}]`);
      if (nested !== null) return nested;
    }
    return null;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (isForbiddenReceiptKey(key)) return `${path}.${key}`;
    const nested = forbiddenReceiptKey(entry, `${path}.${key}`);
    if (nested !== null) return nested;
  }
  return null;
}

export function assertSanitizedReceipt(receipt) {
  const forbidden = forbiddenReceiptKey(receipt);
  if (forbidden !== null) {
    throw new Error(`${forbidden} contains a forbidden credential key; sanitize the receipt`);
  }
  const text = JSON.stringify(receipt);
  for (const pattern of SENSITIVE_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(text)) {
      throw new Error("receipt contains credential-shaped text; sanitize the receipt");
    }
  }
}

function releaseRunId(receipt) {
  if (typeof receipt.runId === "string" && /^[A-Za-z0-9._-]{1,100}$/u.test(receipt.runId)) {
    return receipt.runId;
  }
  return `${new Date().toISOString().replaceAll(/[:.]/gu, "-")}-${randomBytes(6).toString("hex")}`;
}

export async function writeReleaseReceipt(repositoryRoot, receipt) {
  const stateRoot = resolve(repositoryRoot, ".state/release-runs");
  const runRoot = resolve(stateRoot, releaseRunId(receipt));
  await mkdir(stateRoot, { recursive: true, mode: 0o700 });
  await chmod(stateRoot, 0o700);
  await mkdir(runRoot, { mode: 0o700 });
  await chmod(runRoot, 0o700);

  const sanitized = sanitizeValue(receipt);
  assertSanitizedReceipt(sanitized);
  const target = resolve(runRoot, "release-receipt.json");
  const handle = await open(target, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(sanitized, null, 2)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await chmod(target, 0o600);
  return target;
}

export function parseReleaseGateOutput(value) {
  const output = normalizeOutput(value);
  const lines = output.split("\n").filter((line) => line.startsWith("RELEASE_GATE_RESULT:"));
  if (lines.length !== 1) {
    throw new Error(`expected exactly one RELEASE_GATE_RESULT marker, received ${lines.length}`);
  }
  const marker = lines[0]?.slice("RELEASE_GATE_RESULT:".length).trim();
  let parsed;
  try {
    parsed = JSON.parse(marker);
  } catch {
    throw new Error("RELEASE_GATE_RESULT marker is malformed JSON");
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    parsed.schemaVersion !== 1 ||
    parsed.kind !== "test-all" ||
    !Array.isArray(parsed.gates)
  ) {
    throw new Error("RELEASE_GATE_RESULT marker has an invalid schema");
  }
  const identifiers = new Set();
  for (const gate of parsed.gates) {
    if (
      typeof gate !== "object" ||
      gate === null ||
      typeof gate.id !== "string" ||
      !["passed", "failed"].includes(gate.status) ||
      !Number.isSafeInteger(gate.exitCode)
    ) {
      throw new Error("RELEASE_GATE_RESULT contains a malformed gate");
    }
    if (identifiers.has(gate.id)) {
      throw new Error(`RELEASE_GATE_RESULT contains duplicate gate ${gate.id}`);
    }
    identifiers.add(gate.id);
    const counts = gate.counts;
    if (
      typeof counts !== "object" ||
      counts === null ||
      !["total", "passed", "failed", "skipped", "flaky"].every(
        (key) => Number.isSafeInteger(counts[key]) && counts[key] >= 0,
      ) ||
      counts.total !== counts.passed + counts.failed + counts.skipped + counts.flaky
    ) {
      throw new Error(`RELEASE_GATE_RESULT contains invalid counts for ${gate.id}`);
    }
    for (const reference of gate.references ?? []) {
      if (!isSha256(reference.sha256)) {
        throw new Error(`RELEASE_GATE_RESULT contains an invalid hash for ${gate.id}`);
      }
    }
  }
  const missingGates = REQUIRED_TEST_ALL_GATES.filter((id) => !identifiers.has(id));
  const unexpectedGates = [...identifiers].filter((id) => !REQUIRED_TEST_ALL_GATES.includes(id));
  if (missingGates.length > 0 || unexpectedGates.length > 0) {
    throw new Error(
      `RELEASE_GATE_RESULT is missing required gates [${missingGates.join(", ")}] or includes unexpected gates [${unexpectedGates.join(", ")}]`,
    );
  }
  const status =
    parsed.gates.length > 0 && parsed.gates.every((gate) => gate.status === "passed")
      ? "passed"
      : "failed";
  if (parsed.status !== status) {
    throw new Error("RELEASE_GATE_RESULT aggregate status does not match its gates");
  }
  const behaviorReasons = requiredGateCountReasons(parsed.gates);
  if (behaviorReasons.length > 0) {
    throw new Error(behaviorReasons.join("; "));
  }
  if (
    parsed.behaviorManifest?.status !== "passed" ||
    !/^[a-f0-9]{64}$/u.test(parsed.behaviorManifest?.manifestSha256 ?? "") ||
    parsed.behaviorManifest?.behaviorIds !== 62 ||
    parsed.behaviorManifest?.groups !== 9 ||
    parsed.behaviorManifest?.files !== 83
  ) {
    throw new Error("RELEASE_GATE_RESULT does not contain a complete P0 behavior manifest");
  }
  return parsed;
}

export function aggregateCounts(gates) {
  const totals = emptyCounts();
  for (const gate of gates) {
    totals.total += gate.counts.total;
    totals.passed += gate.counts.passed;
    totals.failed += gate.counts.failed;
    totals.skipped += gate.counts.skipped;
    totals.flaky += gate.counts.flaky;
  }
  return totals;
}

export function requiredGateCountReasons(gates) {
  const reasons = [];
  const byId = new Map(gates.map((gate) => [gate.id, gate]));
  for (const [id, minimum] of Object.entries(REQUIRED_GATE_MINIMUM_TESTS)) {
    const gate = byId.get(id);
    const total = gate?.counts?.total;
    if (!Number.isSafeInteger(total)) {
      reasons.push(`${id} gate did not report a test count`);
    } else if (total < minimum) {
      reasons.push(
        `${id} gate reported ${total} mandatory checks; at least ${minimum} are required`,
      );
    }
  }
  return reasons;
}

export function parseJsonObjectOutput(value) {
  const objects = extractJsonObjects(value);
  return objects.at(-1) ?? null;
}
