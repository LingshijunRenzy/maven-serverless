-- D1 applies migrations inside a transaction, where toggling foreign_keys is
-- ineffective. Rebuild the token-dependent tables instead, then swap the new
-- tables into place without weakening foreign-key enforcement.

CREATE TABLE tokens_next (
  id TEXT NOT NULL PRIMARY KEY CHECK (
    length(id) BETWEEN 2 AND 32
    AND substr(id, 1, 2) = 't_'
    AND id NOT GLOB '*[^A-Za-z0-9_-]*'
  ),
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 200),
  secret_hash TEXT NOT NULL UNIQUE CHECK (
    length(secret_hash) = 64
    AND secret_hash NOT GLOB '*[^0123456789abcdef]*'
  ),
  role TEXT NOT NULL CHECK (role IN ('admin', 'service')),
  expires_at INTEGER NOT NULL CHECK (
    typeof(expires_at) = 'integer' AND expires_at >= 0
  ),
  revoked_at INTEGER CHECK (
    revoked_at IS NULL OR (
      typeof(revoked_at) = 'integer' AND revoked_at >= 0
    )
  ),
  created_at INTEGER NOT NULL CHECK (
    typeof(created_at) = 'integer' AND created_at >= 0
  ),
  CHECK (revoked_at IS NULL OR revoked_at >= created_at)
) STRICT, WITHOUT ROWID;

INSERT INTO tokens_next (
  id, label, secret_hash, role, expires_at, revoked_at, created_at
)
SELECT id, label, secret_hash, role, expires_at, revoked_at, created_at
FROM tokens;

CREATE TABLE upload_operations_next (
  id TEXT NOT NULL PRIMARY KEY CHECK (
    length(id) BETWEEN 16 AND 128 AND length(trim(id)) = length(id)
  ),
  repository_id TEXT NOT NULL,
  path TEXT COLLATE BINARY NOT NULL CHECK (
    typeof(path) = 'text'
    AND length(CAST(path AS BLOB)) BETWEEN 1 AND 1024
    AND substr(path, 1, 1) <> '/'
    AND substr(path, -1, 1) <> '/'
  ),
  object_key TEXT COLLATE BINARY NOT NULL UNIQUE CHECK (
    typeof(object_key) = 'text'
    AND length(CAST(object_key AS BLOB)) BETWEEN 1 AND 1024
  ),
  actor_token_id TEXT NOT NULL,
  repository_revision INTEGER NOT NULL CHECK (repository_revision >= 1),
  state TEXT NOT NULL CHECK (
    state IN (
      'reserved', 'uploading', 'object_ready', 'failed', 'published',
      'retired', 'gc_claimed', 'collected'
    )
  ),
  multipart_id TEXT COLLATE BINARY CHECK (
    multipart_id IS NULL OR (
      typeof(multipart_id) = 'text'
      AND length(CAST(multipart_id AS BLOB)) BETWEEN 1 AND 1024
    )
  ),
  created_at INTEGER NOT NULL CHECK (
    typeof(created_at) = 'integer' AND created_at >= 0
  ),
  expires_at INTEGER NOT NULL CHECK (
    typeof(expires_at) = 'integer' AND expires_at >= created_at
  ),
  retired_at INTEGER CHECK (
    retired_at IS NULL OR (
      typeof(retired_at) = 'integer' AND retired_at >= created_at
    )
  ),
  stored_size INTEGER CHECK (
    stored_size IS NULL OR stored_size >= 0
  ),
  stored_r2_etag TEXT CHECK (
    stored_r2_etag IS NULL OR length(stored_r2_etag) BETWEEN 1 AND 512
  ),
  stored_md5 TEXT CHECK (
    stored_md5 IS NULL OR (
      length(stored_md5) = 32
      AND stored_md5 NOT GLOB '*[^0123456789abcdef]*'
    )
  ),
  stored_sha1 TEXT CHECK (
    stored_sha1 IS NULL OR (
      length(stored_sha1) = 40
      AND stored_sha1 NOT GLOB '*[^0123456789abcdef]*'
    )
  ),
  stored_sha256 TEXT CHECK (
    stored_sha256 IS NULL OR (
      length(stored_sha256) = 64
      AND stored_sha256 NOT GLOB '*[^0123456789abcdef]*'
    )
  ),
  stored_sha512 TEXT CHECK (
    stored_sha512 IS NULL OR (
      length(stored_sha512) = 128
      AND stored_sha512 NOT GLOB '*[^0123456789abcdef]*'
    )
  ),
  outcome TEXT CHECK (
    outcome IS NULL OR outcome IN ('created', 'replaced', 'identical')
  ),
  outcome_path TEXT COLLATE BINARY CHECK (
    outcome_path IS NULL OR (
      typeof(outcome_path) = 'text'
      AND length(CAST(outcome_path AS BLOB)) BETWEEN 1 AND 1024
    )
  ),
  outcome_upload_id TEXT COLLATE BINARY CHECK (
    outcome_upload_id IS NULL OR (
      typeof(outcome_upload_id) = 'text'
      AND length(CAST(outcome_upload_id AS BLOB)) BETWEEN 16 AND 128
    )
  ),
  outcome_object_key TEXT COLLATE BINARY CHECK (
    outcome_object_key IS NULL OR (
      typeof(outcome_object_key) = 'text'
      AND length(CAST(outcome_object_key AS BLOB)) BETWEEN 1 AND 1024
    )
  ),
  outcome_size INTEGER CHECK (
    outcome_size IS NULL OR outcome_size >= 0
  ),
  outcome_md5 TEXT CHECK (
    outcome_md5 IS NULL OR (
      length(outcome_md5) = 32
      AND outcome_md5 NOT GLOB '*[^0123456789abcdef]*'
    )
  ),
  outcome_sha1 TEXT CHECK (
    outcome_sha1 IS NULL OR (
      length(outcome_sha1) = 40
      AND outcome_sha1 NOT GLOB '*[^0123456789abcdef]*'
    )
  ),
  outcome_sha256 TEXT CHECK (
    outcome_sha256 IS NULL OR (
      length(outcome_sha256) = 64
      AND outcome_sha256 NOT GLOB '*[^0123456789abcdef]*'
    )
  ),
  outcome_sha512 TEXT CHECK (
    outcome_sha512 IS NULL OR (
      length(outcome_sha512) = 128
      AND outcome_sha512 NOT GLOB '*[^0123456789abcdef]*'
    )
  ),
  outcome_content_type TEXT CHECK (
    outcome_content_type IS NULL OR length(outcome_content_type) BETWEEN 1 AND 255
  ),
  outcome_committed_at INTEGER CHECK (
    outcome_committed_at IS NULL OR (
      typeof(outcome_committed_at) = 'integer' AND outcome_committed_at >= 0
    )
  ),
  outcome_revision INTEGER CHECK (
    outcome_revision IS NULL OR outcome_revision >= 1
  ),
  gc_claim_id TEXT COLLATE BINARY CHECK (
    gc_claim_id IS NULL OR (
      typeof(gc_claim_id) = 'text'
      AND length(CAST(gc_claim_id AS BLOB)) BETWEEN 16 AND 128
    )
  ),
  gc_claimed_at INTEGER CHECK (
    gc_claimed_at IS NULL OR (
      typeof(gc_claimed_at) = 'integer' AND gc_claimed_at >= 0
    )
  ),
  gc_attempts INTEGER NOT NULL DEFAULT 0 CHECK (
    typeof(gc_attempts) = 'integer' AND gc_attempts >= 0
  ),
  gc_retry_at INTEGER CHECK (
    gc_retry_at IS NULL OR (
      typeof(gc_retry_at) = 'integer' AND gc_retry_at >= 0
    )
  ),
  gc_last_error TEXT CHECK (
    gc_last_error IS NULL OR (
      typeof(gc_last_error) = 'text'
      AND length(gc_last_error) BETWEEN 1 AND 64
    )
  ),
  gc_storage_cleaned_at INTEGER CHECK (
    gc_storage_cleaned_at IS NULL OR (
      typeof(gc_storage_cleaned_at) = 'integer'
      AND gc_storage_cleaned_at >= 0
    )
  ),
  gc_collected_at INTEGER CHECK (
    gc_collected_at IS NULL OR (
      typeof(gc_collected_at) = 'integer' AND gc_collected_at >= 0
    )
  ),
  gc_lease_until INTEGER CHECK (
    gc_lease_until IS NULL OR (
      typeof(gc_lease_until) = 'integer' AND gc_lease_until >= 0
    )
  ),
  gc_quarantine_until INTEGER CHECK (
    gc_quarantine_until IS NULL OR (
      typeof(gc_quarantine_until) = 'integer' AND gc_quarantine_until >= 0
    )
  ),
  gc_exhausted_at INTEGER CHECK (
    gc_exhausted_at IS NULL OR (
      typeof(gc_exhausted_at) = 'integer' AND gc_exhausted_at >= 0
    )
  ),
  gc_due_at INTEGER CHECK (
    gc_due_at IS NULL OR (
      typeof(gc_due_at) = 'integer' AND gc_due_at >= 0
    )
  ),
  source_lease_until INTEGER NOT NULL DEFAULT 0 CHECK (
    typeof(source_lease_until) = 'integer' AND source_lease_until >= 0
  ),
  source_lease_closed_at INTEGER CHECK (
    source_lease_closed_at IS NULL OR (
      typeof(source_lease_closed_at) = 'integer' AND source_lease_closed_at >= 0
    )
  ),
  source_lease_handoff_until INTEGER CHECK (
    source_lease_handoff_until IS NULL OR (
      typeof(source_lease_handoff_until) = 'integer' AND source_lease_handoff_until >= 0
    )
  ),
  CHECK (
    (
      outcome IS NULL
      AND outcome_path IS NULL
      AND outcome_upload_id IS NULL
      AND outcome_object_key IS NULL
      AND outcome_size IS NULL
      AND outcome_md5 IS NULL
      AND outcome_sha1 IS NULL
      AND outcome_sha256 IS NULL
      AND outcome_sha512 IS NULL
      AND outcome_content_type IS NULL
      AND outcome_committed_at IS NULL
      AND outcome_revision IS NULL
    )
    OR
    (
      outcome IS NOT NULL
      AND outcome_path IS NOT NULL
      AND outcome_upload_id IS NOT NULL
      AND outcome_object_key IS NOT NULL
      AND outcome_size IS NOT NULL
      AND outcome_md5 IS NOT NULL
      AND outcome_sha1 IS NOT NULL
      AND outcome_sha256 IS NOT NULL
      AND outcome_sha512 IS NOT NULL
      AND outcome_content_type IS NOT NULL
      AND outcome_committed_at IS NOT NULL
      AND outcome_revision IS NOT NULL
    )
  ),
  CHECK (
    (
      state IN ('reserved', 'uploading')
      AND stored_size IS NULL
      AND stored_r2_etag IS NULL
      AND stored_md5 IS NULL
      AND stored_sha1 IS NULL
      AND stored_sha256 IS NULL
      AND stored_sha512 IS NULL
    )
    OR
    (
      state IN ('failed', 'gc_claimed', 'collected')
      AND (
        (
          stored_size IS NULL
          AND stored_r2_etag IS NULL
          AND stored_md5 IS NULL
          AND stored_sha1 IS NULL
          AND stored_sha256 IS NULL
          AND stored_sha512 IS NULL
        )
        OR
        (
          stored_size IS NOT NULL
          AND stored_r2_etag IS NOT NULL
          AND stored_md5 IS NOT NULL
          AND stored_sha1 IS NOT NULL
          AND stored_sha256 IS NOT NULL
          AND stored_sha512 IS NOT NULL
        )
      )
    )
    OR
    (
      state IN ('object_ready', 'published', 'retired')
      AND stored_size IS NOT NULL
      AND stored_r2_etag IS NOT NULL
      AND stored_md5 IS NOT NULL
      AND stored_sha1 IS NOT NULL
      AND stored_sha256 IS NOT NULL
      AND stored_sha512 IS NOT NULL
    )
  ),
  CHECK (
    (state = 'object_ready' AND outcome IS NULL AND retired_at IS NULL)
    OR state <> 'object_ready'
  ),
  CHECK (
    (state IN ('reserved', 'uploading', 'failed') AND outcome IS NULL)
    OR state IN ('object_ready', 'published', 'retired', 'gc_claimed', 'collected')
  ),
  CHECK (
    (state = 'published' AND outcome IS NOT NULL AND retired_at IS NULL)
    OR state <> 'published'
  ),
  CHECK (
    (state = 'retired' AND outcome IS NOT NULL AND retired_at IS NOT NULL)
    OR state <> 'retired'
  ),
  FOREIGN KEY (repository_id) REFERENCES repositories(id) ON DELETE RESTRICT,
  FOREIGN KEY (actor_token_id) REFERENCES tokens_next(id) ON DELETE RESTRICT,
  UNIQUE (
    id, repository_id, path, object_key, stored_size,
    stored_md5, stored_sha1, stored_sha256, stored_sha512
  )
) STRICT, WITHOUT ROWID;

INSERT INTO upload_operations_next (
  id, repository_id, path, object_key, actor_token_id, repository_revision,
  state, multipart_id, created_at, expires_at, retired_at, stored_size,
  stored_r2_etag, stored_md5, stored_sha1, stored_sha256, stored_sha512,
  outcome, outcome_path, outcome_upload_id, outcome_object_key, outcome_size,
  outcome_md5, outcome_sha1, outcome_sha256, outcome_sha512,
  outcome_content_type, outcome_committed_at, outcome_revision, gc_claim_id,
  gc_claimed_at, gc_attempts, gc_retry_at, gc_last_error,
  gc_storage_cleaned_at, gc_collected_at, gc_lease_until,
  gc_quarantine_until, gc_exhausted_at, gc_due_at, source_lease_until,
  source_lease_closed_at, source_lease_handoff_until
)
SELECT
  id, repository_id, path, object_key, actor_token_id, repository_revision,
  state, multipart_id, created_at, expires_at, retired_at, stored_size,
  stored_r2_etag, stored_md5, stored_sha1, stored_sha256, stored_sha512,
  outcome, outcome_path, outcome_upload_id, outcome_object_key, outcome_size,
  outcome_md5, outcome_sha1, outcome_sha256, outcome_sha512,
  outcome_content_type, outcome_committed_at, outcome_revision, gc_claim_id,
  gc_claimed_at, gc_attempts, gc_retry_at, gc_last_error,
  gc_storage_cleaned_at, gc_collected_at, gc_lease_until,
  gc_quarantine_until, gc_exhausted_at, gc_due_at, source_lease_until,
  source_lease_closed_at, source_lease_handoff_until
FROM upload_operations;

CREATE TABLE files_next (
  repository_id TEXT NOT NULL,
  path TEXT COLLATE BINARY NOT NULL,
  upload_id TEXT NOT NULL UNIQUE,
  object_key TEXT COLLATE BINARY NOT NULL UNIQUE,
  parent_path TEXT COLLATE BINARY NOT NULL,
  name TEXT COLLATE BINARY NOT NULL,
  size INTEGER NOT NULL CHECK (size >= 0),
  md5 TEXT NOT NULL CHECK (
    length(md5) = 32
    AND md5 NOT GLOB '*[^0123456789abcdef]*'
  ),
  sha1 TEXT NOT NULL CHECK (
    length(sha1) = 40
    AND sha1 NOT GLOB '*[^0123456789abcdef]*'
  ),
  sha256 TEXT NOT NULL CHECK (
    length(sha256) = 64
    AND sha256 NOT GLOB '*[^0123456789abcdef]*'
  ),
  sha512 TEXT NOT NULL CHECK (
    length(sha512) = 128
    AND sha512 NOT GLOB '*[^0123456789abcdef]*'
  ),
  content_type TEXT NOT NULL CHECK (
    length(content_type) BETWEEN 1 AND 255
  ),
  committed_at INTEGER NOT NULL CHECK (
    typeof(committed_at) = 'integer' AND committed_at >= 0
  ),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  PRIMARY KEY (repository_id, path),
  CHECK (
    typeof(path) = 'text'
    AND typeof(name) = 'text'
    AND typeof(parent_path) = 'text'
    AND length(CAST(path AS BLOB)) BETWEEN 1 AND 1024
    AND length(CAST(name AS BLOB)) BETWEEN 1 AND 255
    AND name NOT IN ('.', '..')
    AND instr(name, '/') = 0
    AND path = CASE
      WHEN parent_path = '' THEN name
      ELSE parent_path || '/' || name
    END
    AND (parent_path = '' OR length(CAST(parent_path AS BLOB)) <= 1024)
  ),
  FOREIGN KEY (repository_id) REFERENCES repositories(id) ON DELETE RESTRICT,
  FOREIGN KEY (
    upload_id, repository_id, path, object_key, size,
    md5, sha1, sha256, sha512
  ) REFERENCES upload_operations_next (
    id, repository_id, path, object_key, stored_size,
    stored_md5, stored_sha1, stored_sha256, stored_sha512
  ) ON DELETE RESTRICT
) STRICT, WITHOUT ROWID;

INSERT INTO files_next (
  repository_id, path, upload_id, object_key, parent_path, name, size,
  md5, sha1, sha256, sha512, content_type, committed_at, revision
)
SELECT
  repository_id, path, upload_id, object_key, parent_path, name, size,
  md5, sha1, sha256, sha512, content_type, committed_at, revision
FROM files;

CREATE TABLE grants_next (
  token_id TEXT NOT NULL,
  repository_id TEXT NOT NULL,
  prefix TEXT COLLATE BINARY NOT NULL CHECK (
    typeof(prefix) = 'text'
    AND length(CAST(prefix AS BLOB)) <= 1024
    AND (
      prefix = ''
      OR (
        substr(prefix, 1, 1) <> '/'
        AND substr(prefix, -1, 1) <> '/'
      )
    )
  ),
  capability TEXT NOT NULL CHECK (capability IN ('read', 'deploy', 'delete')),
  created_at INTEGER NOT NULL CHECK (
    typeof(created_at) = 'integer' AND created_at >= 0
  ),
  PRIMARY KEY (token_id, repository_id, prefix, capability),
  FOREIGN KEY (token_id) REFERENCES tokens_next(id) ON DELETE RESTRICT,
  FOREIGN KEY (repository_id) REFERENCES repositories(id) ON DELETE RESTRICT
) STRICT, WITHOUT ROWID;

INSERT INTO grants_next (token_id, repository_id, prefix, capability, created_at)
SELECT token_id, repository_id, prefix, capability, created_at
FROM grants;

CREATE TABLE sessions_next (
  session_hash TEXT NOT NULL PRIMARY KEY CHECK (
    length(session_hash) = 64
    AND session_hash NOT GLOB '*[^0123456789abcdef]*'
  ),
  token_id TEXT NOT NULL,
  csrf_hash TEXT NOT NULL CHECK (
    length(csrf_hash) = 64
    AND csrf_hash NOT GLOB '*[^0123456789abcdef]*'
  ),
  created_at INTEGER NOT NULL CHECK (
    typeof(created_at) = 'integer' AND created_at >= 0
  ),
  expires_at INTEGER NOT NULL CHECK (
    typeof(expires_at) = 'integer' AND expires_at >= created_at
  ),
  FOREIGN KEY (token_id) REFERENCES tokens_next(id) ON DELETE RESTRICT
) STRICT, WITHOUT ROWID;

INSERT INTO sessions_next (session_hash, token_id, csrf_hash, created_at, expires_at)
SELECT session_hash, token_id, csrf_hash, created_at, expires_at
FROM sessions;

CREATE TABLE audit_events_next (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id TEXT,
  repository_id TEXT,
  path TEXT COLLATE BINARY,
  action TEXT NOT NULL CHECK (length(action) BETWEEN 1 AND 100),
  outcome TEXT NOT NULL CHECK (length(outcome) BETWEEN 1 AND 100),
  request_id TEXT NOT NULL CHECK (length(request_id) BETWEEN 1 AND 200),
  created_at INTEGER NOT NULL CHECK (
    typeof(created_at) = 'integer' AND created_at >= 0
  ),
  CHECK (
    path IS NULL OR (
      typeof(path) = 'text'
      AND length(CAST(path AS BLOB)) BETWEEN 1 AND 1024
    )
  ),
  FOREIGN KEY (actor_id) REFERENCES tokens_next(id) ON DELETE RESTRICT,
  FOREIGN KEY (repository_id) REFERENCES repositories(id) ON DELETE RESTRICT
) STRICT;

INSERT INTO audit_events_next (
  id, actor_id, repository_id, path, action, outcome, request_id, created_at
)
SELECT id, actor_id, repository_id, path, action, outcome, request_id, created_at
FROM audit_events;

DROP TRIGGER directories_reject_file_ancestor_or_exact_insert;
DROP TRIGGER directories_reject_file_ancestor_or_exact_update;
DROP TABLE files;
DROP TABLE upload_operations;
DROP TABLE grants;
DROP TABLE sessions;
DROP TABLE audit_events;
DROP TABLE tokens;

ALTER TABLE tokens_next RENAME TO tokens;
ALTER TABLE upload_operations_next RENAME TO upload_operations;
ALTER TABLE files_next RENAME TO files;
ALTER TABLE grants_next RENAME TO grants;
ALTER TABLE sessions_next RENAME TO sessions;
ALTER TABLE audit_events_next RENAME TO audit_events;

CREATE INDEX tokens_expiry_idx
  ON tokens (expires_at, revoked_at);
CREATE INDEX grants_token_idx
  ON grants (token_id, repository_id, capability);
CREATE INDEX grants_repository_idx
  ON grants (repository_id, prefix, capability);
CREATE INDEX sessions_token_idx
  ON sessions (token_id, expires_at);
CREATE INDEX upload_operations_repository_path_idx
  ON upload_operations (repository_id, path, state);
CREATE INDEX upload_operations_actor_idx
  ON upload_operations (actor_token_id, created_at);
CREATE INDEX upload_operations_expiry_idx
  ON upload_operations (state, expires_at);
CREATE INDEX upload_operations_gc_retry_idx
  ON upload_operations (state, gc_retry_at, expires_at, retired_at);
CREATE INDEX upload_operations_gc_due_idx
  ON upload_operations (
    gc_due_at,
    gc_lease_until,
    gc_retry_at,
    gc_exhausted_at,
    id
  );
CREATE INDEX upload_operations_source_lease_idx
  ON upload_operations (state, source_lease_until, gc_due_at);
CREATE INDEX files_parent_name_idx
  ON files (repository_id, parent_path, name COLLATE BINARY);
CREATE INDEX audit_events_repository_idx
  ON audit_events (repository_id, id);
CREATE INDEX audit_events_created_idx
  ON audit_events (created_at, id);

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

CREATE TRIGGER files_reject_directory_or_file_kind_conflict_insert
BEFORE INSERT ON files
WHEN
  EXISTS (
    SELECT 1
    FROM directories
    WHERE repository_id = NEW.repository_id
      AND path <> ''
      AND (
        path = NEW.path
        OR substr(path, 1, length(NEW.path) + 1) = NEW.path || '/'
      )
  )
  OR EXISTS (
    SELECT 1
    FROM files
    WHERE repository_id = NEW.repository_id
      AND path <> NEW.path
      AND (
        substr(NEW.path, 1, length(path) + 1) = path || '/'
        OR substr(path, 1, length(NEW.path) + 1) = NEW.path || '/'
      )
  )
BEGIN
  SELECT RAISE(ABORT, 'file-directory kind conflict');
END;

CREATE TRIGGER files_reject_directory_or_file_kind_conflict_update
BEFORE UPDATE OF repository_id, path, parent_path, name ON files
WHEN
  EXISTS (
    SELECT 1
    FROM directories
    WHERE repository_id = NEW.repository_id
      AND path <> ''
      AND (
        path = NEW.path
        OR substr(path, 1, length(NEW.path) + 1) = NEW.path || '/'
      )
  )
  OR EXISTS (
    SELECT 1
    FROM files
    WHERE repository_id = NEW.repository_id
      AND path <> NEW.path
      AND upload_id <> NEW.upload_id
      AND (
        substr(NEW.path, 1, length(path) + 1) = path || '/'
        OR substr(path, 1, length(NEW.path) + 1) = NEW.path || '/'
      )
  )
BEGIN
  SELECT RAISE(ABORT, 'file-directory kind conflict');
END;

CREATE TRIGGER directories_reject_file_ancestor_or_exact_insert
BEFORE INSERT ON directories
WHEN NEW.path <> ''
AND EXISTS (
  SELECT 1
  FROM files
  WHERE repository_id = NEW.repository_id
    AND (
      path = NEW.path
      OR substr(NEW.path, 1, length(path) + 1) = path || '/'
    )
)
BEGIN
  SELECT RAISE(ABORT, 'file-directory kind conflict');
END;

CREATE TRIGGER directories_reject_file_ancestor_or_exact_update
BEFORE UPDATE OF repository_id, path, parent_path, name ON directories
WHEN NEW.path <> ''
AND EXISTS (
  SELECT 1
  FROM files
  WHERE repository_id = NEW.repository_id
    AND (
      path = NEW.path
      OR substr(NEW.path, 1, length(path) + 1) = path || '/'
    )
)
BEGIN
  SELECT RAISE(ABORT, 'file-directory kind conflict');
END;

CREATE TABLE upload_budget_claims_next (
  claim_id TEXT NOT NULL PRIMARY KEY CHECK (length(claim_id) BETWEEN 16 AND 128),
  operation_id TEXT CHECK (
    operation_id IS NULL OR length(operation_id) BETWEEN 16 AND 128
  ),
  repository_id TEXT NOT NULL CHECK (length(repository_id) BETWEEN 16 AND 128),
  token_id TEXT NOT NULL CHECK (
    length(token_id) BETWEEN 2 AND 32
    AND substr(token_id, 1, 2) = 't_'
    AND token_id NOT GLOB '*[^A-Za-z0-9_-]*'
  ),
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
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
  settled_at INTEGER CHECK (
    settled_at IS NULL OR (
      typeof(settled_at) = 'integer' AND settled_at >= created_at
    )
  ),
  cleanup_claim_id TEXT CHECK (
    cleanup_claim_id IS NULL OR (
      typeof(cleanup_claim_id) = 'text'
      AND length(cleanup_claim_id) BETWEEN 16 AND 128
    )
  )
) STRICT, WITHOUT ROWID;

INSERT INTO upload_budget_claims_next (
  claim_id, operation_id, repository_id, token_id, window_start, window_end,
  reserved_bytes, created_at, expires_at, settled_at, cleanup_claim_id
)
SELECT
  claim_id, operation_id, repository_id, token_id, window_start, window_end,
  reserved_bytes, created_at, expires_at, settled_at, cleanup_claim_id
FROM upload_budget_claims;

DROP TABLE upload_budget_claims;
ALTER TABLE upload_budget_claims_next RENAME TO upload_budget_claims;

CREATE UNIQUE INDEX upload_budget_claims_operation_idx
  ON upload_budget_claims (operation_id)
  WHERE operation_id IS NOT NULL;
CREATE INDEX upload_budget_claims_expiry_idx
  ON upload_budget_claims (settled_at, expires_at, claim_id);
CREATE INDEX upload_budget_claims_cleanup_idx
  ON upload_budget_claims (settled_at, expires_at, cleanup_claim_id, claim_id);
CREATE INDEX upload_budget_claims_settled_window_idx
  ON upload_budget_claims (settled_at, window_end, claim_id);
