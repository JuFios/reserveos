import { Injectable, Logger, OnModuleDestroy, OnApplicationBootstrap } from '@nestjs/common';
import { StreamService } from './stream.service';
import { Db } from './db';
import { OrdersService } from './orders.service';

@Injectable()
export class SweeperService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(SweeperService.name);
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly db: Db,
    private readonly orders: OrdersService,
    private readonly streams: StreamService,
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
      const released = await this.db.tx(client => this.orders.release(client, o.event_id, o.id));
      if (released) this.streams.publish(o.event_id);
    }
    return rows.length;
  }
}
