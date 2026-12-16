import { setTimeout as delay } from 'node:timers/promises';
import { StreamService } from '../src/stream.service';
import { SweeperService } from '../src/sweeper.service';
import { hold, pay, ReservationFixture, startReservations } from './support/reservations';

let f: ReservationFixture;
let sweep: () => Promise<number>;
beforeEach(async () => {
  f = await startReservations();
  sweep = () => f.app.get(SweeperService).sweep();
});
afterEach(async () => { jest.restoreAllMocks(); await f?.close(); });

async function overdue(count: number) {
  const { eventId, seatIds } = await f.createEvent(1, count);
  for (const id of seatIds) await hold(f, { eventId, seatIds: [id] }, `buyer${id}@example.com`);
  await f.pool.query("UPDATE orders SET expires_at = now() - interval '1 hour'");
  await f.post(`/events/${eventId}/waitlist`, { email: 'waiting@example.com' });
}

async function outcomes() {
  return (await f.pool.query(`
    SELECT o.status, s.status AS seat FROM orders o JOIN order_items i ON i.order_id = o.id
    JOIN seats s ON s.id = i.seat_id ORDER BY o.id`)).rows;
}

async function counts() {
  const releases = await f.pool.query("SELECT id FROM audit_log WHERE type = 'seat.released'");
  const offers = await f.pool.query("SELECT id FROM outbox WHERE type = 'waitlist.offer'");
  return [releases.rowCount, offers.rowCount];
}

it.each([1, 51])('retries %i failed expirations without stranding later orders', async failures => {
  await overdue(failures + 1);
  const published = jest.spyOn(f.app.get(StreamService), 'publish');
  await f.pool.query(`
    CREATE FUNCTION fail_release() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'blocked'; END $$;
    CREATE TRIGGER fail_release BEFORE UPDATE ON seats FOR EACH ROW
      WHEN (OLD.order_id <= ${failures} AND NEW.status = 'available') EXECUTE FUNCTION fail_release()`);
  const first = await sweep().catch(() => null);
  const rows = await outcomes();
  const effects = await counts();
  const firstPublished = published.mock.calls.length;
  await f.pool.query('DROP TRIGGER fail_release ON seats');
  const retry = await sweep();
  const next = await sweep();
  expect([rows[0], rows[failures], first, retry, next]).toEqual([
    { status: 'held', seat: 'held' }, { status: 'expired', seat: 'available' }, 1, failures, 0,
  ]);
  expect([...effects, firstPublished]).toEqual([1, 1, 1]);
  expect(await counts()).toEqual([failures + 1, failures + 1]);
}, 15000);

it('allows only one sweeper to expire each order', async () => {
  await overdue(2);
  const [a, b] = await Promise.all([sweep(), sweep()]);
  expect(a + b).toBe(2);
  expect(await counts()).toEqual([2, 2]);
});

it.each(['cancel', 'extend'])('rechecks a locked order when racing with %s', async action => {
  await overdue(1);
  const blocker = await f.pool.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT id FROM orders WHERE id = 1 FOR UPDATE');
    const cancel = action === 'cancel' ? f.post('/orders/1/cancel', {}) : undefined;
    const run = sweep();
    try {
      const deadline = Date.now() + 2500;
      for (;;) {
        const blocked = await blocker.query(`WITH RECURSIVE waiters(pid) AS (
          SELECT pg_backend_pid() UNION SELECT a.pid FROM pg_locks a
          JOIN waiters w ON w.pid = ANY(pg_blocking_pids(a.pid))
        ) SELECT pid FROM waiters`);
        if (blocked.rows.length >= (cancel ? 3 : 2)) break;
        if (Date.now() > deadline) throw new Error('Order lock wait not reached');
        await delay(10);
      }
      if (!cancel) await blocker.query("UPDATE orders SET expires_at = now() + interval '1 hour'");
    } finally {
      await blocker.query('COMMIT');
      await Promise.allSettled([cancel, run]);
    }
    const expired = await run;
    if (cancel) {
      expect([expired, (await cancel).status]).toEqual(expired ? [1, 409] : [0, 201]);
      expect(await outcomes()).toEqual([{ status: expired ? 'expired' : 'cancelled', seat: 'available' }]);
      expect(await counts()).toEqual([1, 1]);
    } else {
      expect(expired).toBe(0);
      expect(await outcomes()).toEqual([{ status: 'held', seat: 'held' }]);
      expect(await counts()).toEqual([0, 0]);
    }
  } finally {
    blocker.release();
  }
});

it('leaves paid seats sold past the deadline', async () => {
  const { orderId } = await hold(f, await f.createEvent(1, 1));
  expect((await pay(f, orderId)).status).toBe(201);
  await f.pool.query("UPDATE orders SET expires_at = now() - interval '1 hour'");
  expect(await sweep()).toBe(0);
  expect(await outcomes()).toEqual([{ status: 'paid', seat: 'sold' }]);
});

it('skips overlapping ticks and retries after a rejected run', async () => {
  const service = f.app.get(SweeperService);
  service.onModuleDestroy();
  jest.useFakeTimers();
  try {
    let reject!: (reason: Error) => void;
    const pending = new Promise<number>((_, fail) => { reject = fail; });
    const runs = jest.spyOn(service, 'sweep').mockResolvedValue(0).mockReturnValueOnce(pending);
    service.onApplicationBootstrap();
    await jest.advanceTimersByTimeAsync(7200000);
    const during = runs.mock.calls.length;
    reject(new Error('failed'));
    await jest.advanceTimersByTimeAsync(3600000);
    expect([during, runs.mock.calls.length]).toEqual([1, 2]);
  } finally {
    service.onModuleDestroy();
    jest.useRealTimers();
  }
});

it('moves past a long-lived lock and retries that order on the next sweep', async () => {
  await overdue(2);
  const blocker = await f.pool.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT id FROM orders WHERE id = 1 FOR UPDATE');
    const run = sweep();
    const timer = new AbortController();
    try {
      const result = await Promise.race([run, delay(3000, 'stalled', { signal: timer.signal })]);
      expect(result).toBe(1);
      expect(await outcomes()).toEqual([{ status: 'held', seat: 'held' }, { status: 'expired', seat: 'available' }]);
    } finally {
      timer.abort();
      await blocker.query('ROLLBACK');
      await run;
    }
    expect(await sweep()).toBe(1);
  } finally {
    blocker.release();
  }
}, 10000);
