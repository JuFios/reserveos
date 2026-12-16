import {
  ArgumentsHost, BadRequestException, Body, Catch, Controller, ExceptionFilter, ForbiddenException, Get,
  Headers, Logger, NotFoundException, Param, ParseIntPipe, Post, Res, UseFilters,
} from '@nestjs/common';
import { DatabaseError } from 'pg';
import { verify } from '@reserveos/core';
import type { Response } from 'express';
import { Db } from './db';
import { OrdersService } from './orders.service';
import { ProjectorService } from './projector.service';
import { StreamService } from './stream.service';

function requireAdmin(key: string | undefined): void {
  if (key !== (process.env.ADMIN_KEY ?? 'admin')) throw new ForbiddenException();
}

// Nest's default exception handler logs the raw PostgreSQL message and stack.
@Catch(DatabaseError)
class DatabaseErrorFilter implements ExceptionFilter {
  catch(error: DatabaseError, host: ArgumentsHost) {
    Logger.error({ message: 'Database request failed', code: error.code });
    host.switchToHttp().getResponse<Response>().status(500).json({ statusCode: 500, message: 'Internal server error' });
  }
}

@UseFilters(DatabaseErrorFilter)
@Controller()
export class ApiController {
  constructor(
    private readonly db: Db,
    private readonly orders: OrdersService,
    private readonly projector: ProjectorService,
    private readonly streams: StreamService,
  ) {}

  @Get('health')
  health() {
    return { status: 'ok', streams: this.streams.count };
  }

  @Get('events')
  async events() {
    const { rows } = await this.db.pool.query(
      `SELECT e.id, e.name, e.base_price_cents, a.available FROM events e LEFT JOIN availability a ON a.event_id = e.id ORDER BY e.id`,
    );
    return rows;
  }

  @Get('events/:id/seats')
  async seats(@Param('id', ParseIntPipe) id: number) {
    const { rows } = await this.db.pool.query(`SELECT id, label, status FROM seats WHERE event_id = $1 ORDER BY id`, [id]);
    return rows;
  }

  @Get('events/:id/stream')
  stream(@Param('id', ParseIntPipe) id: number, @Res() res: Response) {
    this.streams.add(id, res);
  }

  @Post('events/:id/waitlist')
  async waitlist(@Param('id', ParseIntPipe) id: number, @Body() body: { email?: string }) {
    if (typeof body?.email !== 'string' || !body.email.includes('@')) throw new BadRequestException('email');
    await this.db.pool.query(`INSERT INTO waitlist (event_id, email) VALUES ($1, $2)`, [id, body.email]);
    return { ok: true };
  }

  @Post('events/:id/holds')
  hold(@Param('id') id: string, @Body() body: { email?: unknown; seatIds?: unknown }) {
    if (!/^\d+$/.test(id) || Number(id) < 1 || Number(id) > 2147483647) throw new NotFoundException('event');
    return this.orders.hold(Number(id), body?.email, body?.seatIds);
  }

  @Post('orders/:id/pay')
  pay(@Param('id', ParseIntPipe) id: number, @Body() body: { token?: string }, @Headers('idempotency-key') key?: string) {
    if (typeof body?.token !== 'string') throw new BadRequestException('token');
    return this.orders.pay(id, body.token, key);
  }

  @Post('orders/:id/cancel')
  cancel(@Param('id', ParseIntPipe) id: number, @Body() body: { refundCents?: number }) {
    return this.orders.cancel(id, body?.refundCents);
  }

  @Get('orders/:id')
  order(@Param('id', ParseIntPipe) id: number) {
    return this.orders.get(id);
  }

  @Post('webhooks/payment')
  async paymentWebhook(
    @Body() body: { type?: string; orderId?: number },
    @Headers('x-provider-signature') signature: string | undefined,
  ) {
    const secret = process.env.PROVIDER_WEBHOOK_SECRET ?? 'provider-secret';
    if (signature && !verify(secret, JSON.stringify(body), signature)) throw new ForbiddenException('bad signature');
    if (body?.type === 'charge.succeeded' && body.orderId) {
      await this.db.pool.query(`UPDATE orders SET status = 'paid' WHERE id = $1`, [body.orderId]);
    }
    return { received: true };
  }

  @Post('admin/events')
  async createEvent(
    @Headers('x-admin-key') key: string | undefined,
    @Body() body: { name: string; rows: number; cols: number; basePriceCents: number },
  ) {
    requireAdmin(key);
    const { name, rows, cols, basePriceCents } = body ?? {};
    const inRange = (value: number, max: number) => Number.isInteger(value) && value >= 1 && value <= max;
    if (typeof name !== 'string' || !name.length || Array.from(name).length > 200 || name.includes('\0') ||
        !inRange(rows, 26) || !inRange(cols, 200) || !inRange(basePriceCents, 10_000_000)) {
      throw new BadRequestException('invalid event');
    }
    return { id: await this.db.createEvent(name, rows, cols, basePriceCents) };
  }

  @Post('admin/projector/run')
  async runProjector(@Headers('x-admin-key') key: string | undefined) {
    requireAdmin(key);
    return { processed: await this.projector.run() };
  }
}
