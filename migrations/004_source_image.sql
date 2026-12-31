-- Up Migration
-- A ready public image is fetched by a build job too; its git_url is empty. The older version reads such a row as a build of an empty address and leaves it alone.
ALTER TABLE builds ADD COLUMN source_image text;

-- Down Migration
ALTER TABLE builds DROP COLUMN source_image;
