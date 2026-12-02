import { UPLOAD_SOURCE_LEASE_TTL_MS } from "../../domain/publication";
import { invalidArgument } from "./errors";

export const DEFAULT_RESERVATION_TTL_MS = 3_600_000;

export interface D1CatalogOptions {
  readonly now?: () => number;
  readonly reservationTtlMs?: number;
  readonly sourceLeaseTtlMs?: number;
}

export function readClock(now: () => number): number {
  const value = now();
  if (!Number.isSafeInteger(value) || value < 0) {
    invalidArgument();
  }
  return value;
}

export function reservationTtl(options: D1CatalogOptions): number {
  const value = options.reservationTtlMs ?? DEFAULT_RESERVATION_TTL_MS;
  if (!Number.isSafeInteger(value) || value <= 0) {
    invalidArgument();
  }
  return value;
}

export function sourceLeaseTtl(options: D1CatalogOptions): number {
  const value = options.sourceLeaseTtlMs ?? UPLOAD_SOURCE_LEASE_TTL_MS;
  if (!Number.isSafeInteger(value) || value <= 0) {
    invalidArgument();
  }
  return value;
}

export const OPERATION_COLUMNS = `
  id, repository_id, path, object_key, actor_token_id, repository_revision,
  state, multipart_id, created_at, expires_at, retired_at,
  stored_size, stored_r2_etag, stored_md5, stored_sha1, stored_sha256, stored_sha512,
  outcome, outcome_path, outcome_upload_id, outcome_object_key, outcome_size,
  outcome_md5, outcome_sha1, outcome_sha256, outcome_sha512,
  outcome_content_type, outcome_committed_at, outcome_revision
`;
