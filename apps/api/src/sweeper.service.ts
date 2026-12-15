import { Injectable, Logger, OnModuleDestroy, OnApplicationBootstrap } from '@nestjs/common';
import { StreamService } from './stream.service';
import { Db } from './db';
import { OrdersService } from './orders.service';

@Injectable()
export class SweeperService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(SweeperService.name);
  private running = false;
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly db: Db,
    private readonly orders: OrdersService,
    private readonly streams: StreamService,
  ) {}

  onApplicationBootstrap(): void {
    const every = Number(process.env.SWEEP_INTERVAL_MS ?? 1000);
    this.timer = setInterval(() => void this.tick(), every);
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.sweep();
    } catch {
      this.logger.error('Could not scan expired holds');
    } finally {
      this.running = false;
    }
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async sweep(): Promise<number> {
    let cursor = '0';
    let count = 0;
    for (;;) {
      const page = await this.db.pool.query<{ id: string }>(
        `SELECT id FROM orders WHERE id > $1 AND status = 'held' AND expires_at < clock_timestamp()
         ORDER BY id LIMIT 50`, [cursor],
      );
      for (const { id } of page.rows) {
        cursor = id;
        try {
          const result = await this.db.tx(async client => {
            await client.query("SET LOCAL lock_timeout = '1s'");
            const { rows } = await client.query<{ event_id: number }>(
              `UPDATE orders SET status = 'expired'
               WHERE id = $1 AND status = 'held' AND expires_at < clock_timestamp() RETURNING event_id`, [id],
            );
            if (!rows.length) return;
            const eventId = rows[0].event_id;
            return { eventId, released: await this.orders.release(client, eventId, id) };
          });
          if (!result) continue;
          count++;
          if (result.released) this.streams.publish(result.eventId);
        } catch {
          this.logger.error({ message: 'Hold expiration failed', orderId: id });
        }
      }
      if (page.rows.length < 50) return count;
    }
  }
}
