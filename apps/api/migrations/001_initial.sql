CREATE TABLE IF NOT EXISTS webhook_events (
  event_id text PRIMARY KEY,
  event_type text NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'succeeded', 'failed')),
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  budget_attempts integer NOT NULL DEFAULT 0 CHECK (budget_attempts >= 0),
  max_attempts integer NOT NULL DEFAULT 5 CHECK (max_attempts > 0),
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease_until timestamptz,
  lease_token uuid,
  current_worker_id text,
  last_error text
);

CREATE INDEX IF NOT EXISTS webhook_events_ready_idx
  ON webhook_events (available_at, received_at)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS webhook_events_expired_lease_idx
  ON webhook_events (lease_until)
  WHERE status = 'processing';

CREATE TABLE IF NOT EXISTS event_attempts (
  event_id text NOT NULL REFERENCES webhook_events(event_id) ON DELETE CASCADE,
  attempt_no integer NOT NULL CHECK (attempt_no > 0),
  budget_attempt integer NOT NULL CHECK (budget_attempt > 0),
  worker_id text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  result text NOT NULL DEFAULT 'running'
    CHECK (result IN ('running', 'succeeded', 'retrying', 'failed')),
  error text,
  PRIMARY KEY (event_id, attempt_no)
);

CREATE INDEX IF NOT EXISTS event_attempts_history_idx
  ON event_attempts (event_id, attempt_no DESC);

CREATE TABLE IF NOT EXISTS processed_orders (
  order_id text NOT NULL,
  event_id text PRIMARY KEY REFERENCES webhook_events(event_id) ON DELETE CASCADE,
  processed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
