-- The Prefbase data model, version 1. The same SQL runs on SQLite and on Postgres.
-- Conventions: text ids (UUIDv7), JSON stored as TEXT, times as BIGINT milliseconds since the epoch,
-- flags as INTEGER 0 or 1. A nullable owner (a project-scope value has no user) gets two partial unique
-- indexes, because a plain UNIQUE treats every NULL as distinct.
-- Definitions (project, segment, preference, preference_version, alias) are retired, never deleted, so their
-- foreign keys do not cascade. Rows that only describe a user, a token or a migration run cascade with it.

CREATE TABLE project (
  id                 TEXT PRIMARY KEY,
  key                TEXT NOT NULL UNIQUE,
  name               TEXT NOT NULL,
  description        TEXT,
  state              TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'retired')),
  -- Goes up by one on each published definition change.
  definition_version INTEGER NOT NULL DEFAULT 0,
  created_at         BIGINT NOT NULL,
  updated_at         BIGINT NOT NULL,
  retired_at         BIGINT
);

CREATE TABLE segment (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES project (id),
  key         TEXT NOT NULL,
  -- 'user': each user has their own values. 'project': one set of values for the whole project.
  scope       TEXT NOT NULL CHECK (scope IN ('user', 'project')),
  position    INTEGER NOT NULL DEFAULT 0,
  state       TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'retired')),
  description TEXT,
  created_at  BIGINT NOT NULL,
  updated_at  BIGINT NOT NULL,
  retired_at  BIGINT,
  UNIQUE (project_id, key)
);

CREATE TABLE preference (
  id              TEXT PRIMARY KEY,
  segment_id      TEXT NOT NULL REFERENCES segment (id),
  key             TEXT NOT NULL,
  state           TEXT NOT NULL DEFAULT 'draft' CHECK (state IN ('draft', 'public', 'deprecated', 'retired')),
  -- The published version in force. NULL until the first publish. No foreign key: preference_version refers here.
  current_version INTEGER,
  replaced_by     TEXT REFERENCES preference (id),
  deprecated_at   BIGINT,
  sunset_at       BIGINT,
  retired_at      BIGINT,
  last_read_at    BIGINT,
  created_at      BIGINT NOT NULL,
  updated_at      BIGINT NOT NULL,
  UNIQUE (segment_id, key)
);

-- The whole definition of one version. A pending revision has no published_at.
CREATE TABLE preference_version (
  preference_id    TEXT NOT NULL REFERENCES preference (id),
  version          INTEGER NOT NULL CHECK (version >= 1),
  type             TEXT NOT NULL CHECK (type IN ('int', 'double', 'string', 'bool', 'list', 'map', 'function')),
  -- list and map: the element descriptor (a scalar type, or an object with named scalar fields).
  element_json     TEXT,
  nullable         INTEGER NOT NULL DEFAULT 0 CHECK (nullable IN (0, 1)),
  -- The default as JSON. For a function, the literal fallback.
  default_json     TEXT,
  -- enum, min, max, pattern, maxLength, maxItems.
  constraints_json TEXT,
  description      TEXT,
  function_source  TEXT CHECK (function_source IS NULL OR type = 'function'),
  note             TEXT,
  created_by       TEXT NOT NULL,
  created_at       BIGINT NOT NULL,
  published_by     TEXT,
  published_at     BIGINT,
  PRIMARY KEY (preference_id, version)
);

-- An old key that still resolves after a rename, until ends_at. preference_id NULL: the segment itself was renamed.
CREATE TABLE alias (
  id            TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL REFERENCES project (id),
  segment_id    TEXT NOT NULL REFERENCES segment (id),
  preference_id TEXT REFERENCES preference (id),
  old_key       TEXT NOT NULL,
  created_at    BIGINT NOT NULL,
  ends_at       BIGINT
);
CREATE UNIQUE INDEX alias_preference_key ON alias (segment_id, old_key) WHERE preference_id IS NOT NULL;
CREATE UNIQUE INDEX alias_segment_key ON alias (project_id, old_key) WHERE preference_id IS NULL;
CREATE INDEX alias_preference ON alias (preference_id);

-- A user of a project, made by the first read through a project token.
CREATE TABLE app_user (
  id            TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL REFERENCES project (id),
  -- The id the calling app sends.
  user_id       TEXT NOT NULL,
  first_seen_at BIGINT NOT NULL,
  -- Written at most once a minute.
  last_seen_at  BIGINT NOT NULL,
  UNIQUE (project_id, user_id)
);

-- Overrides only: a value a user (or, for a project-scope segment, an admin) changed. Defaults resolve on read.
CREATE TABLE value (
  id              TEXT PRIMARY KEY,
  preference_id   TEXT NOT NULL REFERENCES preference (id),
  -- NULL for a project-scope segment.
  app_user_id     TEXT REFERENCES app_user (id) ON DELETE CASCADE,
  value_json      TEXT NOT NULL,
  -- The preference version this value was checked against.
  checked_version INTEGER NOT NULL,
  updated_at      BIGINT NOT NULL
);
CREATE UNIQUE INDEX value_user_key ON value (app_user_id, preference_id) WHERE app_user_id IS NOT NULL;
CREATE UNIQUE INDEX value_project_key ON value (preference_id) WHERE app_user_id IS NULL;
CREATE INDEX value_preference ON value (preference_id);

-- The revision that If-Match compares. Each write to a segment's values bumps it in the same transaction.
CREATE TABLE segment_revision (
  id          TEXT PRIMARY KEY,
  segment_id  TEXT NOT NULL REFERENCES segment (id),
  -- NULL for a project-scope segment.
  app_user_id TEXT REFERENCES app_user (id) ON DELETE CASCADE,
  revision    BIGINT NOT NULL DEFAULT 0,
  updated_at  BIGINT NOT NULL
);
CREATE UNIQUE INDEX segment_revision_user_key ON segment_revision (app_user_id, segment_id) WHERE app_user_id IS NOT NULL;
CREATE UNIQUE INDEX segment_revision_project_key ON segment_revision (segment_id) WHERE app_user_id IS NULL;

-- A project token ('rw' or 'ro') for /api/v1, or an admin token for the CLI. Only the hash is stored.
CREATE TABLE token (
  id           TEXT PRIMARY KEY,
  project_id   TEXT REFERENCES project (id),
  kind         TEXT NOT NULL CHECK (kind IN ('project', 'admin')),
  scope        TEXT NOT NULL CHECK (scope IN ('rw', 'ro')),
  name         TEXT NOT NULL,
  -- SHA-256 of the token, in hex.
  hash         TEXT NOT NULL UNIQUE,
  created_by   TEXT NOT NULL,
  created_at   BIGINT NOT NULL,
  last_used_at BIGINT,
  revoked_at   BIGINT,
  CHECK ((kind = 'project' AND project_id IS NOT NULL) OR (kind = 'admin' AND project_id IS NULL))
);
CREATE INDEX token_project ON token (project_id);

-- Who changed what. The id is a UUIDv7, so ids sort by time.
CREATE TABLE audit (
  id          TEXT PRIMARY KEY,
  project_id  TEXT REFERENCES project (id),
  actor       TEXT NOT NULL,
  action      TEXT NOT NULL,
  target_kind TEXT,
  target_id   TEXT,
  before_json TEXT,
  after_json  TEXT,
  created_at  BIGINT NOT NULL
);
CREATE INDEX audit_project_time ON audit (project_id, created_at);

-- A change to stored values: an in-place type change or a replace.
CREATE TABLE migration_run (
  id                   TEXT PRIMARY KEY,
  preference_id        TEXT NOT NULL REFERENCES preference (id),
  -- replace only: the preference that takes over.
  target_preference_id TEXT REFERENCES preference (id),
  kind                 TEXT NOT NULL CHECK (kind IN ('in_place', 'replace')),
  from_version         INTEGER NOT NULL,
  to_version           INTEGER NOT NULL,
  converter_json       TEXT NOT NULL,
  -- The hash the dry run printed. The real run must present it.
  plan_hash            TEXT NOT NULL,
  state                TEXT NOT NULL CHECK (state IN ('running', 'done', 'failed', 'undone')),
  converted_count      INTEGER NOT NULL DEFAULT 0,
  defaulted_count      INTEGER NOT NULL DEFAULT 0,
  dropped_count        INTEGER NOT NULL DEFAULT 0,
  failed_count         INTEGER NOT NULL DEFAULT 0,
  started_by           TEXT NOT NULL,
  started_at           BIGINT NOT NULL,
  finished_at          BIGINT,
  undone_at            BIGINT
);
CREATE INDEX migration_run_preference ON migration_run (preference_id);
-- At most one running migration per preference: the run's lock.
CREATE UNIQUE INDEX migration_run_one_running ON migration_run (preference_id) WHERE state = 'running';

-- The values a migration run replaced, kept until expires_at (30 days) so the run can be undone.
CREATE TABLE migration_undo (
  id               TEXT PRIMARY KEY,
  migration_run_id TEXT NOT NULL REFERENCES migration_run (id) ON DELETE CASCADE,
  preference_id    TEXT NOT NULL REFERENCES preference (id),
  -- NULL for a project-scope value.
  app_user_id      TEXT REFERENCES app_user (id) ON DELETE CASCADE,
  old_value_json   TEXT NOT NULL,
  old_version      INTEGER NOT NULL,
  expires_at       BIGINT NOT NULL
);
CREATE INDEX migration_undo_run ON migration_undo (migration_run_id);
CREATE INDEX migration_undo_expiry ON migration_undo (expires_at);

-- Which token read which preference, and when. Written at most once an hour per pair.
CREATE TABLE preference_read (
  preference_id TEXT NOT NULL REFERENCES preference (id) ON DELETE CASCADE,
  token_id      TEXT NOT NULL REFERENCES token (id) ON DELETE CASCADE,
  last_read_at  BIGINT NOT NULL,
  PRIMARY KEY (preference_id, token_id)
);
CREATE INDEX preference_read_token ON preference_read (token_id);
