export type ParsedGateCounts = {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  flaky: number;
};

export type ParsedGateReference = {
  kind: string;
  path: string;
  sha256: string;
};

export type ParsedGateResult = {
  status: "passed" | "failed";
  reasons: string[];
  counts: ParsedGateCounts;
  summary: Record<string, unknown> | null;
  references: ParsedGateReference[];
};

export function normalizeOutput(value: unknown): string;
export function extractJsonObjects(value: unknown): Array<Record<string, unknown>>;
export function parseVitestOutput(value: unknown): ParsedGateResult;
export function parseWorkersOutput(value: unknown): ParsedGateResult;
export function parseClientOutput(
  value: unknown,
  repositoryRoot: string,
): Promise<ParsedGateResult>;
export function parseRecoveryOutput(
  value: unknown,
  repositoryRoot: string,
): Promise<ParsedGateResult>;
export function parseBrowserOutput(
  value: unknown,
  repositoryRoot: string,
): Promise<ParsedGateResult>;
export function parseSecurityOutput(
  value: unknown,
  repositoryRoot: string,
): Promise<ParsedGateResult>;
export function parseBudgetOutput(value: unknown): ParsedGateResult;
export function parseLoadOutput(value: unknown, repositoryRoot: string): Promise<ParsedGateResult>;
export function evaluateParsedGate(
  kind: string,
  output: unknown,
  repositoryRoot: string,
): Promise<ParsedGateResult>;
export function isSha256(value: unknown): boolean;
