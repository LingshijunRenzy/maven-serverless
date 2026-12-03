import {
  type ApplicationDiagnosticEvent,
  emitApplicationDiagnostic,
} from "../../application/diagnostics";
import type { CanonicalPath } from "../../domain/types";

export type ApiFailureDiagnosticEvent = Extract<
  ApplicationDiagnosticEvent,
  | "authentication.storage.failure"
  | "http.configuration.failure"
  | "http.unknown.failure"
  | "resource_budget.rejection"
>;

export interface ApiDiagnosticContext {
  readonly repositoryId?: string | null;
  readonly repositorySlug?: string | null;
  readonly canonicalPath?: CanonicalPath | null;
}

export function emitApiFailureDiagnostic(
  event: ApiFailureDiagnosticEvent,
  errorCode: string,
  requestId: string,
  context: ApiDiagnosticContext = {},
): void {
  emitApplicationDiagnostic({
    event,
    errorCode,
    requestId,
    repositoryId: context.repositoryId ?? null,
    repositorySlug: context.repositorySlug ?? null,
    canonicalPath: context.canonicalPath ?? null,
    operationId: null,
  });
}
