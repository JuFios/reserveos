CREATE TABLE IF NOT EXISTS events (
  id serial PRIMARY KEY,
  name text NOT NULL,
  base_price_cents integer NOT NULL
);
CREATE TABLE IF NOT EXISTS orders (
  id bigserial PRIMARY KEY,
  event_id integer NOT NULL REFERENCES events (id),
  email text NOT NULL,
  status text NOT NULL,
  total_cents integer NOT NULL,
  charge_id text,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS seats (
  id bigserial PRIMARY KEY,
  event_id integer NOT NULL REFERENCES events (id),
  label text NOT NULL,
  status text NOT NULL DEFAULT 'available',
  order_id bigint,
  UNIQUE (event_id, label)
);
CREATE TABLE IF NOT EXISTS order_items (
  order_id bigint NOT NULL REFERENCES orders (id),
  seat_id bigint NOT NULL REFERENCES seats (id),
  price_cents integer NOT NULL,
  PRIMARY KEY (order_id, seat_id)
);
CREATE TABLE IF NOT EXISTS idempotency_keys (
  key text PRIMARY KEY,
  response jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS provider_charges (
  id text PRIMARY KEY,
  reference text,
  amount_cents integer NOT NULL,
  refunded_cents integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS waitlist (
  id bigserial PRIMARY KEY,
  event_id integer NOT NULL,
  email text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS audit_log (
  id bigserial PRIMARY KEY,
  event_id integer NOT NULL,
  type text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS availability (
  event_id integer PRIMARY KEY,
  available integer NOT NULL
);
CREATE TABLE IF NOT EXISTS projector_state (
  name text PRIMARY KEY,
  last_id bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS outbox (
  id bigserial PRIMARY KEY,
  type text NOT NULL,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz
);
