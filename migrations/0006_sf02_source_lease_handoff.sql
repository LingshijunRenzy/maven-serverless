ALTER TABLE upload_operations
  ADD COLUMN source_lease_closed_at INTEGER CHECK (
    source_lease_closed_at IS NULL OR (
      typeof(source_lease_closed_at) = 'integer' AND source_lease_closed_at >= 0
    )
  );

ALTER TABLE upload_operations
  ADD COLUMN source_lease_handoff_until INTEGER CHECK (
    source_lease_handoff_until IS NULL OR (
      typeof(source_lease_handoff_until) = 'integer' AND source_lease_handoff_until >= 0
    )
  );

CREATE TRIGGER upload_operations_source_lease_handoff_valid
BEFORE UPDATE OF source_lease_closed_at, source_lease_handoff_until
ON upload_operations
WHEN NEW.source_lease_closed_at IS NOT NULL
AND (
  NEW.source_lease_handoff_until IS NULL
  OR NEW.source_lease_until <> 0
  OR NEW.source_lease_closed_at >= NEW.source_lease_handoff_until
  OR NEW.source_lease_closed_at >= NEW.expires_at
)
BEGIN
  SELECT RAISE(ABORT, 'source lease handoff occurred after expiry');
END;

CREATE TRIGGER upload_operations_source_lease_handoff_valid_insert
BEFORE INSERT ON upload_operations
WHEN NEW.source_lease_closed_at IS NOT NULL
AND (
  NEW.source_lease_handoff_until IS NULL
  OR NEW.source_lease_until <> 0
  OR NEW.source_lease_closed_at >= NEW.source_lease_handoff_until
  OR NEW.source_lease_closed_at >= NEW.expires_at
)
BEGIN
  SELECT RAISE(ABORT, 'source lease handoff occurred after expiry');
END;

CREATE TRIGGER upload_operations_source_lease_handoff_immutable
BEFORE UPDATE OF source_lease_closed_at, source_lease_handoff_until
ON upload_operations
WHEN OLD.source_lease_closed_at IS NOT NULL
AND (
  NEW.source_lease_closed_at IS NOT OLD.source_lease_closed_at
  OR NEW.source_lease_handoff_until IS NOT OLD.source_lease_handoff_until
)
BEGIN
  SELECT RAISE(ABORT, 'source lease handoff proof is immutable');
END;
