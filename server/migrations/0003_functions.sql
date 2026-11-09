-- Options and default functions. Same conventions as 0001.
-- 0001's function_source column is tied to the reserved type 'function' by its CHECK, so the functions of a
-- preference of any other type go in a new column: the JSON of { options?, default? }, each with its source.
ALTER TABLE preference_version ADD COLUMN functions_json TEXT;

-- The last result of each function of each published version. A read serves it and never waits for a run.
-- A failed run keeps value_json and fetched_at of the last good result and records error_code.
CREATE TABLE function_result (
  preference_id TEXT NOT NULL REFERENCES preference (id),
  version       INTEGER NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('options', 'default')),
  -- SHA-256 (hex) of the source that ran.
  source_hash   TEXT NOT NULL,
  -- The last good result as JSON. NULL until a run succeeds.
  value_json    TEXT,
  fetched_at    BIGINT,
  -- When the next run is due: the TTL after a success, the retry time after a failure.
  expires_at    BIGINT NOT NULL,
  -- The code of the last run's failure. NULL after a success. Never a value or a message.
  error_code    TEXT,
  error_at      BIGINT,
  -- Failed runs since the last success.
  error_count   INTEGER NOT NULL DEFAULT 0,
  duration_ms   INTEGER NOT NULL,
  updated_at    BIGINT NOT NULL,
  PRIMARY KEY (preference_id, version, kind)
);
