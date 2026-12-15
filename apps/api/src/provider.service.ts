import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Db } from './db';

export class ProviderError extends Error {}

/**
 * In-process stand-in for an external card processor.
 * Tokens: tok_ok (succeeds), tok_decline (declined), tok_slow (charges but answers after 6s).
 */
@Injectable()
export class ProviderService {
  constructor(private readonly db: Db) {}

  async charge(amountCents: number, token: string, reference?: string): Promise<{ chargeId: string }> {
    if (token === 'tok_decline') throw new ProviderError('card_declined');
    if (reference) {
      const dup = await this.db.pool.query<{ id: string }>(`SELECT id FROM provider_charges WHERE reference = $1`, [reference]);
      if (dup.rowCount) return { chargeId: dup.rows[0].id };
    }
    const id = `ch_${randomUUID()}`;
    await this.db.pool.query(`INSERT INTO provider_charges (id, reference, amount_cents) VALUES ($1, $2, $3)`, [
      id,
      reference ?? null,
      amountCents,
    ]);
    if (token === 'tok_slow') await new Promise((r) => setTimeout(r, 6000));
    return { chargeId: id };
  }

  async refund(chargeId: string, amountCents: number): Promise<void> {
    const { rows } = await this.db.pool.query<{ amount_cents: number; refunded_cents: number }>(
      `SELECT amount_cents, refunded_cents FROM provider_charges WHERE id = $1`,
      [chargeId],
    );
    if (!rows.length) throw new ProviderError('unknown_charge');
    if (rows[0].refunded_cents + amountCents > rows[0].amount_cents) throw new ProviderError('refund_exceeds_charge');
    await this.db.pool.query(`UPDATE provider_charges SET refunded_cents = refunded_cents + $2 WHERE id = $1`, [chargeId, amountCents]);
  }
}
