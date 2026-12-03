export interface PlaywrightTestCounts {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  flaky: number;
  timedOut: number;
  interrupted: number;
  runnerErrors: number;
  failuresTotal: number;
}

export interface PlaywrightGateInput {
  stdout?: unknown;
  stderr?: unknown;
  exitCode?: unknown;
  signal?: unknown;
}

export interface PlaywrightGateResult {
  gatePassed: boolean;
  counts: PlaywrightTestCounts;
  reasons: readonly string[];
}

export function evaluatePlaywrightRun(input: PlaywrightGateInput): PlaywrightGateResult;
