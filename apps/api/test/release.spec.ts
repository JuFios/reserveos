import { Db } from '../src/db';
import { OrdersService } from '../src/orders.service';
import { ProviderError, ProviderService } from '../src/provider.service';
import { StreamService } from '../src/stream.service';
import { SweeperService } from '../src/sweeper.service';
import { gate, hold, pay, ReservationFixture, startReservations } from './support/reservations';

let f: ReservationFixture;
let published: jest.SpyInstance;
let event: Awaited<ReturnType<ReservationFixture['createEvent']>>;
let first: number;

beforeEach(async () => {
  f = await startReservations();
  event = await f.createEvent(1, 1);
  first = (await hold(f, event)).orderId;
  published = jest.spyOn(f.app.get(StreamService), 'publish');
});
afterEach(async () => { jest.restoreAllMocks(); await f?.close(); });

const cancel = (id: number) => f.post(`/orders/${id}/cancel`, {});
async function expire() {
  await f.pool.query("UPDATE orders SET expires_at = now() - interval '1 minute' WHERE id = $1", [first]);
  expect(await f.app.get(SweeperService).sweep()).toBe(1);
}

async function state() {
  const { rows: [seat] } = await f.pool.query('SELECT order_id, status FROM seats');
  const releases = (await f.pool.query("SELECT id FROM audit_log WHERE type = 'seat.released'")).rowCount;
  const offers = (await f.pool.query("SELECT id FROM outbox WHERE type = 'waitlist.offer'")).rowCount;
  return { seat, releases, offers, publications: published.mock.calls.length };
}

async function resell() {
  const { orderId } = await hold(f, event, 'b@example.com');
  expect((await pay(f, orderId)).status).toBe(201);
  expect((await f.post(`/events/${event.eventId}/waitlist`, { email: 'next@example.com' })).status).toBe(201);
  const before = await state();
  expect(before.seat).toEqual({ order_id: String(orderId), status: 'sold' });
  expect(before.offers).toBe(0);
  return { orderId, before };
}

it.each(['expired', 'failed', 'cancelled'])('protects a resale against cancellation of a %s order', async status => {
  if (status === 'expired') await expire();
  else {
    expect((await cancel(first)).status).toBe(201);
    if (status === 'failed') await f.pool.query("UPDATE orders SET status = 'failed' WHERE id = $1", [first]);
  }
  const { before } = await resell();
  const result = await cancel(first);
  expect({ status: result.status, ...await state() }).toEqual({ status: status === 'cancelled' ? 201 : 409, ...before });
  expect((await (await f.get(`/orders/${first}`)).json()).status).toBe(status);
});

it('ignores a late provider failure after expiry and resale', async () => {
  const barrier = gate();
  jest.spyOn(f.app.get(ProviderService), 'charge').mockImplementationOnce(async () => {
    await barrier.pause();
    throw new ProviderError('card_declined');
  });
  const payment = pay(f, first);
  try {
    await barrier.reached();
    await expire();
    const { before } = await resell();
    barrier.resume();
    const result = await payment;
    expect(result.status).toBe(409);
    expect((await result.json()).message).toContain('card_declined');
    expect(await state()).toEqual(before);
    expect((await (await f.get(`/orders/${first}`)).json()).status).toBe('expired');
  } finally {
    barrier.resume();
    await payment;
  }
});

it('a stale release changes nothing, while the current owner can release once', async () => {
  expect((await cancel(first)).status).toBe(201);
  const { orderId, before } = await resell();
  const released = await f.app.get(Db).tx(async client => {
    await client.query('SELECT id FROM orders WHERE id = $1 FOR UPDATE', [first]);
    return f.app.get(OrdersService).release(client, event.eventId, String(first));
  });
  expect(released).toBe(0);
  expect(await state()).toEqual(before);
  expect((await cancel(orderId)).status).toBe(201);
  expect(await state()).toEqual({
    seat: { status: 'available', order_id: null }, offers: 1, releases: 2, publications: before.publications + 1,
  });
});
