import { StreamService } from '../src/stream.service';
import { Db } from '../src/db';
import { hold, ReservationFixture, startReservations } from './support/reservations';

let f: ReservationFixture;
beforeEach(async () => { f = await startReservations(); });
afterEach(async () => { await f?.close(); });

async function order(eventId: number, email: string, status = 'held') {
  const result = await f.pool.query(`INSERT INTO orders(event_id,email,status,total_cents,expires_at)
    VALUES ($1,$2,$3,5175,now()) RETURNING id`, [eventId, email, status]);
  return result.rows[0].id;
}

function item(orderId: string, eventId: number, email: string, seatId: string, active = true, slot = 1) {
  return f.pool.query(`INSERT INTO order_items(order_id,event_id,email,seat_id,active,customer_slot,price_cents)
    VALUES ($1,$2,$3,$4,$5,$6,5000)`, [orderId, eventId, email, seatId, active, slot]);
}

async function ownership() {
  const orders = await f.pool.query('SELECT * FROM orders ORDER BY id');
  const items = await f.pool.query('SELECT * FROM order_items ORDER BY order_id,seat_id');
  const seats = await f.pool.query('SELECT * FROM seats ORDER BY id');
  return [orders.rows, items.rows, seats.rows];
}

it('checks the order and seat event independently and rejects forged identity or activity', async () => {
  const a = await f.createEvent(1, 1);
  const b = await f.createEvent(1, 1);
  const email = 'a@x.io';
  const id = await order(a.eventId, email);
  const before = await ownership();
  await expect(item(id, a.eventId, email, b.seatIds[0]))
    .rejects.toMatchObject({ code: '23503', constraint: 'order_items_seat_event_fk' });
  const mismatch = { code: '23503', constraint: 'order_items_order_fk' };
  await expect(item(id, b.eventId, email, b.seatIds[0])).rejects.toMatchObject(mismatch);
  await expect(item(id, a.eventId, 'b@x.io', a.seatIds[0])).rejects.toMatchObject(mismatch);
  await expect(item(id, a.eventId, email, a.seatIds[0], false)).rejects.toMatchObject(mismatch);
  expect(await ownership()).toEqual(before);
});

it('blocks a second owner and reactivation after resale', async () => {
  const event = await f.createEvent(1, 1);
  const a = await hold(f, event);
  await f.post(`/orders/${a.orderId}/cancel`, {});
  await hold(f, event, 'b@x.io');
  const id = await order(event.eventId, 'c@x.io');
  const before = await ownership();
  const conflict = { code: '23505', constraint: 'order_items_active_seat' };
  await expect(item(id, event.eventId, 'c@x.io', event.seatIds[0])).rejects.toMatchObject(conflict);
  await expect(f.pool.query("UPDATE orders SET status='paid' WHERE id=$1", [a.orderId])).rejects.toMatchObject(conflict);
  expect(await ownership()).toEqual(before);
});

it('rolls back an interrupted hold and reuses the pool after losing its backend', async () => {
  const event = await f.createEvent(1, 2);
  const publish = jest.spyOn(f.app.get(StreamService), 'publish');
  const blocker = await f.pool.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT pg_advisory_xact_lock(7123, $1)', [event.eventId]);
    await f.pool.query(`
      CREATE FUNCTION pause_item() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(7123, NEW.event_id); RETURN NEW; END $$;
      CREATE TRIGGER pause_item BEFORE INSERT ON order_items FOR EACH ROW
        WHEN (NEW.seat_id = ${event.seatIds[1]}) EXECUTE FUNCTION pause_item()`);
    const request = f.post(`/events/${event.eventId}/holds`, { email: 'a@x.io', seatIds: event.seatIds });
    try {
      const deadline = Date.now() + 3000;
      for (;;) {
        const { rows } = await blocker.query(`
          SELECT pid FROM pg_locks WHERE NOT granted AND locktype='advisory'
          AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
          AND pid IN (SELECT pid FROM pg_locks WHERE relation='order_items'::regclass AND granted)`);
        if (rows.length === 1) {
          await blocker.query('SELECT pg_terminate_backend($1)', [rows[0].pid]);
          break;
        }
        if (Date.now() > deadline) throw new Error('Missing interrupted transaction');
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    } finally {
      await blocker.query('ROLLBACK');
      await request;
    }
    expect((await request).status).toBe(500);
    for (const table of ['orders', 'order_items', 'audit_log']) {
      expect((await f.pool.query(`SELECT * FROM ${table}`)).rows).toEqual([]);
    }
    expect((await f.app.get(Db).pool.query("SELECT id FROM seats WHERE status='available'")).rowCount).toBe(2);
    expect(publish).not.toHaveBeenCalled();
    await hold(f, event);
  } finally {
    blocker.release();
  }
});

it.each(['order_items', 'seats'])('requires all rows even when a trigger skips a write to %s', async table => {
  const event = await f.createEvent(1, 2);
  const before = await ownership();
  const action = table === 'seats' ? 'UPDATE' : 'INSERT';
  const key = table === 'seats' ? 'id' : 'seat_id';
  await f.pool.query(`CREATE FUNCTION skip_row() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RETURN NULL; END $$;
    CREATE TRIGGER skip_row BEFORE ${action} ON ${table} FOR EACH ROW
      WHEN (NEW.${key} = ${event.seatIds[1]}) EXECUTE FUNCTION skip_row()`);
  const result = await f.post(`/events/${event.eventId}/holds`, { email: 'a@x.io', seatIds: event.seatIds });
  expect(result.status).toBe(409);
  expect(await ownership()).toEqual(before);
  expect((await f.pool.query('SELECT id FROM audit_log')).rows).toEqual([]);
});

it('cannot move a ninth seat through a different event or reuse a live customer slot', async () => {
  const a = await f.createEvent(1, 12);
  const b = await f.createEvent(1, 1);
  const email = 'a@x.io';
  const { orderId } = await hold(f, { ...a, seatIds: a.seatIds.slice(0, 8) }, email);
  const otherEvent = await order(b.eventId, email);
  const otherOrder = await order(a.eventId, email);
  const inactive = await order(a.eventId, email, 'expired');
  await item(inactive, a.eventId, email, a.seatIds[9], false);
  const before = await ownership();
  await expect(item(otherEvent, b.eventId, email, a.seatIds[8]))
    .rejects.toMatchObject({ code: '23503', constraint: 'order_items_seat_event_fk' });
  for (const slot of [0, 9]) {
    await expect(item(otherOrder, a.eventId, email, a.seatIds[8], true, slot))
      .rejects.toMatchObject({ code: '23514', constraint: 'order_items_slot_range' });
  }
  const limit = { code: '23505', constraint: 'order_items_active_customer_slot' };
  await expect(item(otherOrder, a.eventId, email, a.seatIds[8])).rejects.toMatchObject(limit);
  await expect(item(String(orderId), a.eventId, email, a.seatIds[8])).rejects.toMatchObject(limit);
  await expect(f.pool.query("UPDATE orders SET status='held' WHERE id=$1", [inactive])).rejects.toMatchObject(limit);
  expect(await ownership()).toEqual(before);
});
