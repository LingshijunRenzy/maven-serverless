ALTER TABLE upload_operations
  ADD COLUMN gc_claim_id TEXT COLLATE BINARY CHECK (
    gc_claim_id IS NULL OR (
      typeof(gc_claim_id) = 'text'
      AND length(CAST(gc_claim_id AS BLOB)) BETWEEN 16 AND 128
    )
  );

ALTER TABLE upload_operations
  ADD COLUMN gc_claimed_at INTEGER CHECK (
    gc_claimed_at IS NULL OR (
      typeof(gc_claimed_at) = 'integer' AND gc_claimed_at >= 0
    )
  );

ALTER TABLE upload_operations
  ADD COLUMN gc_attempts INTEGER NOT NULL DEFAULT 0 CHECK (
    typeof(gc_attempts) = 'integer' AND gc_attempts >= 0
  );

ALTER TABLE upload_operations
  ADD COLUMN gc_retry_at INTEGER CHECK (
    gc_retry_at IS NULL OR (
      typeof(gc_retry_at) = 'integer' AND gc_retry_at >= 0
    )
  );

ALTER TABLE upload_operations
  ADD COLUMN gc_last_error TEXT CHECK (
    gc_last_error IS NULL OR (
      typeof(gc_last_error) = 'text'
      AND length(gc_last_error) BETWEEN 1 AND 64
    )
  );

ALTER TABLE upload_operations
  ADD COLUMN gc_storage_cleaned_at INTEGER CHECK (
    gc_storage_cleaned_at IS NULL OR (
      typeof(gc_storage_cleaned_at) = 'integer'
      AND gc_storage_cleaned_at >= 0
    )
  );

ALTER TABLE upload_operations
  ADD COLUMN gc_collected_at INTEGER CHECK (
    gc_collected_at IS NULL OR (
      typeof(gc_collected_at) = 'integer' AND gc_collected_at >= 0
    )
  );

CREATE INDEX upload_operations_gc_retry_idx
  ON upload_operations (state, gc_retry_at, expires_at, retired_at);
