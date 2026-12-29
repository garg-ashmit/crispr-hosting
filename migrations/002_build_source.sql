-- Up Migration
-- Folder of the app inside its repository, and what the build recognised (static, nodejs, dockerfile ...).
ALTER TABLE builds ADD COLUMN root_dir text;
ALTER TABLE builds ADD COLUMN stack text;

-- Down Migration
ALTER TABLE builds DROP COLUMN stack;
ALTER TABLE builds DROP COLUMN root_dir;
