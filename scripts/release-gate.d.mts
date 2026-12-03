export type ReleaseGateKind =
  | "command"
  | "vitest"
  | "workers"
  | "clients"
  | "recovery"
  | "browser"
  | "budget"
  | "security"
  | "load";

export type ReleaseGateCounts = {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  flaky: number;
};

export type ReleaseGateReference = {
  kind: string;
  path: string;
  sha256: string;
};

export type ReleaseGateResult = {
  status: "passed" | "failed";
  reasons: string[];
  counts: ReleaseGateCounts;
  summary: Record<string, unknown> | null;
  references: ReleaseGateReference[];
};

export function evaluateGate(input: {
  kind: ReleaseGateKind;
  exitCode: number | null;
  signal: string | null;
  output: string;
  repositoryRoot: string;
}): Promise<ReleaseGateResult>;

export function redactText(value: unknown): string;
export function assertSanitizedReceipt(receipt: unknown): void;
export function writeReleaseReceipt(
  repositoryRoot: string,
  receipt: Record<string, unknown>,
): Promise<string>;
export function parseReleaseGateOutput(value: unknown): Record<string, unknown>;
export function aggregateCounts(gates: Array<{ counts: ReleaseGateCounts }>): ReleaseGateCounts;
export function parseJsonObjectOutput(value: unknown): Record<string, unknown> | null;
