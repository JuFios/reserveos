import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { join } from 'node:path';
import { Pool, PoolClient } from 'pg';
import { inTransaction, migrate } from './migrations';

@Injectable()
export class Db implements OnModuleInit, OnModuleDestroy {
  readonly pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10 });

  private readonly logger = new Logger(Db.name);

  constructor() {
    this.pool.on('error', () => this.logger.error('Idle database connection lost'));
  }

  async onModuleInit(): Promise<void> {
    const client = await this.pool.connect();
    let unlocked = false;
    try {
      await client.query("SELECT pg_advisory_lock(hashtext('reserveos.startup'))");
      await migrate(client, join(__dirname, '../migrations'));
      if (process.env.SEED_DEMO === 'true') {
        await inTransaction(client, async () => {
          const { rowCount } = await client.query('SELECT 1 FROM events LIMIT 1');
          if (!rowCount) await this.insertEvent(client, 'Summer Fest', 10, 10, 5000);
        });
      }
      const { rows } = await client.query("SELECT pg_advisory_unlock(hashtext('reserveos.startup')) AS unlocked");
      if (!rows[0].unlocked) throw new Error('Startup lock was not held');
      unlocked = true;
    } finally {
      // On failure, closing the session releases its lock without masking the startup error.
      client.release(!unlocked);
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }

  async tx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let broken = false;
    const onError = () => {
      broken = true;
      this.logger.error('Transaction connection lost');
    };
    client.on('error', onError);
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        broken = true;
      }
      throw err;
    } finally {
      client.off('error', onError);
      client.release(broken);
    }
  }

  async createEvent(name: string, rows: number, cols: number, basePriceCents: number): Promise<number> {
    return this.insertEvent(this.pool, name, rows, cols, basePriceCents);
  }

  private async insertEvent(db: Pool | PoolClient, name: string, rows: number, cols: number, basePriceCents: number): Promise<number> {
    const { rows: ev } = await db.query<{ id: number }>(
      `INSERT INTO events (name, base_price_cents) VALUES ($1, $2) RETURNING id`,
      [name, basePriceCents],
    );
    const id = ev[0].id;
    await db.query(
      `INSERT INTO seats (event_id, label)
       SELECT $1, chr(64 + r) || c FROM generate_series(1, $2::int) r, generate_series(1, $3::int) c`,
      [id, rows, cols],
    );
    await db.query(`INSERT INTO availability (event_id, available) VALUES ($1, $2)`, [id, rows * cols]);
    return id;
  }
}
