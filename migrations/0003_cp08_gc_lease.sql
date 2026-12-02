ALTER TABLE upload_operations
  ADD COLUMN gc_lease_until INTEGER CHECK (
    gc_lease_until IS NULL OR (
      typeof(gc_lease_until) = 'integer' AND gc_lease_until >= 0
    )
  );

ALTER TABLE upload_operations
  ADD COLUMN gc_quarantine_until INTEGER CHECK (
    gc_quarantine_until IS NULL OR (
      typeof(gc_quarantine_until) = 'integer' AND gc_quarantine_until >= 0
    )
  );

ALTER TABLE upload_operations
  ADD COLUMN gc_exhausted_at INTEGER CHECK (
    gc_exhausted_at IS NULL OR (
      typeof(gc_exhausted_at) = 'integer' AND gc_exhausted_at >= 0
    )
  );

ALTER TABLE upload_operations
  ADD COLUMN gc_due_at INTEGER CHECK (
    gc_due_at IS NULL OR (
      typeof(gc_due_at) = 'integer' AND gc_due_at >= 0
    )
  );

UPDATE upload_operations
SET gc_quarantine_until = gc_storage_cleaned_at
WHERE gc_storage_cleaned_at IS NOT NULL
  AND gc_quarantine_until IS NULL;

UPDATE upload_operations
SET gc_exhausted_at = COALESCE(
  gc_retry_at,
  gc_claimed_at,
  gc_collected_at,
  expires_at
)
WHERE state = 'gc_claimed'
  AND gc_storage_cleaned_at IS NULL
  AND gc_attempts >= 8
  AND gc_retry_at IS NULL
  AND gc_exhausted_at IS NULL;

INSERT INTO audit_events (
  actor_id,
  repository_id,
  path,
  action,
  outcome,
  request_id,
  created_at
)
SELECT
  actor_token_id,
  repository_id,
  path,
  'gc.exhausted',
  'LEGACY_EXHAUSTED',
  'gc-migration:' || id,
  gc_exhausted_at
FROM upload_operations
WHERE state = 'gc_claimed'
  AND gc_storage_cleaned_at IS NULL
  AND gc_attempts >= 8
  AND gc_retry_at IS NULL
  AND gc_exhausted_at IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM audit_events
    WHERE request_id = 'gc-migration:' || upload_operations.id
  );

UPDATE upload_operations
SET gc_due_at = CASE
  WHEN state = 'retired' THEN retired_at
  WHEN state = 'gc_claimed' THEN COALESCE(
    gc_quarantine_until,
    gc_retry_at,
    gc_claimed_at,
    expires_at
  )
  ELSE expires_at
END;

CREATE INDEX upload_operations_gc_due_idx
  ON upload_operations (
    gc_due_at,
    gc_lease_until,
    gc_retry_at,
    gc_exhausted_at,
    id
  );

CREATE TRIGGER upload_operations_gc_due_after_insert
AFTER INSERT ON upload_operations
BEGIN
  UPDATE upload_operations
  SET gc_due_at = CASE
    WHEN NEW.state = 'retired' THEN NEW.retired_at
    WHEN NEW.state = 'gc_claimed' THEN COALESCE(
      NEW.gc_quarantine_until,
      NEW.gc_retry_at,
      NEW.gc_claimed_at,
      NEW.expires_at
    )
    ELSE NEW.expires_at
  END
  WHERE id = NEW.id;
END;

CREATE TRIGGER upload_operations_gc_due_after_update
AFTER UPDATE OF
  state,
  expires_at,
  retired_at,
  gc_retry_at,
  gc_storage_cleaned_at,
  gc_quarantine_until,
  gc_claimed_at
ON upload_operations
BEGIN
  UPDATE upload_operations
  SET gc_due_at = CASE
    WHEN NEW.state = 'retired' THEN NEW.retired_at
    WHEN NEW.state = 'gc_claimed' THEN COALESCE(
      NEW.gc_quarantine_until,
      NEW.gc_retry_at,
      NEW.gc_claimed_at,
      NEW.expires_at
    )
    ELSE NEW.expires_at
  END
  WHERE id = NEW.id;
END;
