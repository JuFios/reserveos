import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { migrate } from '../src/migrations';
import { createTestDatabase } from './support/database';

const migrations = join(__dirname, '../migrations');

async function upgrade(pool: Pool, through?: number) {
  const dir = through ? await mkdtemp(join(tmpdir(), 'migration-prefix-')) : migrations;
  try {
    if (through) {
      for (const file of await readdir(migrations)) {
        if (Number(file.split('_')[0]) <= through) await copyFile(join(migrations, file), join(dir, file));
      }
    }
    const client = await pool.connect();
    try {
      await migrate(client, dir);
    } finally {
      client.release();
    }
  } finally {
    if (through) await rm(dir, { recursive: true, force: true });
  }
}

async function history(pool: Pool) {
  return (await pool.query('SELECT version FROM schema_migrations ORDER BY version')).rows.map(r => r.version);
}

async function describeSchema(pool: Pool) {
  const columns = await pool.query(`
    SELECT table_name, column_name, data_type, is_nullable, column_default
    FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name <> 'schema_migrations'
    ORDER BY table_name, ordinal_position`);
  const constraints = await pool.query(`
    SELECT conrelid::regclass::text AS relation, conname, pg_get_constraintdef(oid) AS definition
    FROM pg_constraint
    WHERE connamespace = current_schema()::regnamespace AND conrelid::regclass::text <> 'schema_migrations'
    ORDER BY relation, conname`);
  const indexes = await pool.query(`
    SELECT indexname, replace(indexdef, current_schema() || '.', '') AS definition
    FROM pg_indexes WHERE schemaname = current_schema() AND tablename <> 'schema_migrations'
    ORDER BY indexname`);
  return { columns: columns.rows, constraints: constraints.rows, indexes: indexes.rows };
}

it('records migration 1 on empty and populated databases without changing the starter schema or data', async () => {
  const starter = await createTestDatabase();
  try {
    await starter.pool.query(await readFile(join(__dirname, 'fixtures/starter.sql'), 'utf8'));
    await starter.pool.query("INSERT INTO events (name, base_price_cents) VALUES ('Original', 1200)");
    const baseline = await describeSchema(starter.pool);
    const fresh = await createTestDatabase();
    try {
      for (const db of [fresh, starter]) {
        await upgrade(db.pool, 1);
        const applied = await db.pool.query('SELECT version, checksum, applied_at FROM schema_migrations');
        const sql = await readFile(join(migrations, '001_starter.sql'));
        expect(applied.rows).toEqual([{
          version: 1, checksum: createHash('sha256').update(sql).digest('hex'), applied_at: expect.any(Date),
        }]);
        expect(await describeSchema(db.pool)).toEqual(baseline);
      }
      expect((await starter.pool.query('SELECT * FROM events')).rows)
        .toEqual([{ id: 1, name: 'Original', base_price_cents: 1200 }]);
    } finally {
      await fresh.close();
    }
  } finally {
    await starter.close();
  }
});

it('upgrades empty and populated databases to the same schema exactly once', async () => {
  const fresh = await createTestDatabase();
  try {
    const populated = await createTestDatabase();
    try {
      await upgrade(populated.pool, 1);
      await populated.pool.query("INSERT INTO events(name, base_price_cents) VALUES ('Original', 5000)");
      const versions = (await readdir(migrations)).filter(file => file.endsWith('.sql')).map(file => Number(file.split('_')[0]));
      for (const { pool } of [fresh, populated]) {
        await upgrade(pool);
        await upgrade(pool);
        expect(await history(pool)).toEqual(versions.sort((a, b) => a - b));
      }
      expect(await describeSchema(populated.pool)).toEqual(await describeSchema(fresh.pool));
      expect((await populated.pool.query('SELECT name FROM events')).rows).toEqual([{ name: 'Original' }]);
    } finally {
      await populated.close();
    }
  } finally {
    await fresh.close();
  }
});

it('stops at 001 for an invalid price and retries after correction', async () => {
  const { pool, close } = await createTestDatabase();
  try {
    await upgrade(pool, 1);
    await pool.query(`INSERT INTO events(name, base_price_cents) VALUES ('Legacy', 0);
      INSERT INTO orders(event_id, email, status, total_cents, expires_at)
      VALUES (1,'a@b.c','cancelled',123,now())`);
    await expect(upgrade(pool)).rejects.toThrow(/002_event_prices.sql.*23514 events_base_price_range/);
    expect(await history(pool)).toEqual([1]);
    expect((await pool.query('SELECT total_cents FROM orders')).rows).toEqual([{ total_cents: 123 }]);
    await pool.query('UPDATE events SET base_price_cents = 100');
    await upgrade(pool, 2);
    expect(await history(pool)).toEqual([1, 2]);
  } finally {
    await close();
  }
});

describe('migration history', () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let directory: string;
  const cleanup: (() => Promise<void>)[] = [];

  beforeEach(async () => {
    db = await createTestDatabase();
    cleanup.push(db.close);
    directory = await mkdtemp(join(tmpdir(), 'reserveos-migrations-'));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    await writeFile(join(directory, '1_first.sql'), 'CREATE TABLE first_step (id integer PRIMARY KEY)');
  });

  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map(dispose => dispose()));
  });

  async function run() {
    const client = await db.pool.connect();
    try {
      await migrate(client, directory);
    } finally {
      client.release();
    }
  }

  async function versions() {
    return (await db.pool.query('SELECT version FROM schema_migrations ORDER BY version')).rows.map(r => r.version);
  }

  it('rolls back only the failing file and retries in numeric order', async () => {
    const second = join(directory, '2_second.sql');
    await writeFile(second, `
      CREATE TABLE second_step (id integer CONSTRAINT positive_id CHECK (id > 0));
      INSERT INTO second_step VALUES (-1)`);
    await writeFile(join(directory, '10_last.sql'), 'INSERT INTO second_step VALUES (3)');
    await expect(run()).rejects.toThrow(/2_second.sql.*positive_id/);
    expect(await versions()).toEqual([1]);
    expect((await db.pool.query("SELECT to_regclass('second_step') AS relation")).rows[0].relation).toBeNull();

    await writeFile(second, 'CREATE TABLE second_step (id integer)');
    await run();
    await run();
    expect(await versions()).toEqual([1, 2, 10]);
    expect((await db.pool.query('SELECT * FROM second_step')).rows).toEqual([{ id: 3 }]);
  });

  it('rejects duplicate versions before applying any SQL', async () => {
    await writeFile(join(directory, '01_duplicate.sql'), 'SELECT 1');
    await expect(run()).rejects.toThrow(/duplicate.*1/i);
    expect((await db.pool.query("SELECT to_regclass('first_step') AS relation")).rows[0].relation).toBeNull();
  });

  it('rejects changed bytes, a missing applied file, and insertion before the last applied version', async () => {
    const last = join(directory, '3_last.sql');
    await writeFile(last, 'SELECT 3');
    await run();
    await writeFile(last, 'SELECT 3\n');
    await expect(run()).rejects.toThrow(/3_last.sql/);
    await unlink(last);
    await expect(run()).rejects.toThrow(/3/);
    await writeFile(last, 'SELECT 3');
    await writeFile(join(directory, '2_late.sql'), 'SELECT 2');
    await expect(run()).rejects.toThrow(/3/);
    expect(await versions()).toEqual([1, 3]);
  });
});
