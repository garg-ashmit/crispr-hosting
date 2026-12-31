-- Up Migration
-- A new app that is filled from the last copy of an older one: at most one per app, remembered so that a repeated request never writes over newer data.
CREATE TABLE restores (
  rental_id  uuid PRIMARY KEY,
  -- One attempt = one job.
  id         uuid NOT NULL UNIQUE,
  export_id  uuid NOT NULL,
  state      text NOT NULL CHECK (state IN ('running', 'done', 'failed')),
  message    text NOT NULL DEFAULT '',
  -- sha256 of the one-time token for the download; cleared when it is used.
  token_hash text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Down Migration
DROP TABLE restores;
