-- Directory snapshots use a monotonic revision so recursive deletion can require
-- a deterministic If-Match precondition without scanning every descendant file.
ALTER TABLE directories
  ADD COLUMN revision INTEGER NOT NULL DEFAULT 1 CHECK (
    typeof(revision) = 'integer' AND revision >= 1
  );
