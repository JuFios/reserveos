import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';

const SCHEMA = `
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
`;

@Injectable()
export class Db implements OnModuleInit, OnModuleDestroy {
  readonly pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10 });

  async onModuleInit(): Promise<void> {
    await this.pool.query(SCHEMA);
    if (process.env.SEED_DEMO === 'true') await this.seed();
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }

  async tx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async createEvent(name: string, rows: number, cols: number, basePriceCents: number): Promise<number> {
    const { rows: ev } = await this.pool.query<{ id: number }>(
      `INSERT INTO events (name, base_price_cents) VALUES ($1, $2) RETURNING id`,
      [name, basePriceCents],
    );
    const id = ev[0].id;
    await this.pool.query(
      `INSERT INTO seats (event_id, label)
       SELECT $1, chr(64 + r) || c FROM generate_series(1, $2::int) r, generate_series(1, $3::int) c`,
      [id, rows, cols],
    );
    await this.pool.query(`INSERT INTO availability (event_id, available) VALUES ($1, $2)`, [id, rows * cols]);
    return id;
  }

  private async seed(): Promise<void> {
    const { rowCount } = await this.pool.query(`SELECT 1 FROM events LIMIT 1`);
    if (!rowCount) await this.createEvent('Summer Fest', 10, 10, 5000);
  }
}
