-- Admin accounts, their browser sessions, and a display prefix for tokens. Same conventions as 0001.
-- No column holds a password, a session id or a token in clear.

-- An admin who signs in with a password. The first one is made by the setup route.
CREATE TABLE admin_user (
  id            TEXT PRIMARY KEY,
  -- Lower case, so a login is case-insensitive.
  username      TEXT NOT NULL UNIQUE CHECK (username = lower(username)),
  -- scrypt, self-describing: $scrypt$ln=15,r=8,p=1$<salt>$<key> (base64url).
  password_hash TEXT NOT NULL,
  created_at    BIGINT NOT NULL,
  last_login_at BIGINT,
  disabled      INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1))
);

-- A signed-in browser. The id is the SHA-256 (hex) of the cookie value, so a copy of this table signs nobody in.
CREATE TABLE admin_session (
  id            TEXT PRIMARY KEY,
  admin_user_id TEXT NOT NULL REFERENCES admin_user (id) ON DELETE CASCADE,
  created_at    BIGINT NOT NULL,
  expires_at    BIGINT NOT NULL,
  last_seen_at  BIGINT NOT NULL
);
CREATE INDEX admin_session_user ON admin_session (admin_user_id);
CREATE INDEX admin_session_expiry ON admin_session (expires_at);

-- The kind prefix and the next 8 characters of a token, so a list can tell tokens apart. Too short to use.
ALTER TABLE token ADD COLUMN prefix TEXT;
