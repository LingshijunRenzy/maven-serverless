CREATE TABLE install_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  initialized_at INTEGER NOT NULL CHECK (
    typeof(initialized_at) = 'integer' AND initialized_at >= 0
  )
) STRICT, WITHOUT ROWID;

CREATE TABLE repositories (
  id TEXT NOT NULL PRIMARY KEY CHECK (
    length(id) BETWEEN 16 AND 128 AND length(trim(id)) = length(id)
  ),
  slug TEXT NOT NULL UNIQUE CHECK (
    length(slug) BETWEEN 1 AND 63
    AND substr(slug, 1, 1) GLOB '[a-z0-9]'
    AND slug NOT GLOB '*[^a-z0-9-]*'
  ),
  display_name TEXT NOT NULL CHECK (
    length(display_name) BETWEEN 1 AND 200
  ),
  visibility TEXT NOT NULL CHECK (visibility IN ('public', 'private')),
  version_policy TEXT NOT NULL CHECK (version_policy IN ('release', 'snapshot', 'mixed')),
  allow_redeploy INTEGER NOT NULL CHECK (allow_redeploy IN (0, 1)),
  status TEXT NOT NULL CHECK (status IN ('active', 'disabled', 'archived')),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  created_at INTEGER NOT NULL CHECK (
    typeof(created_at) = 'integer' AND created_at >= 0
  ),
  updated_at INTEGER NOT NULL CHECK (
    typeof(updated_at) = 'integer' AND updated_at >= created_at
  )
) STRICT, WITHOUT ROWID;

CREATE TABLE tokens (
  id TEXT NOT NULL PRIMARY KEY CHECK (
    length(id) = 18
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

CREATE TABLE grants (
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
  FOREIGN KEY (token_id) REFERENCES tokens(id) ON DELETE RESTRICT,
  FOREIGN KEY (repository_id) REFERENCES repositories(id) ON DELETE RESTRICT
) STRICT, WITHOUT ROWID;

CREATE TABLE sessions (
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
  FOREIGN KEY (token_id) REFERENCES tokens(id) ON DELETE RESTRICT
) STRICT, WITHOUT ROWID;

CREATE TABLE upload_operations (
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
  FOREIGN KEY (actor_token_id) REFERENCES tokens(id) ON DELETE RESTRICT,
  UNIQUE (
    id, repository_id, path, object_key, stored_size,
    stored_md5, stored_sha1, stored_sha256, stored_sha512
  )
) STRICT, WITHOUT ROWID;

CREATE TABLE directories (
  repository_id TEXT NOT NULL,
  path TEXT COLLATE BINARY NOT NULL,
  parent_path TEXT COLLATE BINARY,
  name TEXT COLLATE BINARY NOT NULL,
  created_at INTEGER NOT NULL CHECK (
    typeof(created_at) = 'integer' AND created_at >= 0
  ),
  PRIMARY KEY (repository_id, path),
  UNIQUE (repository_id, parent_path, name),
  CHECK (
    (
      path = ''
      AND parent_path IS NULL
      AND name = ''
    )
    OR
    (
      typeof(path) = 'text'
      AND typeof(name) = 'text'
      AND typeof(parent_path) = 'text'
      AND length(CAST(path AS BLOB)) BETWEEN 1 AND 1024
      AND length(CAST(name AS BLOB)) BETWEEN 1 AND 255
      AND parent_path IS NOT NULL
      AND length(CAST(parent_path AS BLOB)) <= 1024
      AND name NOT IN ('.', '..')
      AND instr(name, '/') = 0
      AND path = CASE
        WHEN parent_path = '' THEN name
        ELSE parent_path || '/' || name
      END
    )
  ),
  FOREIGN KEY (repository_id) REFERENCES repositories(id) ON DELETE RESTRICT
) STRICT, WITHOUT ROWID;

CREATE TABLE files (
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
  ) REFERENCES upload_operations (
    id, repository_id, path, object_key, stored_size,
    stored_md5, stored_sha1, stored_sha256, stored_sha512
  ) ON DELETE RESTRICT
) STRICT, WITHOUT ROWID;

CREATE TABLE audit_events (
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
  FOREIGN KEY (actor_id) REFERENCES tokens(id) ON DELETE RESTRICT,
  FOREIGN KEY (repository_id) REFERENCES repositories(id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE auth_failure_buckets (
  scope TEXT NOT NULL CHECK (length(scope) BETWEEN 1 AND 64),
  bucket TEXT NOT NULL CHECK (length(bucket) BETWEEN 1 AND 128),
  count INTEGER NOT NULL CHECK (count >= 0),
  expires_at INTEGER NOT NULL CHECK (
    typeof(expires_at) = 'integer' AND expires_at >= 0
  ),
  PRIMARY KEY (scope, bucket)
) STRICT, WITHOUT ROWID;

CREATE TABLE cursor_signing_keys (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  key BLOB NOT NULL CHECK (
    typeof(key) = 'blob' AND length(key) = 32
  ),
  created_at INTEGER NOT NULL CHECK (
    typeof(created_at) = 'integer' AND created_at >= 0
  )
) STRICT, WITHOUT ROWID;

CREATE TABLE transaction_guards (
  transaction_id TEXT NOT NULL,
  name TEXT NOT NULL,
  ok INTEGER NOT NULL CHECK (ok = 1),
  PRIMARY KEY (transaction_id, name)
) STRICT, WITHOUT ROWID;

CREATE INDEX repositories_status_idx
  ON repositories (status, slug);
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
CREATE INDEX files_parent_name_idx
  ON files (repository_id, parent_path, name COLLATE BINARY);
CREATE INDEX directories_parent_name_idx
  ON directories (repository_id, parent_path, name COLLATE BINARY);
CREATE INDEX audit_events_repository_idx
  ON audit_events (repository_id, id);
CREATE INDEX audit_events_created_idx
  ON audit_events (created_at, id);
CREATE INDEX auth_failure_buckets_expiry_idx
  ON auth_failure_buckets (expires_at);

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
