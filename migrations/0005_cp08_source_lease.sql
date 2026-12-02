ALTER TABLE upload_operations
  ADD COLUMN source_lease_until INTEGER NOT NULL DEFAULT 0 CHECK (
    typeof(source_lease_until) = 'integer' AND source_lease_until >= 0
  );

CREATE INDEX upload_operations_source_lease_idx
  ON upload_operations (state, source_lease_until, gc_due_at);
