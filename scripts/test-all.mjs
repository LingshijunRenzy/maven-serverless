import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  aggregateCounts,
  redactText,
  evaluateGate,
  requiredGateCountReasons,
  validateBehaviorManifest,
} from "./release-gate.mjs";
import { runPackageScript } from "./release-gate-child.mjs";

const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const GATES = [
  { id: "build", script: "build", kind: "command" },
  { id: "typecheck", script: "typecheck", kind: "command" },
  { id: "lint", script: "lint", kind: "command" },
  { id: "format", script: "format:check", kind: "command" },
  { id: "unit", script: "test:unit", kind: "vitest" },
  { id: "workers", script: "test:workers", kind: "workers" },
  { id: "security", script: "test:security", kind: "security" },
  { id: "clients", script: "test:clients", kind: "clients" },
  { id: "recovery", script: "test:recovery", kind: "recovery" },
  { id: "browser", script: "test:browser", kind: "browser" },
  { id: "budget", script: "check:budgets", kind: "budget" },
];

function cleanReason(value) {
  return redactText(value).replaceAll(/\s+/gu, " ").trim().slice(0, 500);
}

async function main() {
  const startedAt = new Date().toISOString();
  const started = Date.now();
  const gates = [];

  for (const definition of GATES) {
    process.stderr.write(`[test:all] ${definition.id}: running\n`);
    const child = await runPackageScript(definition.script, { cwd: REPOSITORY_ROOT });
    const output = `${child.stdout}\n${child.stderr}`;
    const evaluated = await evaluateGate({
      kind: definition.kind,
      exitCode: child.exitCode,
      signal: child.signal,
      output,
      repositoryRoot: REPOSITORY_ROOT,
    });
    const extraReasons = [];
    if (child.timedOut) extraReasons.push("child timed out");
    if (child.overflowed) extraReasons.push("child output exceeded the safe capture limit");
    const reasons = [...extraReasons, ...evaluated.reasons].map(cleanReason);
    const status =
      child.timedOut || child.overflowed || reasons.length > 0 || evaluated.status !== "passed"
        ? "failed"
        : "passed";
    const gate = {
      id: definition.id,
      script: definition.script,
      command: child.command,
      status,
      exitCode: child.exitCode,
      signal: child.signal,
      durationMs: child.durationMs,
      counts: evaluated.counts,
      reasons: [...new Set(reasons)],
      summary: evaluated.summary,
      references: evaluated.references,
    };
    gates.push(gate);
    if (status === "passed") {
      const measured =
        gate.counts.total === 0
          ? ""
          : ` (${gate.counts.passed}/${gate.counts.total}, skipped ${gate.counts.skipped}, flaky ${gate.counts.flaky})`;
      process.stderr.write(`[test:all] ${definition.id}: passed${measured}\n`);
    } else {
      process.stderr.write(
        `[test:all] ${definition.id}: failed exit=${child.exitCode}${reasons.length === 0 ? "" : ` - ${reasons.join("; ")}`}\n`,
      );
    }
  }

  const behaviorReasons = requiredGateCountReasons(gates);
  let behaviorManifest;
  try {
    behaviorManifest = await validateBehaviorManifest(REPOSITORY_ROOT);
  } catch (error) {
    behaviorManifest = {
      status: "failed",
      reasons: [error instanceof Error ? error.message : String(error)],
    };
    behaviorReasons.push(behaviorManifest.reasons[0]);
  }
  if (behaviorReasons.length > 0) {
    process.stderr.write(
      `[test:all] mandatory behavior coverage failed - ${behaviorReasons.join("; ")}\n`,
    );
  }
  const status =
    behaviorReasons.length === 0 &&
    gates.length === GATES.length &&
    gates.every((gate) => gate.status === "passed")
      ? "passed"
      : "failed";
  const marker = {
    schemaVersion: 1,
    kind: "test-all",
    status,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    gates,
    totals: {
      gates: {
        total: gates.length,
        passed: gates.filter((gate) => gate.status === "passed").length,
        failed: gates.filter((gate) => gate.status === "failed").length,
        skipped: 0,
      },
      tests: aggregateCounts(gates),
    },
    behaviorManifest,
    ...(behaviorReasons.length === 0 ? {} : { reasons: behaviorReasons }),
  };
  process.stdout.write(`RELEASE_GATE_RESULT:${JSON.stringify(marker)}\n`);
  if (status !== "passed") process.exitCode = 1;
}

main().catch((error) => {
  const reason = cleanReason(error instanceof Error ? error.message : String(error));
  process.stderr.write(`[test:all] failed: ${reason}\n`);
  process.stdout.write(
    `RELEASE_GATE_RESULT:${JSON.stringify({
      schemaVersion: 1,
      kind: "test-all",
      status: "failed",
      startedAt: null,
      finishedAt: new Date().toISOString(),
      durationMs: 0,
      gates: [],
      totals: {
        gates: { total: 0, passed: 0, failed: 1, skipped: 0 },
        tests: { total: 0, passed: 0, failed: 0, skipped: 0, flaky: 0 },
      },
      behaviorManifest: { status: "failed", reasons: [reason] },
      reasons: [reason],
    })}\n`,
  );
  process.exitCode = 1;
});
