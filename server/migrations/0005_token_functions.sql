-- The functions scope of an admin token. Same conventions as 0001.
-- 1: the token may stage, test and publish function source. 0: it may not. Every token made before this migration
-- gets 0, so no existing token gains the scope. A project token always has 0: the server never sets it for one.
ALTER TABLE token ADD COLUMN functions INTEGER NOT NULL DEFAULT 0 CHECK (functions IN (0, 1));
