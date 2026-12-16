import { BadRequestException, ConflictException, GoneException, Injectable, NotFoundException } from '@nestjs/common';
import { allocateSlots, HOLD_TTL_MS, normalizeEmail, orderTotal, parseSeatIds, seatPrice } from '@reserveos/core';
import { PoolClient } from 'pg';
import { Db } from './db';
import { ProviderService } from './provider.service';
import { StreamService } from './stream.service';

const CUSTOMER_LIMIT = 'seat limit per customer exceeded';

@Injectable()
export class OrdersService {
  constructor(
    private readonly db: Db,
    private readonly provider: ProviderService,
    private readonly streams: StreamService,
  ) {}

  private async currentPrices(client: PoolClient, eventId: number, seatCount: number): Promise<number[]> {
    const { rows: ev } = await client.query<{ base_price_cents: number }>(`SELECT base_price_cents FROM events WHERE id = $1`, [eventId]);
    if (!ev.length) throw new NotFoundException('event');
    const { rows } = await client.query<{ total: string; sold: string }>(
      `SELECT count(*) AS total, count(*) FILTER (WHERE status <> 'available') AS sold FROM seats WHERE event_id = $1`,
      [eventId],
    );
    const price = seatPrice(ev[0].base_price_cents, Number(rows[0].sold), Number(rows[0].total));
    return Array(seatCount).fill(price);
  }

  async hold(eventId: number, rawEmail: unknown, rawIds: unknown) {
    const seatIds = parseSeatIds(rawIds);
    if (!seatIds) throw new BadRequestException('Choose 1 to 8 distinct seats');
    const email = normalizeEmail(rawEmail);
    if (!email) throw new BadRequestException('Enter a valid email address');

    const hold = await this.db.tx(async client => {
      const { rows: [identity] } = await client.query('SELECT canonical_order_email($1) AS email', [rawEmail]);
      if (identity.email !== email) throw new BadRequestException('Unsupported email casing');
      await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [eventId, identity.email]);
      const { rows: seats } = await client.query<{ id: string; status: string }>(
        `SELECT id, status FROM seats WHERE event_id = $1 AND id = ANY($2) ORDER BY id FOR UPDATE`,
        [eventId, seatIds],
      );
      if (seats.length !== seatIds.length) throw new NotFoundException('seat');
      if (seats.some(s => s.status !== 'available')) throw new ConflictException('seat not available');

      // A new READ COMMITTED snapshot sees any hold that finished while we waited.
      const used = await client.query<{ customer_slot: number }>(
        `SELECT customer_slot FROM order_items WHERE event_id = $1 AND email = $2 AND active`,
        [eventId, identity.email],
      );
      const slots = allocateSlots(used.rows.map(r => r.customer_slot), seats.length);
      if (!slots) throw new ConflictException(CUSTOMER_LIMIT);

      const prices = await this.currentPrices(client, eventId, seats.length);
      const quote = orderTotal(prices);
      const { rows: [order] } = await client.query<{ id: string; expires_at: Date }>(
        `INSERT INTO orders (event_id, email, status, total_cents, expires_at)
         VALUES ($1, $2, 'held', $3, clock_timestamp() + $4 * interval '1 millisecond')
         RETURNING id, expires_at`, [eventId, identity.email, quote.totalCents, HOLD_TTL_MS],
      );
      const orderId = Number(order.id);
      for (const [i, seat] of seats.entries()) {
        const inserted = await client.query(
          `INSERT INTO order_items (order_id, seat_id, price_cents, event_id, email, active, customer_slot)
           VALUES ($1, $2, $3, $4, $5, true, $6)`, [order.id, seat.id, prices[i], eventId, identity.email, slots[i]],
        );
        if (inserted.rowCount !== 1) throw new ConflictException('seat not available');
      }
      const changed = await client.query(
        `UPDATE seats SET status = 'held', order_id = $1
         WHERE event_id = $2 AND id = ANY($3) AND status = 'available' RETURNING id`, [order.id, eventId, seatIds],
      );
      if (changed.rows.length !== seats.length) throw new ConflictException('seat not available');
      await this.audit(client, eventId, 'seat.held', { orderId, count: changed.rows.length });
      return { orderId, expiresAt: order.expires_at, ...quote };
    }).catch((error: unknown) => {
      const { code, constraint } = error as { code?: string; constraint?: string };
      if (code === '23505' && constraint === 'order_items_active_seat') throw new ConflictException('seat not available');
      if (code === '23505' && constraint === 'order_items_active_customer_slot') throw new ConflictException(CUSTOMER_LIMIT);
      throw error;
    });
    this.streams.publish(eventId);
    return hold;
  }

  async pay(orderId: number, token: string, idempotencyKey: string | undefined) {
    if (idempotencyKey) {
      const prior = await this.db.pool.query<{ response: unknown }>(`SELECT response FROM idempotency_keys WHERE key = $1`, [idempotencyKey]);
      if (prior.rowCount) return prior.rows[0].response;
    }
    const { rows } = await this.db.pool.query<{ id: string; event_id: number; status: string; total_cents: number; expired: boolean }>(
      `SELECT id, event_id, status, total_cents, expires_at < clock_timestamp() AS expired FROM orders WHERE id = $1`,
      [orderId],
    );
    if (!rows.length) throw new NotFoundException();
    const order = rows[0];
    if (order.status !== 'held') throw new ConflictException(`order is ${order.status}`);
    if (order.expired) throw new GoneException('hold expired');

    const { rows: items } = await this.db.pool.query<{ seat_id: string }>(`SELECT seat_id FROM order_items WHERE order_id = $1`, [orderId]);
    const totalCents = order.total_cents;

    let chargeId: string;
    let timeout: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        this.provider.charge(totalCents, token),
        new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('provider timeout')), 2000); }),
      ]);
      chargeId = result.chargeId;
    } catch (e) {
      const released = await this.db.tx(async client => {
        const failed = await client.query(
          `UPDATE orders SET status = 'failed' WHERE id = $1 AND status = 'held' RETURNING id`, [orderId],
        );
        return failed.rowCount ? this.release(client, order.event_id, order.id) : 0;
      });
      if (released) this.streams.publish(order.event_id);
      throw new ConflictException(`payment failed: ${(e as Error).message}`);
    } finally {
      clearTimeout(timeout);
    }

    await this.db.pool.query(`UPDATE orders SET status = 'paid', charge_id = $2 WHERE id = $1`, [orderId, chargeId]);
    await this.db.tx(async client => {
      const paid = await client.query("SELECT id FROM orders WHERE id = $1 AND status = 'paid' FOR UPDATE", [orderId]);
      if (!paid.rowCount || !items.length) throw new ConflictException('sale no longer valid');
      const ids = items.map(i => i.seat_id);
      const args = [order.event_id, orderId, ids];
      const owned = `event_id = $1 AND order_id = $2 AND id = ANY($3) AND status = 'held'`;
      const locked = await client.query(`SELECT id FROM seats WHERE ${owned} ORDER BY id FOR UPDATE`, args);
      if (locked.rows.length !== ids.length) throw new ConflictException('incomplete sale');
      const sold = await client.query(`UPDATE seats SET status = 'sold' WHERE ${owned} RETURNING id`, args);
      const updated = new Set(sold.rows.map(s => s.id));
      if (updated.size !== ids.length || !ids.every(id => updated.has(id))) throw new ConflictException('incomplete sale');
      await this.audit(client, order.event_id, 'seat.sold', { orderId, count: updated.size });
      await client.query(`INSERT INTO outbox (type, payload) VALUES ('order.paid', $1)`, [JSON.stringify({ orderId, totalCents })]);
    });
    const response = { orderId, status: 'paid', chargeId, totalCents };
    if (idempotencyKey) {
      await this.db.pool.query(`INSERT INTO idempotency_keys (key, response) VALUES ($1, $2)`, [idempotencyKey, JSON.stringify(response)]);
    }
    this.streams.publish(order.event_id);
    return response;
  }

  async cancel(orderId: number, refundCents?: number) {
    const { rows } = await this.db.pool.query<{
      id: string; event_id: number; status: string; charge_id: string | null; total_cents: number;
    }>(`SELECT id, event_id, status, charge_id, total_cents FROM orders WHERE id = $1`, [orderId]);
    if (!rows.length) throw new NotFoundException();
    const order = rows[0];
    if (order.status === 'expired' || order.status === 'failed') throw new ConflictException(`order is ${order.status}`);
    if (order.charge_id) await this.provider.refund(order.charge_id, refundCents ?? order.total_cents);
    const released = await this.db.tx(async client => {
      const locked = await client.query('SELECT status FROM orders WHERE id = $1 FOR UPDATE', [order.id]);
      if (locked.rows[0]?.status === 'cancelled') return 0;
      if (locked.rows[0]?.status !== order.status) throw new ConflictException('order changed');
      await client.query(`UPDATE orders SET status = 'cancelled' WHERE id = $1`, [order.id]);
      return this.release(client, order.event_id, order.id);
    });
    if (released) this.streams.publish(order.event_id);
    return { orderId, status: 'cancelled' };
  }

  async get(orderId: number) {
    const { rows } = await this.db.pool.query(`SELECT id, event_id, email, status, total_cents, charge_id, expires_at FROM orders WHERE id = $1`, [orderId]);
    if (!rows.length) throw new NotFoundException();
    return rows[0];
  }

  async release(client: PoolClient, eventId: number, orderId: string): Promise<number> {
    const { rows } = await client.query(
      `WITH owned AS (
         SELECT id FROM seats WHERE event_id = $1 AND order_id = $2 ORDER BY id FOR UPDATE
       )
       UPDATE seats SET status = 'available', order_id = NULL
       WHERE id IN (SELECT id FROM owned) AND event_id = $1 AND order_id = $2 AND status <> 'available'
       RETURNING id`, [eventId, orderId],
    );
    if (!rows.length) return 0;
    await this.audit(client, eventId, 'seat.released', { orderId, count: rows.length });
    await this.offerToWaitlist(client, eventId);
    return rows.length;
  }

  private async audit(client: PoolClient, eventId: number, type: string, payload: Record<string, unknown>): Promise<void> {
    await client.query(`INSERT INTO audit_log (event_id, type, payload) VALUES ($1, $2, $3)`, [eventId, type, JSON.stringify(payload)]);
  }

  private async offerToWaitlist(client: PoolClient, eventId: number): Promise<void> {
    const { rows } = await client.query<{ email: string }>(
      `SELECT email FROM waitlist WHERE event_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [eventId],
    );
    if (rows.length) {
      await client.query(`INSERT INTO outbox (type, payload) VALUES ('waitlist.offer', $1)`, [JSON.stringify({ eventId, email: rows[0].email })]);
    }
  }
}
