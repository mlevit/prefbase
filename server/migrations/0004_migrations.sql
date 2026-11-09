-- Migrations of stored values. Same conventions as 0001.
-- The converter of a pending revision. The version that a migration publishes keeps it, so the definition file's
-- export can write the migrate block that made the current version.
ALTER TABLE preference_version ADD COLUMN converter_json TEXT;

-- 1: the run deleted this value (the reader got the default), so an undo inserts it again. 0: the run rewrote it.
ALTER TABLE migration_undo ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1));
