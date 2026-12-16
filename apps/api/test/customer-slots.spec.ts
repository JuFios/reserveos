import { Logger } from '@nestjs/common';
import { SweeperService } from '../src/sweeper.service';
import { hold, pay, ReservationFixture, startReservations } from './support/reservations';

let f: ReservationFixture;
let event: Awaited<ReturnType<ReservationFixture['createEvent']>>;
beforeEach(async () => {
  f = await startReservations();
  event = await f.createEvent(1, 20);
});
afterEach(async () => { jest.restoreAllMocks(); await f?.close(); });

const email = 'a@x.io';
const request = (seatIds: string[], address = email) =>
  f.post(`/events/${event.eventId}/holds`, { seatIds, email: address });
const reserve = (n: number) => hold(f, { ...event, seatIds: event.seatIds.slice(0, n) }, email);

async function counts() {
  const result = await f.pool.query(`SELECT
    (SELECT count(*)::int FROM orders WHERE event_id=$1) AS orders,
    (SELECT count(*)::int FROM order_items WHERE active AND event_id=$1) AS active,
    (SELECT count(*)::int FROM seats WHERE status <> 'available' AND event_id=$1) AS taken,
    (SELECT count(*)::int FROM audit_log WHERE type='seat.held' AND event_id=$1) AS holds`, [event.eventId]);
  return result.rows[0];
}

it('serializes two disjoint eight-seat requests for one customer', async () => {
  const responses = await Promise.all([request(event.seatIds.slice(0, 8)), request(event.seatIds.slice(8, 16))]);
  expect(responses.map(r => r.status).sort()).toEqual([201, 409]);
  expect(await counts()).toEqual({ orders: 1, active: 8, taken: 8, holds: 1 });
});

it('limits simultaneous case and whitespace variants to eight seats', async () => {
  const results = await Promise.all(event.seatIds.map((id, i) => request([id], i % 2 ? '\t A@X.io ' : email)));
  expect(results.filter(r => r.status === 201)).toHaveLength(8);
  expect(results.filter(r => r.status === 409)).toHaveLength(12);
  expect(await counts()).toEqual({ orders: 8, active: 8, taken: 8, holds: 8 });
});

it('rejects a pair atomically with one free slot and keeps paid slots per event', async () => {
  const { orderId } = await reserve(7);
  expect((await pay(f, orderId)).status).toBe(201);
  const before = await counts();
  const refused = await request(event.seatIds.slice(7, 9));
  expect(refused.status).toBe(409);
  expect((await refused.json()).message).toBe('seat limit per customer exceeded');
  expect(await counts()).toEqual(before);
  expect((await request([event.seatIds[7]])).status).toBe(201);
  await hold(f, await f.createEvent(1, 8), email);
});

it.each(['expired', 'failed', 'cancelled'])('reuses slots after %s', async status => {
  const { orderId } = await reserve(8);
  const next = event.seatIds.slice(8, 16);
  if (status === 'expired') {
    await f.pool.query("UPDATE orders SET expires_at=now()-interval '1 minute'");
    expect((await request(next)).status).toBe(409);
    expect(await f.app.get(SweeperService).sweep()).toBe(1);
  } else if (status === 'failed') {
    expect((await f.post(`/orders/${orderId}/pay`, { token: 'tok_decline' })).status).toBe(409);
  } else {
    expect((await f.post(`/orders/${orderId}/cancel`, {})).status).toBe(201);
  }
  expect((await request(next)).status).toBe(201);
  expect(await counts()).toEqual({ orders: 2, active: 8, taken: 8, holds: 2 });
  const old = await f.pool.query('SELECT * FROM order_items WHERE order_id=$1 AND active', [orderId]);
  expect(old.rows).toEqual([]);
});

it('keeps eight or fewer active items when cancellations race new holds', async () => {
  const orders = await Promise.all(event.seatIds.slice(0, 8).map(id => hold(f, { ...event, seatIds: [id] }, email)));
  const results = await Promise.all([
    ...orders.map(o => f.post(`/orders/${o.orderId}/cancel`, {})),
    ...event.seatIds.slice(8).map(id => request([id])),
  ]);
  expect(results.slice(0, 8).map(r => r.status)).toEqual(Array(8).fill(201));
  for (const r of results.slice(8)) expect([201, 409]).toContain(r.status);
  const active = results.slice(8).filter(r => r.status === 201).length;
  expect(active).toBeLessThanOrEqual(8);
  expect(await counts()).toMatchObject({ active, taken: active });
});

it.each([
  ['order_items_active_seat', 409, 'seat not available'],
  ['order_items_active_customer_slot', 409, 'seat limit per customer exceeded'],
  ['unrelated_key', 500, 'Internal server error'],
] as const)('translates only recognized unique violations (%s)', async (constraint, status, message) => {
  const instanceError = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  const staticError = jest.spyOn(Logger, 'error').mockImplementation(() => undefined);
  await f.pool.query(`
    CREATE FUNCTION conflict() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'private details' USING ERRCODE = '23505', CONSTRAINT = '${constraint}'; END $$;
    CREATE TRIGGER conflict BEFORE INSERT ON order_items FOR EACH ROW EXECUTE FUNCTION conflict()`);
  const result = await request(event.seatIds.slice(0, 1));
  expect(result.status).toBe(status);
  expect((await result.json()).message).toBe(message);
  expect(instanceError).not.toHaveBeenCalled();
  expect(staticError.mock.calls).toStrictEqual(
    status === 500 ? [[{ message: 'Database request failed', code: '23505' }]] : [],
  );
  expect(await counts()).toEqual({ orders: 0, active: 0, taken: 0, holds: 0 });
});
