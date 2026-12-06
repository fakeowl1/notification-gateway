CREATE TABLE IF NOT EXISTS notifications (
  id UUID PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  payload_hash CHAR(64) NOT NULL,
  business_process_id UUID NOT NULL,
  payload JSONB NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'PROCESSING', 'SENT', 'PARTIAL_FAILED', 'FAILED')),
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS deliveries (
  id UUID PRIMARY KEY,
  notification_id UUID NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  channel TEXT NOT NULL CHECK (channel IN ('email', 'telegram', 'discord')),
  status TEXT NOT NULL CHECK (status IN ('QUEUED', 'SENDING', 'SENT', 'RETRYING', 'DEAD')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at TIMESTAMPTZ,
  lease_until TIMESTAMPTZ,
  last_error TEXT,
  provider_message_id TEXT,
  UNIQUE (notification_id, channel)
);

CREATE INDEX IF NOT EXISTS deliveries_notification_id_idx
  ON deliveries(notification_id);

CREATE TABLE IF NOT EXISTS delivery_dead_letters (
  id UUID PRIMARY KEY,
  notification_id UUID NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  delivery_id UUID NOT NULL UNIQUE REFERENCES deliveries(id) ON DELETE CASCADE,
  attempt_count INTEGER NOT NULL CHECK (attempt_count > 0),
  last_error TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);
