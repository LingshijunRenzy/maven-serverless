const ansiEscapePattern = new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, "gu");

const summaryStates = [
  ["passed", "passed"],
  ["failed", "failed"],
  ["skipped", "skipped"],
  ["flaky", "flaky"],
  ["timedOut", "timed out"],
  ["interrupted", "interrupted"],
  ["didNotRun", "did not run"],
];

function normalizeOutput(value) {
  return String(value ?? "")
    .replaceAll(ansiEscapePattern, "")
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n");
}

function parseCount(value) {
  if (!/^\d+$/u.test(value)) {
    return null;
  }
  const count = Number(value);
  return Number.isSafeInteger(count) ? count : null;
}

/**
 * Evaluate the list reporter's final summary as a fail-closed browser receipt gate.
 *
 * @param {{
 *   stdout?: unknown,
 *   stderr?: unknown,
 *   exitCode?: unknown,
 *   signal?: unknown,
 * }} input
 */
export function evaluatePlaywrightRun(input) {
  const output = normalizeOutput(`${input.stdout ?? ""}\n${input.stderr ?? ""}`);
  const lines = output.split("\n");
  const reasons = [];
  const rawCounts = {
    passed: 0,
    failed: 0,
    skipped: 0,
    flaky: 0,
    timedOut: 0,
    interrupted: 0,
    didNotRun: 0,
  };
  const seenStates = new Set();
  const runningCounts = [];
  let runnerErrors = 0;
  let resultRows = 0;

  for (const line of lines) {
    const runningMatch = line.match(
      /^\s*Running\s+(\d+)\s+tests?\s+using\s+\d+\s+workers?(?:,.*)?\s*$/iu,
    );
    if (runningMatch !== null) {
      const count = parseCount(runningMatch[1] ?? "");
      if (count !== null) {
        runningCounts.push(count);
      }
      continue;
    }

    const runnerErrorMatch = line.match(
      /^\s*(\d+)\s+errors?\s+(?:was|were)\s+not\s+a\s+part\s+of\s+any\s+test(?:,\s*see above for details)?\s*$/iu,
    );
    if (runnerErrorMatch !== null) {
      const count = parseCount(runnerErrorMatch[1] ?? "");
      if (count !== null) {
        runnerErrors += count;
      }
      continue;
    }

    if (/^\s*[✓✘-]\s+\d+\s+\[/u.test(line)) {
      resultRows += 1;
      continue;
    }

    for (const [state, label] of summaryStates) {
      const escapedLabel = label.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      const summaryMatch = line.match(
        new RegExp(`^\\s*(\\d+)\\s+${escapedLabel}(?:\\s+\\([^)]*\\))?\\s*$`, "iu"),
      );
      if (summaryMatch === null) {
        continue;
      }
      if (seenStates.has(state)) {
        reasons.push(`Playwright reported more than one ${label} summary row`);
        continue;
      }
      const count = parseCount(summaryMatch[1] ?? "");
      if (count === null) {
        reasons.push(`Playwright reported an invalid ${label} count`);
        continue;
      }
      seenStates.add(state);
      rawCounts[state] = count;
      break;
    }
  }

  let declaredTotal = null;
  if (runningCounts.length === 0) {
    reasons.push(
      output.toLowerCase().includes("no tests found")
        ? "Playwright ran zero tests (No tests found)"
        : "Playwright did not emit a Running test count",
    );
  } else if (runningCounts.length > 1) {
    reasons.push("Playwright emitted more than one Running test count");
  } else {
    declaredTotal = runningCounts[0] ?? null;
  }

  if (seenStates.size === 0) {
    reasons.push("Playwright did not emit a final test summary");
  }

  const skipped = rawCounts.skipped + rawCounts.didNotRun;
  const countedTotal =
    rawCounts.passed +
    rawCounts.failed +
    skipped +
    rawCounts.flaky +
    rawCounts.timedOut +
    rawCounts.interrupted;

  if (declaredTotal !== null && countedTotal !== declaredTotal) {
    reasons.push(
      `Playwright count mismatch: Running reported ${declaredTotal}, summary reported ${countedTotal}`,
    );
  }

  if (declaredTotal !== null && resultRows !== declaredTotal) {
    reasons.push(
      `Playwright count mismatch: Running reported ${declaredTotal}, result rows reported ${resultRows}`,
    );
  }

  if (rawCounts.didNotRun > 0) {
    reasons.push(`Playwright reported ${rawCounts.didNotRun} did not run`);
  }

  const prohibitedOutcomeCount =
    rawCounts.skipped +
    rawCounts.flaky +
    rawCounts.timedOut +
    rawCounts.interrupted +
    rawCounts.failed;
  for (const [state, label] of summaryStates.slice(1, 6)) {
    const count = rawCounts[state];
    if (count > 0) {
      reasons.push(`Playwright reported ${count} ${label}`);
    }
  }

  const exitCode =
    typeof input.exitCode === "number" && Number.isSafeInteger(input.exitCode)
      ? input.exitCode
      : null;
  const signal = typeof input.signal === "string" && input.signal.length > 0 ? input.signal : null;

  if (exitCode !== 0 || signal !== null) {
    if (prohibitedOutcomeCount === 0 && runnerErrors === 0) {
      runnerErrors = 1;
    }
    reasons.push(`Playwright runner exited unsuccessfully (${signal ?? exitCode ?? "unknown"})`);
  }

  if (runnerErrors > 0) {
    reasons.push(`Playwright reported ${runnerErrors} runner error`);
  }

  if (countedTotal === 0) {
    reasons.push("Playwright reported zero tests");
  }

  const counts = {
    total: countedTotal,
    passed: rawCounts.passed,
    failed: rawCounts.failed,
    skipped,
    flaky: rawCounts.flaky,
    timedOut: rawCounts.timedOut,
    interrupted: rawCounts.interrupted,
    runnerErrors,
    failuresTotal:
      rawCounts.failed +
      skipped +
      rawCounts.flaky +
      rawCounts.timedOut +
      rawCounts.interrupted +
      runnerErrors +
      (reasons.length > 0 &&
      prohibitedOutcomeCount === 0 &&
      runnerErrors === 0 &&
      declaredTotal !== null &&
      countedTotal === declaredTotal
        ? 1
        : 0),
  };

  if (
    reasons.length === 0 &&
    (declaredTotal === null || declaredTotal === 0 || counts.passed !== declaredTotal)
  ) {
    reasons.push("Playwright suite did not contain only passing tests");
  }

  if (reasons.length > 0 && counts.failuresTotal === 0) {
    counts.failuresTotal = 1;
  }

  return {
    gatePassed: reasons.length === 0,
    counts,
    reasons,
  };
}
