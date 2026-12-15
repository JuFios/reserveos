import { Injectable } from '@nestjs/common';
import { Db } from './db';

const DELTA: Record<string, (p: { count?: number }) => number> = {
  'seat.held': (p) => -(p.count ?? 0),
  'seat.released': (p) => p.count ?? 0,
  'seat.sold': () => 0,
};

@Injectable()
export class ProjectorService {
  constructor(private readonly db: Db) {}

  /** Folds new audit_log rows into the availability read model. */
  async run(): Promise<number> {
    const state = await this.db.pool.query<{ last_id: string }>(`SELECT last_id FROM projector_state WHERE name = 'availability'`);
    const last = state.rowCount ? Number(state.rows[0].last_id) : 0;
    const { rows } = await this.db.pool.query<{ id: string; event_id: number; type: string; payload: { count?: number } }>(
      `SELECT id, event_id, type, payload FROM audit_log WHERE id > $1 ORDER BY id LIMIT 1000`,
      [last],
    );
    for (const row of rows) {
      const delta = DELTA[row.type]?.(row.payload) ?? 0;
      if (delta !== 0) await this.db.pool.query(`UPDATE availability SET available = available + $2 WHERE event_id = $1`, [row.event_id, delta]);
    }
    if (rows.length) {
      await this.db.pool.query(
        `INSERT INTO projector_state (name, last_id) VALUES ('availability', $1) ON CONFLICT (name) DO UPDATE SET last_id = $1`,
        [rows[rows.length - 1].id],
      );
    }
    return rows.length;
  }
}
