import { describe, expect, it } from "vitest";

import { evaluatePlaywrightRun } from "../../scripts/browser-gate.mjs";

function evaluate(
  stdout: string,
  {
    exitCode = 0,
    signal = null,
  }: {
    readonly exitCode?: number | null;
    readonly signal?: string | null;
  } = {},
) {
  return evaluatePlaywrightRun({
    exitCode,
    signal,
    stderr: "",
    stdout,
  });
}

function summary(...lines: readonly string[]): string {
  return ["Running 2 tests using 1 worker", "", ...lines, ""].join("\n");
}

describe("Playwright browser receipt gate", () => {
  it("accepts a complete all-passing suite", () => {
    const passingRows = Array.from(
      { length: 17 },
      (_, index) =>
        `  ✓ ${String(index + 1).padStart(3, " ")} [chromium] › tests/browser/cp10.spec.ts:${index + 1}:1 › test ${index + 1} (10ms)`,
    );
    const result = evaluate(
      ["Running 17 tests using 1 worker", "", ...passingRows, "", "  17 passed (1.2s)", ""].join(
        "\n",
      ),
    );

    expect(result.gatePassed).toBe(true);
    expect(result.reasons).toEqual([]);
    expect(result.counts).toEqual({
      total: 17,
      passed: 17,
      failed: 0,
      skipped: 0,
      flaky: 0,
      timedOut: 0,
      interrupted: 0,
      runnerErrors: 0,
      failuresTotal: 0,
    });
  });

  it("fails closed when Playwright reports a skipped test", () => {
    const result = evaluate(
      [
        "Running 2 tests using 1 worker",
        "",
        "  ✓   1 [chromium] › tests/browser/cp10.spec.ts:1:1 › runnable (10ms)",
        "  -   2 [chromium] › tests/browser/cp10.spec.ts:2:1 › skipped",
        "",
        "  1 skipped",
        "  1 passed (1.2s)",
        "",
      ].join("\n"),
    );

    expect(result.gatePassed).toBe(false);
    expect(result.counts).toMatchObject({ total: 2, passed: 1, skipped: 1 });
    expect(result.counts.failuresTotal).toBeGreaterThan(0);
    expect(result.reasons.join(" ")).toMatch(/skipped/i);
  });

  it("fails closed when Playwright reports a flaky test even with exit code zero", () => {
    const result = evaluate(
      [
        "Running 2 tests using 1 worker",
        "",
        "  ✘   1 [chromium] › tests/browser/cp10.spec.ts:1:1 › flaky (retry #1)",
        "  ✓   2 [chromium] › tests/browser/cp10.spec.ts:1:1 › flaky (10ms)",
        "  ✓   3 [chromium] › tests/browser/cp10.spec.ts:2:1 › stable (10ms)",
        "",
        "  1 flaky",
        "  1 passed (1.2s)",
        "",
      ].join("\n"),
      { exitCode: 0 },
    );

    expect(result.gatePassed).toBe(false);
    expect(result.counts).toMatchObject({ total: 2, passed: 1, flaky: 1 });
    expect(result.reasons.join(" ")).toMatch(/flaky/i);
  });

  it("rejects an empty Playwright suite", () => {
    const result = evaluate("No tests found\n");

    expect(result.gatePassed).toBe(false);
    expect(result.counts.total).toBe(0);
    expect(result.reasons.join(" ")).toMatch(/zero|no tests/i);
  });

  it.each([
    ["failed", "1 failed", "failed"],
    ["timed out", "1 timed out", "timedOut"],
    ["interrupted", "1 interrupted", "interrupted"],
  ] as const)("rejects an explicitly %s test", (_label, summaryLine, countName) => {
    const result = evaluate(summary(summaryLine, "1 passed (1.2s)"));

    expect(result.gatePassed).toBe(false);
    expect(result.counts.total).toBe(2);
    expect(result.counts[countName]).toBe(1);
    expect(result.counts.passed).toBe(1);
  });

  it("rejects Playwright runner errors reported outside a test", () => {
    const result = evaluate(
      summary("2 passed (1.2s)", "1 error was not a part of any test, see above for details"),
    );

    expect(result.gatePassed).toBe(false);
    expect(result.counts.runnerErrors).toBe(1);
    expect(result.reasons.join(" ")).toMatch(/runner error/i);
  });

  it("rejects a nonzero runner exit even when the visible summary says all tests passed", () => {
    const result = evaluate(summary("2 passed (1.2s)"), { exitCode: 1 });

    expect(result.gatePassed).toBe(false);
    expect(result.counts.runnerErrors).toBe(1);
  });

  it("fails closed when the running count and summary count do not match", () => {
    const result = evaluate(summary("1 passed (1.2s)"));

    expect(result.gatePassed).toBe(false);
    expect(result.counts.total).toBe(1);
    expect(result.reasons.join(" ")).toMatch(/count mismatch/i);
  });

  it("fails closed when passing summaries do not match the reported result rows", () => {
    const result = evaluate(
      [
        "Running 2 tests using 1 worker",
        "  ✓   1 [chromium] › tests/browser/cp10.spec.ts:1:1 › only row (10ms)",
        "  2 passed (1.2s)",
      ].join("\n"),
    );

    expect(result.gatePassed).toBe(false);
    expect(result.counts.total).toBe(2);
    expect(result.reasons.join(" ")).toMatch(/result rows reported 1/i);
  });

  it("fails closed when duplicate summary states make the count ambiguous", () => {
    const result = evaluate(summary("1 passed (1.2s)", "1 passed (0.3s)"));

    expect(result.gatePassed).toBe(false);
    expect(result.reasons.join(" ")).toMatch(/more than one passed/i);
  });
});
