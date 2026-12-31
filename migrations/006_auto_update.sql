-- Up Migration
-- Automatic updates: which builds nobody asked for, how far a build is, and failures that say nothing about the commit (such a commit is tried again).
ALTER TABLE builds ADD COLUMN automatic boolean NOT NULL DEFAULT false;
ALTER TABLE builds ADD COLUMN transient boolean NOT NULL DEFAULT false;
ALTER TABLE builds ADD COLUMN step text;
CREATE TABLE update_checks (
  rental_id      uuid PRIMARY KEY,
  -- Repository and branch in short. Another source starts from the beginning.
  source         text NOT NULL,
  next_at        timestamptz NOT NULL,
  checked_at     timestamptz,
  -- The newest commit, and since when it is the newest.
  seen_commit    text,
  seen_at        timestamptz,
  errors         integer NOT NULL DEFAULT 0,
  -- Why there is no update although one may exist: for the student.
  problem        text,
  problem_commit text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

-- Down Migration
DROP TABLE update_checks;
ALTER TABLE builds DROP COLUMN step;
ALTER TABLE builds DROP COLUMN transient;
ALTER TABLE builds DROP COLUMN automatic;
