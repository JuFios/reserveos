import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { AppModule } from '../src/app.module';
import { Db } from '../src/db';
import { createTestDatabase } from './support/database';

let pool: Pool;
let closeDatabase: (() => Promise<void>) | undefined;
const apps: INestApplication[] = [];

beforeEach(async () => {
  const db = await createTestDatabase();
  pool = db.pool;
  closeDatabase = db.close;
  jest.replaceProperty(process, 'env', {
    ...process.env, DATABASE_URL: db.connectionString, SEED_DEMO: 'true', SWEEP_INTERVAL_MS: '30501',
  });
});

afterEach(async () => {
  jest.restoreAllMocks();
  try {
    await Promise.all(apps.splice(0).map(app => app.close()));
  } finally {
    const close = closeDatabase;
    closeDatabase = undefined;
    await close?.();
  }
});

async function start() {
  const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = module.createNestApplication();
  apps.push(app);
  await app.init();
}

async function expectDemo() {
  const events = await pool.query(`
    SELECT e.name, a.available, (SELECT count(*)::int FROM seats WHERE event_id = e.id) AS seats
    FROM events e LEFT JOIN availability a ON a.event_id = e.id`);
  expect(events.rows).toEqual([{ name: 'Summer Fest', seats: 100, available: 100 }]);
}

it('starts the application and seeds a single demo event in the test schema', async () => {
  await start();
  await expectDemo();
});

it('seeds just once across concurrent starts and a restart', async () => {
  await Promise.all([start(), start()]);
  await start();
  await expectDemo();
});

it('starts the sweep timer only after migration completes', async () => {
  process.env.SEED_DEMO = 'false';
  await start();
  const timer = jest.spyOn(global, 'setInterval');
  const sweeps = () => timer.mock.calls.filter(([, ms]) => ms === 30501);
  const blocker = await pool.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE schema_migrations IN ACCESS EXCLUSIVE MODE');
    const startup = start();
    try {
      // Observe a real lock wait, so a slow start cannot make the negative assertion pass.
      const deadline = Date.now() + 2500;
      while (!(await blocker.query(`
        SELECT 1 FROM pg_locks WHERE relation = 'schema_migrations'::regclass AND NOT granted
      `)).rowCount) {
        if (Date.now() > deadline) throw new Error('Migration did not wait for the lock');
        await delay(10);
      }
      expect(sweeps()).toHaveLength(0);
    } finally {
      await blocker.query('ROLLBACK');
      await startup;
    }
    expect(sweeps()).toHaveLength(1);
  } finally {
    blocker.release();
  }
});

it('rolls back all demo writes on failure and releases the startup lock', async () => {
  process.env.SEED_DEMO = 'false';
  await start();
  await pool.query('ALTER TABLE availability ADD CONSTRAINT block_demo CHECK (available = 0)');
  process.env.SEED_DEMO = 'true';
  const service = new Db();
  try {
    await expect(service.onModuleInit()).rejects.toMatchObject({ constraint: 'block_demo' });
    for (const table of ['events', 'seats', 'availability']) {
      expect((await pool.query(`SELECT * FROM ${table}`)).rows).toEqual([]);
    }
    await pool.query('ALTER TABLE availability DROP CONSTRAINT block_demo');
    await start();
    await expectDemo();
  } finally {
    await service.onModuleDestroy();
  }
});
