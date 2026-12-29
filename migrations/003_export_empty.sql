-- Up Migration
-- An export of an app without stored data ends at once. The older version never writes this state, so going back is safe.
ALTER TABLE exports DROP CONSTRAINT exports_state_check;
ALTER TABLE exports ADD CONSTRAINT exports_state_check CHECK (state IN ('running', 'ready', 'failed', 'empty'));

-- Down Migration
DELETE FROM exports WHERE state = 'empty';
ALTER TABLE exports DROP CONSTRAINT exports_state_check;
ALTER TABLE exports ADD CONSTRAINT exports_state_check CHECK (state IN ('running', 'ready', 'failed'));
