import { evaluateGate, REQUIRED_GATE_MINIMUM_TESTS, redactText } from "./release-gate.mjs";
import { runPackageScript } from "./release-gate-child.mjs";

const [script, kind] = process.argv.slice(2);
if (typeof script !== "string" || typeof kind !== "string") {
  throw new Error("usage: run-checked-script.mjs <package-script> <gate-kind>");
}

const child = await runPackageScript(script);
process.stdout.write(child.stdout);
process.stderr.write(child.stderr);
const evaluated = await evaluateGate({
  kind,
  exitCode: child.exitCode,
  signal: child.signal,
  output: `${child.stdout}\n${child.stderr}`,
  repositoryRoot: process.cwd(),
});
const reasons = [...evaluated.reasons];
const minimum = REQUIRED_GATE_MINIMUM_TESTS[kind];
if (
  Number.isSafeInteger(minimum) &&
  (!Number.isSafeInteger(evaluated.counts.total) || evaluated.counts.total < minimum)
) {
  reasons.push(
    `${kind} gate reported ${evaluated.counts.total ?? "an invalid"} checks; at least ${minimum} are required`,
  );
}
if (child.timedOut) reasons.push("child timed out");
if (child.overflowed) reasons.push("child output exceeded the safe capture limit");
const status =
  child.exitCode === 0 &&
  child.signal === null &&
  !child.timedOut &&
  !child.overflowed &&
  evaluated.status === "passed" &&
  reasons.length === 0
    ? "passed"
    : "failed";
process.stdout.write(
  `CHECKED_SCRIPT_RESULT:${JSON.stringify({
    script,
    kind,
    status,
    exitCode: child.exitCode,
    signal: child.signal,
    counts: evaluated.counts,
    reasons: [...new Set(reasons.map((reason) => redactText(reason)))],
  })}\n`,
);
if (status !== "passed") {
  process.exitCode = 1;
}
