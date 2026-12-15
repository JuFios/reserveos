import { Injectable, Logger, OnModuleDestroy, OnApplicationBootstrap } from '@nestjs/common';
import { Db } from './db';
import { OrdersService } from './orders.service';

@Injectable()
export class SweeperService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(SweeperService.name);
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly db: Db,
    private readonly orders: OrdersService,
  ) {}

  onApplicationBootstrap(): void {
    const every = Number(process.env.SWEEP_INTERVAL_MS ?? 1000);
    this.timer = setInterval(() => void this.sweep().catch((e: Error) => this.logger.error(e.message)), every);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async sweep(): Promise<number> {
    const { rows } = await this.db.pool.query<{ id: string; event_id: number }>(
      `UPDATE orders SET status = 'expired' WHERE status = 'held' AND expires_at < now() RETURNING id, event_id`,
    );
    for (const o of rows) {
      const { rows: items } = await this.db.pool.query<{ seat_id: string }>(`SELECT seat_id FROM order_items WHERE order_id = $1`, [o.id]);
      await this.orders.release(o.event_id, items.map((i) => Number(i.seat_id)));
    }
    return rows.length;
  }
}
