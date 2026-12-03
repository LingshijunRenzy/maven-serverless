export const APPLICATION_DIAGNOSTIC_EVENTS = [
  "maven.published_object.missing",
  "maven.published_object.inconsistent",
  "maven.storage.failure",
  "maven.unknown.failure",
  "authentication.storage.failure",
  "delete.storage.failure",
  "http.unknown.failure",
  "http.configuration.failure",
  "resource_budget.rejection",
  "gc.backlog",
  "gc.scheduled.failure",
] as const;

export type ApplicationDiagnosticEvent = (typeof APPLICATION_DIAGNOSTIC_EVENTS)[number];

export interface ApplicationDiagnosticInput {
  readonly event: ApplicationDiagnosticEvent;
  readonly errorCode: string;
  readonly requestId: string;
  readonly repositoryId?: string | null;
  readonly repositorySlug?: string | null;
  readonly canonicalPath?: string | null;
  readonly operationId?: string | null;
  readonly backlogDue?: number | null;
  readonly backlogLimit?: number | null;
}

export interface ApplicationDiagnostic {
  readonly type: "application.diagnostic";
  readonly event: ApplicationDiagnosticEvent;
  readonly level: "error";
  readonly errorCode: string;
  readonly requestId: string;
  readonly repositoryId: string | null;
  readonly repositorySlug: string | null;
  readonly canonicalPath: string | null;
  readonly operationId: string | null;
  readonly backlogDue?: number;
  readonly backlogLimit?: number;
}

export type ApplicationDiagnosticWriter = (line: string) => void;

const SAFE_ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/u;
const SAFE_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const MAX_PATH_LENGTH = 1_024;

function safeErrorCode(value: string, fallback: string): string {
  return SAFE_ERROR_CODE.test(value) ? value : fallback;
}

function safeIdentifier(value: string | null | undefined): string | null {
  return value !== null && value !== undefined && SAFE_IDENTIFIER.test(value) ? value : null;
}

function safePath(value: string | null | undefined): string | null {
  if (value === null || value === undefined || value.length > MAX_PATH_LENGTH) {
    return null;
  }
  for (const character of value) {
    const code = character.codePointAt(0);
    if (code !== undefined && (code <= 31 || code === 127)) {
      return null;
    }
  }
  return value;
}

export function emitApplicationDiagnostic(
  input: ApplicationDiagnosticInput,
  writer: ApplicationDiagnosticWriter = (line) => console.error(line),
): void {
  const backlogDue = input.backlogDue;
  const backlogLimit = input.backlogLimit;
  const diagnostic: ApplicationDiagnostic = {
    type: "application.diagnostic",
    event: input.event,
    level: "error",
    errorCode: safeErrorCode(input.errorCode, "UNKNOWN_ERROR"),
    requestId: safeIdentifier(input.requestId) ?? "unknown",
    repositoryId: safeIdentifier(input.repositoryId),
    repositorySlug: safeIdentifier(input.repositorySlug),
    canonicalPath: safePath(input.canonicalPath),
    operationId: safeIdentifier(input.operationId),
    ...(typeof backlogDue === "number" && Number.isSafeInteger(backlogDue) && backlogDue >= 0
      ? { backlogDue }
      : {}),
    ...(typeof backlogLimit === "number" && Number.isSafeInteger(backlogLimit) && backlogLimit >= 0
      ? { backlogLimit }
      : {}),
  };
  try {
    writer(JSON.stringify(diagnostic));
  } catch {
    // Diagnostics must never change the application response or scheduled outcome.
  }
}
