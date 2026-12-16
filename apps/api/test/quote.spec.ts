import { hold, pay, ReservationFixture, startReservations } from './support/reservations';

let f: ReservationFixture;
beforeEach(async () => { f = await startReservations(); });
afterEach(async () => { await f?.close(); });

it.each([0, 8])('charges the quote after another customer holds %i more seats', async count => {
  const event = await f.createEvent(count ? 1 : 10, 10);
  const quote = await hold(f, { ...event, seatIds: event.seatIds.slice(0, 1) });
  if (count) await hold(f, { ...event, seatIds: event.seatIds.slice(1, 9) }, 'b@example.com');
  const response = await pay(f, quote.orderId);
  expect(response.status).toBe(201);
  const receipt = await response.json();
  const { rows: [row] } = await f.pool.query(`
    SELECT price_cents, total_cents, amount_cents,
      (SELECT payload->'totalCents' FROM outbox WHERE type = 'order.paid') AS reported
    FROM orders o JOIN order_items i ON o.id = i.order_id JOIN provider_charges c ON c.id = o.charge_id
    WHERE o.id = $1`, [quote.orderId]);
  expect(row.price_cents).toBe(5000);
  expect([quote.totalCents, row.total_cents, row.amount_cents, receipt.totalCents, row.reported])
    .toEqual([5175, 5175, 5175, 5175, 5175]);
});

it('rounds a half-cent seat up before adding the fee', async () => {
  const event = await f.createEvent(1, 10, 170);
  await hold(f, { ...event, seatIds: event.seatIds.slice(0, 3) });
  const quote = await hold(f, { ...event, seatIds: [event.seatIds[3]] });
  const item = await f.pool.query('SELECT price_cents FROM order_items WHERE order_id = $1', [quote.orderId]);
  expect([item.rows[0].price_cents, quote.feeCents, quote.totalCents]).toEqual([196, 7, 203]);
});
