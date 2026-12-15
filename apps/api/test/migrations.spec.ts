import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { migrate } from '../src/migrations';
import { hold, pay, startReservations } from './support/reservations';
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

async function legacyDatabase() {
  const db = await createTestDatabase();
  try {
    await upgrade(db.pool, 2);
    await db.pool.query(`
      INSERT INTO events(name, base_price_cents) VALUES ('First', 5000), ('Other', 5000);
      INSERT INTO seats(event_id, label) SELECT 1, 'A' || i FROM generate_series(1,12) i;
      INSERT INTO seats(event_id, label) VALUES (2,'B1');
      UPDATE seats SET status='held', order_id=999 WHERE id=12`);
    return db;
  } catch (error) {
    await db.close();
    throw error;
  }
}

async function legacyOrder(pool: Pool, email: string, seats: number[], total = 5175, status = 'held') {
  const { rows: [order] } = await pool.query(`
    INSERT INTO orders(event_id, email, status, total_cents, expires_at)
    VALUES (1,$1,$2,$3,now() + interval '1 hour') RETURNING id`, [email, status, total]);
  await pool.query(`INSERT INTO order_items SELECT $1, unnest($2::bigint[]), 5000`, [order.id, seats]);
  return order.id;
}

async function snapshot(pool: Pool) {
  const schema = await describeSchema(pool);
  const data = [];
  for (const table of ['schema_migrations', 'orders', 'order_items', 'seats']) {
    data.push((await pool.query(`SELECT * FROM ${table} ORDER BY 1,2`)).rows);
  }
  return { schema, data };
}

async function expectRollback(pool: Pool, version: number, diagnostic: string) {
  const before = await snapshot(pool);
  await expect(upgrade(pool, version)).rejects.toMatchObject({
    message: `Migration ${version === 3 ? '003_active_seats' : '004_customer_slots'}.sql failed (${diagnostic})`,
  });
  expect(await history(pool)).toEqual(version === 3 ? [1, 2] : [1, 2, 3]);
  expect(await snapshot(pool)).toEqual(before);
}

it.each([
  ['empty hold', '23514 orders_held_quote_complete', 'DELETE FROM order_items',
    'INSERT INTO order_items VALUES (1,1,5000),(1,2,5000)'],
  ['missing item', '23514 orders_held_quote_complete', 'DELETE FROM order_items WHERE seat_id=2',
    'INSERT INTO order_items VALUES (1,2,5000)'],
  ['zero price', '23514 orders_held_quote_complete', 'UPDATE order_items SET price_cents=0 WHERE seat_id=1',
    'UPDATE order_items SET price_cents=5000'],
  ['wrong event', '23503 order_items_seat_event_fk', 'UPDATE order_items SET seat_id=13 WHERE seat_id=1',
    'UPDATE order_items SET seat_id=1 WHERE seat_id=13'],
  ['oversale', '23505 order_items_active_seat', "UPDATE orders SET status='paid' WHERE id=2",
    "UPDATE orders SET status='cancelled' WHERE id=2"],
])('refuses 003 for %s and retries after repair', async (_, diagnostic, damage, repair) => {
  const { pool, close } = await legacyDatabase();
  try {
    await legacyOrder(pool, ' A@X.io ', [1, 2], 10350);
    await legacyOrder(pool, 'b@x.io', [1], 5201, 'cancelled');
    await pool.query(damage);
    await expectRollback(pool, 3, diagnostic);
    await pool.query(repair);
    await upgrade(pool, 3);
    await upgrade(pool, 3);
    expect(await history(pool)).toEqual([1, 2, 3]);
  } finally {
    await close();
  }
});

it('canonicalizes valid historical addresses and rejects invalid or noncanonical writes', async () => {
  const cases: [string, string | null][] = JSON.parse(await readFile(
    join(__dirname, '../../../packages/reserve-core/test/fixtures/email-cases.json'), 'utf8',
  ));
  const { pool, close } = await legacyDatabase();
  try {
    for (const [input, canonical] of cases) {
      if (canonical) await legacyOrder(pool, input, [], 0, 'cancelled');
    }
    const id = await legacyOrder(pool, 'valid@example.com', [1]);
    for (const [input, canonical] of cases) {
      if (canonical) continue;
      await pool.query('UPDATE orders SET email=$1 WHERE id=$2', [input, id]);
      await expectRollback(pool, 3, '23514 orders_email_canonical');
    }
    await pool.query("UPDATE orders SET email='valid@example.com' WHERE id=$1", [id]);
    await upgrade(pool, 3);
    const saved = await pool.query("SELECT email FROM orders WHERE status='cancelled' ORDER BY id");
    expect(saved.rows.map(r => r.email)).toEqual(cases.map(c => c[1]).filter(Boolean));
    for (const [input, canonical] of cases) {
      if (input === canonical) continue;
      await expect(pool.query('UPDATE orders SET email=$1 WHERE id=$2', [input, id]))
        .rejects.toMatchObject({ code: '23514', constraint: 'orders_email_canonical' });
    }
  } finally {
    await close();
  }
}, 15000);

it('repairs stale maps from active items and preserves historical amounts and inactive rows', async () => {
  const { pool, close } = await legacyDatabase();
  try {
    await legacyOrder(pool, 'paid@example.com', [1], 5201, 'paid');
    await legacyOrder(pool, 'expired@example.com', [2], 5175, 'expired');
    await legacyOrder(pool, 'a@example.com', [3], 5175, 'paying');
    await legacyOrder(pool, 'b@example.com', [4], 5175, 'payment_pending');
    await pool.query("UPDATE seats SET status='held', order_id=2 WHERE id=2");
    await upgrade(pool, 3);
    const items = await pool.query(`
      SELECT s.status, s.order_id, i.active, i.price_cents, o.total_cents FROM order_items i
      JOIN orders o ON o.id=i.order_id JOIN seats s ON s.id=i.seat_id ORDER BY s.id`);
    expect(items.rows).toEqual([
      { status: 'sold', order_id: '1', active: true, price_cents: 5000, total_cents: 5201 },
      { status: 'available', order_id: null, active: false, price_cents: 5000, total_cents: 5175 },
      { status: 'held', order_id: '3', active: true, price_cents: 5000, total_cents: 5175 },
      { status: 'held', order_id: '4', active: true, price_cents: 5000, total_cents: 5175 },
    ]);
  } finally {
    await close();
  }
});

it('charges a complete pre-upgrade hold at its stored total after demand changes', async () => {
  const db = await legacyDatabase();
  const id = await legacyOrder(db.pool, 'a@x.io', [1, 2], 10350);
  const f = await startReservations(Promise.resolve(db));
  try {
    await hold(f, { eventId: 1, seatIds: ['3'] }, 'b@x.io');
    expect((await pay(f, Number(id))).status).toBe(201);
    expect((await f.pool.query('SELECT amount_cents FROM provider_charges')).rows).toEqual([{ amount_cents: 10350 }]);
  } finally {
    await f.close();
  }
});

it.each([
  ['\t A@X.io\t', 'a@x.io'],
  ['\u0406\u0420\u0410@x.io', '\u0456\u0440\u0430@x.io'],
])('shares the limit across an upgrade for address case %#', async (raw, canonical) => {
  const db = await legacyDatabase();
  await legacyOrder(db.pool, raw, [8, 6, 7, 5, 4, 3, 2, 1], 41400);
  const f = await startReservations(Promise.resolve(db));
  try {
    const before = await snapshot(f.pool);
    const res = await f.post('/events/1/holds', { email: canonical, seatIds: ['9'] });
    expect(res.status).toBe(409);
    expect(await snapshot(f.pool)).toEqual(before);
    const items = await f.pool.query('SELECT email, customer_slot FROM order_items WHERE active ORDER BY seat_id');
    expect(items.rows).toEqual(Array.from({ length: 8 }, (_, i) => ({ email: canonical, customer_slot: i + 1 })));
  } finally {
    await f.close();
  }
});

it('rejects a ninth active slot at 004 and preserves unlimited past orders', async () => {
  const { pool, close } = await legacyDatabase();
  try {
    await legacyOrder(pool, '\t A@X.io\t', [1, 2, 3, 4, 5, 6, 7, 8], 41400);
    await legacyOrder(pool, 'a@x.io', [9]);
    for (let i = 0; i < 10; i++) await legacyOrder(pool, 'a@x.io', [10], 5175, 'cancelled');
    await upgrade(pool, 3);
    await expectRollback(pool, 4, '23514 order_items_slot_range');
    await pool.query("UPDATE orders SET email='b@x.io' WHERE id=2");
    await upgrade(pool, 4);
    await upgrade(pool, 4);
    expect(await history(pool)).toEqual([1, 2, 3, 4]);
    const slots = await pool.query('SELECT customer_slot FROM order_items ORDER BY order_id,seat_id');
    expect(slots.rows.map(r => r.customer_slot)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, ...Array(11).fill(1)]);
  } finally {
    await close();
  }
});
