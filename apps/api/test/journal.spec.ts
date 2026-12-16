import { Db } from '../src/db';
import { StreamService } from '../src/stream.service';
import { gate, hold, pay, ReservationFixture, startReservations } from './support/reservations';

let f: ReservationFixture;
let published: jest.SpyInstance;

beforeEach(async () => {
  f = await startReservations();
  published = jest.spyOn(f.app.get(StreamService), 'publish');
});

afterEach(async () => {
  jest.restoreAllMocks();
  await f?.close();
});

async function snapshot() {
  const { rows: seats } = await f.pool.query('SELECT status, order_id FROM seats ORDER BY id');
  const { rows: journal } = await f.pool.query('SELECT type, payload FROM audit_log ORDER BY id');
  const { rows: outbox } = await f.pool.query('SELECT type, payload FROM outbox ORDER BY id');
  const receipts = (await f.pool.query('SELECT * FROM idempotency_keys')).rowCount;
  return { seats, journal, outbox, receipts, publications: published.mock.calls.length };
}

async function enqueue(eventId: number) {
  expect((await f.post(`/events/${eventId}/waitlist`, { email: 'next@example.com' })).status).toBe(201);
}

it.each(['held', 'released', 'sold'])('rolls back the seat change if seat.%s cannot be recorded', async type => {
  const event = await f.createEvent(1, 1);
  const order = type === 'held' ? null : await hold(f, event);
  await enqueue(event.eventId);
  await f.pool.query(`ALTER TABLE audit_log ADD CHECK (type <> 'seat.${type}')`);
  const before = await snapshot();
  const response = type === 'held'
    ? await f.post(`/events/${event.eventId}/holds`, { email: 'new@example.com', seatIds: event.seatIds })
    : type === 'sold' ? await pay(f, order.orderId) : await f.post(`/orders/${order.orderId}/cancel`, {});
  expect(response.status).toBe(500);
  expect(await snapshot()).toEqual(before);
  if (type === 'held') {
    for (const table of ['orders', 'order_items']) expect((await f.pool.query(`SELECT * FROM ${table}`)).rows).toEqual([]);
  }
  if (type === 'released') expect((await (await f.get(`/orders/${order.orderId}`)).json()).status).toBe('held');
});

it('records a single release and offer across three cancellations', async () => {
  const event = await f.createEvent(1, 10);
  const { orderId } = await hold(f, { ...event, seatIds: event.seatIds.slice(0, 1) });
  await enqueue(event.eventId);
  for (let i = 0; i < 3; i++) expect((await f.post(`/orders/${orderId}/cancel`, {})).status).toBe(201);
  const { journal, outbox, publications } = await snapshot();
  expect(journal.filter(j => j.type === 'seat.released').map(j => j.payload.count)).toEqual([1]);
  expect(outbox.map(o => o.type)).toEqual(['waitlist.offer']);
  expect(publications).toBe(2);
});

it('counts only the seat that actually changed in a partial release', async () => {
  const event = await f.createEvent(1, 2);
  const { orderId } = await hold(f, event);
  await f.pool.query("UPDATE seats SET status = 'available', order_id = NULL WHERE id = $1", [event.seatIds[0]]);
  expect((await f.post(`/orders/${orderId}/cancel`, {})).status).toBe(201);
  const { journal } = await snapshot();
  expect(journal.filter(j => j.type === 'seat.released').map(j => j.payload.count)).toEqual([1]);
});

it.each([false, true])('refuses a delayed sale after cancellation (new owner: %s)', async rehold => {
  const event = await f.createEvent(1, 1);
  const { orderId } = await hold(f, event);
  const barrier = gate();
  const pool = f.app.get(Db).pool;
  const query = pool.query.bind(pool);
  // Pause only the continuation of the committed payment update. No connection stays checked out.
  const target: { query: (sql: string, args: unknown[]) => Promise<unknown> } = pool;
  jest.spyOn(target, 'query').mockImplementation(async (sql, args) => {
    const result = await query(sql, args);
    if (sql.includes("UPDATE orders SET status = 'paid'") && args[0] === orderId) await barrier.pause();
    return result;
  });
  const payment = pay(f, orderId);
  try {
    await barrier.reached();
    await enqueue(event.eventId);
    expect((await f.post(`/orders/${orderId}/cancel`, {})).status).toBe(201);
    const buyer = rehold ? await hold(f, event, 'b@example.com') : null;
    const before = await snapshot();
    expect(before.seats).toEqual([{ status: buyer ? 'held' : 'available', order_id: buyer ? String(buyer.orderId) : null }]);
    expect(before.outbox.map(o => o.type)).toEqual(['waitlist.offer']);
    barrier.resume();
    const response = await payment;
    expect({ status: response.status, ...await snapshot() }).toEqual({ status: 409, ...before });
  } finally {
    barrier.resume();
    await payment;
  }
});

it('rolls back a partial sale without a receipt, notification or outbox entry', async () => {
  const event = await f.createEvent(1, 2);
  const { orderId } = await hold(f, event);
  await enqueue(event.eventId);
  await f.pool.query(`
    CREATE FUNCTION skip_sale() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RETURN NULL; END $$;
    CREATE TRIGGER skip_sale BEFORE UPDATE ON seats FOR EACH ROW
      WHEN (NEW.status = 'sold' AND NEW.id = ${event.seatIds[1]}) EXECUTE FUNCTION skip_sale()`);
  const before = await snapshot();
  const response = await pay(f, orderId);
  expect({ status: response.status, ...await snapshot() }).toEqual({ status: 409, ...before });
});
