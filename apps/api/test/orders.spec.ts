import { BadRequestException } from '@nestjs/common';
import { setTimeout as delay } from 'node:timers/promises';
import { StreamService } from '../src/stream.service';
import { ReservationFixture, startReservations } from './support/reservations';
import { OrdersService } from '../src/orders.service';

const make = (query: jest.Mock) =>
  new OrdersService({ pool: { query } } as never, {} as never, { publish: jest.fn() } as never);

describe('OrdersService.hold', () => {
  it('rejects holds of more than 8 seats', async () => {
    const svc = make(jest.fn());
    await expect(svc.hold(1, 'a@b.c', [1, 2, 3, 4, 5, 6, 7, 8, 9])).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('HTTP holds', () => {
  let f: ReservationFixture;
  let published: jest.SpyInstance;
  beforeEach(async () => {
    f = await startReservations();
    published = jest.spyOn(f.app.get(StreamService), 'publish');
  });
  afterEach(async () => { jest.restoreAllMocks(); await f?.close(); });

  function request(eventId: number, seatIds: string[], buyer: number) {
    return f.post(`/events/${eventId}/holds`, { seatIds, email: `buyer${buyer}@example.com` });
  }

  async function counts(eventId: number) {
    const { rows: [row] } = await f.pool.query(`
      SELECT (SELECT count(*)::int FROM orders WHERE event_id = $1) AS orders,
        (SELECT count(*)::int FROM order_items i JOIN orders o ON i.order_id = o.id WHERE o.event_id = $1) AS items,
        (SELECT count(*)::int FROM seats WHERE event_id = $1 AND status = 'held') AS held,
        (SELECT count(*)::int FROM audit_log WHERE event_id = $1 AND type = 'seat.held') AS entries`, [eventId]);
    return [row.orders, row.items, row.held, row.entries];
  }

  it('never holds the same seat for two customers at once', async () => {
    const { eventId, seatIds } = await f.createEvent(1, 1);
    const blocker = await f.pool.connect();
    await blocker.query('BEGIN');
    await blocker.query('SELECT id FROM seats WHERE id = $1 FOR UPDATE', seatIds);
    const requests = Promise.all(Array.from({ length: 20 }, (_, i) => request(eventId, seatIds, i)));
    try {
      const deadline = Date.now() + 3000;
      // Include waiters behind the first tuple lock in the queue.
      for (;;) {
        const waiting = await blocker.query(`WITH RECURSIVE waiters(pid) AS (
          SELECT pg_backend_pid() UNION SELECT l.pid FROM pg_locks l
          JOIN waiters w ON w.pid = ANY(pg_blocking_pids(l.pid))
        ) SELECT pid FROM waiters WHERE pid <> pg_backend_pid()`);
        if (waiting.rows.length >= 2) break;
        if (Date.now() > deadline) throw new Error('Missing concurrent seat requests');
        await delay(10);
      }
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
      await requests;
    }
    const responses = await requests;
    const winners = responses.filter(r => r.status === 201);
    expect(winners.length).toBe(1);
    expect(responses.filter(r => r.status === 409)).toHaveLength(19);
    expect(await counts(eventId)).toEqual([1, 1, 1, 1]);
    const { orderId } = await winners[0].json();
    const owned = await f.pool.query('SELECT * FROM seats s JOIN order_items i ON i.seat_id=s.id AND i.order_id=s.order_id');
    expect(owned.rows).toMatchObject([{ order_id: String(orderId), seat_id: seatIds[0] }]);
    expect(published).toHaveBeenCalledTimes(1);
  }, 12000);

  it('rolls back when the second item cannot be written', async () => {
    const { eventId, seatIds } = await f.createEvent(1, 2);
    await f.pool.query(`ALTER TABLE order_items ADD CHECK (seat_id <> ${seatIds[1]})`);
    expect((await request(eventId, seatIds, 1)).status).toBe(500);
    expect(await counts(eventId)).toEqual([0, 0, 0, 0]);
    expect(published).not.toHaveBeenCalled();
  });

  it('selects one complete winner in opposite order without deadlock', async () => {
    const results = await Promise.all(Array.from({ length: 20 }, async () => {
      const { eventId, seatIds } = await f.createEvent(1, 8);
      const responses = await Promise.all([request(eventId, seatIds, 1), request(eventId, [...seatIds].reverse(), 2)]);
      return { statuses: responses.map(r => r.status).sort(), counts: await counts(eventId) };
    }));
    for (const result of results) expect(result).toEqual({ statuses: [201, 409], counts: [1, 8, 8, 1] });
    expect(published).toHaveBeenCalledTimes(20);
  }, 15000);

  it('refuses the entire set when one seat is taken', async () => {
    const { eventId, seatIds } = await f.createEvent(1, 2);
    expect((await request(eventId, [seatIds[1]], 1)).status).toBe(201);
    expect((await request(eventId, seatIds, 2)).status).toBe(409);
    expect(await counts(eventId)).toEqual([1, 1, 1, 1]);
    expect(published).toHaveBeenCalledTimes(1);
  });
});
