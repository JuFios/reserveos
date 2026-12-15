import { Logger } from '@nestjs/common';
import { Db } from '../src/db';
import { startReservations } from './support/reservations';

it('keeps the original failure and discards a client whose rollback fails', async () => {
  const db = new Db();
  const client = {
    on: jest.fn(), off: jest.fn(), release: jest.fn(),
    query: jest.fn(async (sql: string) => {
      if (sql === 'ROLLBACK') throw new Error('connection lost');
    }),
  };
  jest.spyOn(db.pool, 'connect').mockImplementation((async () => client) as never);
  const original = new Error('original');
  try {
    await expect(db.tx(async () => { throw original; })).rejects.toBe(original);
    expect(client.release).toHaveBeenCalledTimes(1);
    expect(client.release).toHaveBeenCalledWith(true);
  } finally {
    await db.onModuleDestroy();
  }
});

it('returns a healthy client after rollback without accumulating error listeners', async () => {
  const f = await startReservations();
  const db = f.app.get(Db);
  try {
    const first = await db.tx(async client => client);
    const listeners = first.listenerCount('error');
    await expect(db.tx(async client => {
      await client.query("INSERT INTO events(name,base_price_cents) VALUES ('test',100)");
      throw new Error('abort');
    })).rejects.toThrow('abort');
    expect(await db.tx(async client => client)).toBe(first);
    expect(first.listenerCount('error')).toBe(listeners);
    expect((await f.pool.query('SELECT * FROM events')).rows).toEqual([]);
  } finally {
    await f.close();
  }
});

it('reports an idle disconnect without database details and serves the next query', async () => {
  const f = await startReservations();
  const db = f.app.get(Db);
  const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  try {
    const { rows: [backend] } = await db.pool.query('SELECT pg_backend_pid() AS pid');
    const lost = new Promise<void>(resolve => db.pool.once('error', () => resolve()));
    await f.pool.query('SELECT pg_terminate_backend($1)', [backend.pid]);
    await lost;
    expect(logged.mock.calls).toEqual([['Idle database connection lost']]);
    expect((await db.pool.query('SELECT 1')).rowCount).toBe(1);
  } finally {
    logged.mockRestore();
    await f.close();
  }
});
