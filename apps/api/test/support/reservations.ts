import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { AppModule } from '../../src/app.module';
import { Db } from '../../src/db';
import { createTestDatabase } from './database';

type HeadersMap = Record<string, string>;
export type ReservationFixture = {
  app: INestApplication;
  pool: Pool;
  createEvent(rows: number, cols: number, basePriceCents?: number): Promise<{ eventId: number; seatIds: string[] }>;
  post(path: string, body: unknown, headers?: HeadersMap, autoToken?: boolean): Promise<Response>;
  get(path: string, headers?: HeadersMap, autoToken?: boolean): Promise<Response>;
  close(): Promise<void>;
};

export async function startReservations(database = createTestDatabase()): Promise<ReservationFixture> {
  const db = await database;
  const env = jest.replaceProperty(process, 'env', {
    ...process.env, DATABASE_URL: db.connectionString, SEED_DEMO: 'false',
    ADMIN_KEY: randomUUID(), SWEEP_INTERVAL_MS: '3600000',
  });
  const tokens = new Map<string, string>();
  let app: INestApplication;
  async function close() {
    tokens.clear();
    try {
      await app?.close();
    } finally {
      env.restore();
      await db.close();
    }
  }

  try {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    const url = await app.getUrl();

    const request = async (path: string, method: string, body: unknown, extra?: HeadersMap, autoToken = true) => {
      const headers = new Headers(extra);
      const order = /^\/orders\/(\d+)(?:\/(?:pay|cancel))?$/.exec(path);
      const token = order && tokens.get(order[1]);
      if (autoToken && token && !headers.has('x-order-token')) headers.set('x-order-token', token);
      if (method === 'POST') headers.set('content-type', 'application/json');
      const response = await fetch(url + path, { method, headers, body: JSON.stringify(body) });
      if (response.ok && method === 'POST' && /^\/events\/\d+\/holds$/.test(path)) {
        const { orderId, accessToken } = await response.clone().json();
        if (orderId && accessToken) tokens.set(String(orderId), accessToken);
      }
      return response;
    };

    return {
      app, pool: db.pool, close,
      get: (path, headers, auto) => request(path, 'GET', undefined, headers, auto),
      post: (path, body, headers, auto) => request(path, 'POST', body, headers, auto),
      async createEvent(rows, cols, basePriceCents = 5000) {
        const eventId = await app.get(Db).createEvent('Concert', rows, cols, basePriceCents);
        const seats = await db.pool.query('SELECT id FROM seats WHERE event_id = $1 ORDER BY id', [eventId]);
        return { eventId, seatIds: seats.rows.map(s => s.id) };
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function hold(f: ReservationFixture, event: { eventId: number; seatIds: string[] }, email = 'a@example.com') {
  const response = await f.post(`/events/${event.eventId}/holds`, { email, seatIds: event.seatIds });
  expect(response.status).toBe(201);
  return response.json();
}

export function pay(f: ReservationFixture, id: number) {
  return f.post(`/orders/${id}/pay`, { token: 'tok_ok' }, { 'idempotency-key': randomUUID() });
}

export function gate() {
  let resume!: () => void;
  let signal!: () => void;
  const waiting = new Promise<void>(resolve => { signal = resolve; });
  const open = new Promise<void>(resolve => { resume = resolve; });
  return {
    async pause() { signal(); await open; },
    async reached() {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([waiting, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Barrier not reached')), 3000);
        })]);
      } finally {
        clearTimeout(timer);
      }
    },
    resume,
  };
}
