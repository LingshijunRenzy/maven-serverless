CREATE TRIGGER upload_operations_gc_exhausted_audit
AFTER UPDATE OF gc_exhausted_at ON upload_operations
WHEN OLD.gc_exhausted_at IS NULL AND NEW.gc_exhausted_at IS NOT NULL
BEGIN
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
    NEW.actor_token_id,
    NEW.repository_id,
    NEW.path,
    'gc.exhausted',
    COALESCE(NEW.gc_last_error, 'UNKNOWN'),
    'gc:' || COALESCE(NEW.gc_claim_id, NEW.id) || ':exhausted',
    NEW.gc_exhausted_at
  WHERE NOT EXISTS (
    SELECT 1
    FROM audit_events
    WHERE request_id = 'gc:' || COALESCE(NEW.gc_claim_id, NEW.id) || ':exhausted'
  );
END;
