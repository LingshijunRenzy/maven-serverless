CREATE TABLE rate_limit_buckets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL CHECK (length(scope) BETWEEN 1 AND 64),
  scope_id TEXT NOT NULL CHECK (length(scope_id) BETWEEN 1 AND 128),
  window_start INTEGER NOT NULL CHECK (
    typeof(window_start) = 'integer' AND window_start >= 0
  ),
  window_end INTEGER NOT NULL CHECK (
    typeof(window_end) = 'integer' AND window_end > window_start
  ),
  count INTEGER NOT NULL CHECK (count >= 0),
  expires_at INTEGER NOT NULL CHECK (
    typeof(expires_at) = 'integer' AND expires_at >= window_end
  ),
  UNIQUE (scope, scope_id, window_start)
) STRICT;

CREATE INDEX rate_limit_buckets_expiry_idx
  ON rate_limit_buckets (expires_at, id);

CREATE TABLE upload_budget_buckets (
  scope_type TEXT NOT NULL CHECK (scope_type IN ('repository', 'token')),
  scope_id TEXT NOT NULL CHECK (length(scope_id) BETWEEN 1 AND 128),
  window_start INTEGER NOT NULL CHECK (
    typeof(window_start) = 'integer' AND window_start >= 0
  ),
  window_end INTEGER NOT NULL CHECK (
    typeof(window_end) = 'integer' AND window_end > window_start
  ),
  bytes_used INTEGER NOT NULL DEFAULT 0 CHECK (bytes_used >= 0),
  bytes_reserved INTEGER NOT NULL DEFAULT 0 CHECK (bytes_reserved >= 0),
  writes_used INTEGER NOT NULL DEFAULT 0 CHECK (writes_used >= 0),
  PRIMARY KEY (scope_type, scope_id, window_start)
) STRICT, WITHOUT ROWID;

CREATE INDEX upload_budget_buckets_expiry_idx
  ON upload_budget_buckets (window_end, scope_type, scope_id);

CREATE TABLE upload_budget_claims (
  claim_id TEXT NOT NULL PRIMARY KEY CHECK (length(claim_id) BETWEEN 16 AND 128),
  operation_id TEXT CHECK (
    operation_id IS NULL OR length(operation_id) BETWEEN 16 AND 128
  ),
  repository_id TEXT NOT NULL CHECK (length(repository_id) BETWEEN 16 AND 128),
  token_id TEXT NOT NULL CHECK (length(token_id) BETWEEN 16 AND 128),
  window_start INTEGER NOT NULL CHECK (
    typeof(window_start) = 'integer' AND window_start >= 0
  ),
  window_end INTEGER NOT NULL CHECK (
    typeof(window_end) = 'integer' AND window_end > window_start
  ),
  reserved_bytes INTEGER NOT NULL CHECK (reserved_bytes >= 0),
  created_at INTEGER NOT NULL CHECK (
    typeof(created_at) = 'integer' AND created_at >= 0
  ),
  expires_at INTEGER NOT NULL CHECK (
    typeof(expires_at) = 'integer' AND expires_at > created_at
  ),
  settled_at INTEGER CHECK (
    settled_at IS NULL OR (
      typeof(settled_at) = 'integer' AND settled_at >= created_at
    )
  )
) STRICT, WITHOUT ROWID;

CREATE UNIQUE INDEX upload_budget_claims_operation_idx
  ON upload_budget_claims (operation_id)
  WHERE operation_id IS NOT NULL;
CREATE INDEX upload_budget_claims_expiry_idx
  ON upload_budget_claims (settled_at, expires_at, claim_id);
