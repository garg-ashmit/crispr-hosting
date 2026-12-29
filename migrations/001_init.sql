-- Up Migration
-- Database "hosting". What runs lives in Kubernetes; this holds what must outlive a namespace.

-- Last state announced per rental, so rental.state_changed is written once per change.
CREATE TABLE rental_states (
  rental_id  uuid PRIMARY KEY,
  owner_sub  uuid NOT NULL,
  app        text NOT NULL,
  state      text NOT NULL CHECK (state IN ('pending', 'running', 'suspended', 'failed', 'deleted')),
  reason     text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE tombstones (
  rental_id         uuid PRIMARY KEY,
  owner_sub         uuid NOT NULL,
  app               text NOT NULL,
  rental_created_at timestamptz NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE outbox (
  n          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id         uuid NOT NULL UNIQUE,
  type       text NOT NULL,
  payload    jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at    timestamptz
);
CREATE INDEX outbox_pending_idx ON outbox (n) WHERE sent_at IS NULL;

CREATE TABLE builds (
  id          uuid PRIMARY KEY,
  rental_id   uuid NOT NULL,
  git_url     text NOT NULL,
  git_ref     text,
  state       text NOT NULL CHECK (state IN ('queued', 'running', 'succeeded', 'failed')),
  message     text NOT NULL DEFAULT '',
  commit_sha  text,
  image       text,
  log         text,
  started_at  timestamptz,
  finished_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX builds_rental_idx ON builds (rental_id, created_at DESC);
CREATE INDEX builds_open_idx ON builds (created_at) WHERE state IN ('queued', 'running');

CREATE TABLE exports (
  id          uuid PRIMARY KEY,
  rental_id   uuid NOT NULL,
  owner_sub   uuid NOT NULL,
  state       text NOT NULL CHECK (state IN ('running', 'ready', 'failed')),
  message     text NOT NULL DEFAULT '',
  object_key  text NOT NULL,
  bytes       bigint,
  -- sha256 of the one-time upload token; cleared when it is used.
  token_hash  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX exports_one_running_idx ON exports (rental_id) WHERE state = 'running';

-- Last cumulative kubelet counters per pod; samples store the difference.
CREATE TABLE usage_counters (
  pod_uid    text PRIMARY KEY,
  rental_id  uuid NOT NULL,
  cpu_ns     numeric NOT NULL,
  tx_bytes   numeric NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE usage_samples (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rental_id           uuid NOT NULL,
  owner_sub           uuid NOT NULL,
  period_end          timestamptz NOT NULL,
  seconds_running     double precision NOT NULL,
  cpu_seconds         double precision NOT NULL,
  memory_byte_seconds double precision NOT NULL,
  storage_bytes       bigint NOT NULL,
  egress_bytes        bigint NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX usage_samples_period_idx ON usage_samples (period_end);
CREATE INDEX usage_samples_rental_idx ON usage_samples (rental_id, period_end DESC);

-- Down Migration
DROP TABLE usage_samples, usage_counters, exports, builds, outbox, tombstones, rental_states;
