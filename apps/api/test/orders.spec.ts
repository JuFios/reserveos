import { BadRequestException } from '@nestjs/common';
import { OrdersService } from '../src/orders.service';

const make = (query: jest.Mock) =>
  new OrdersService({ pool: { query }, tx: (fn: (client: { query: jest.Mock }) => unknown) => fn({ query }) } as never, {} as never, { publish: jest.fn() } as never);

describe('OrdersService.hold', () => {
  it('rejects holds of more than 8 seats', async () => {
    const svc = make(jest.fn());
    await expect(svc.hold(1, 'a@b.c', [1, 2, 3, 4, 5, 6, 7, 8, 9])).rejects.toBeInstanceOf(BadRequestException);
  });

  it('never holds the same seat for two customers at once', async () => {
    const taken = new Set<number>();
    const query = jest.fn(async (sql: string, params: unknown[]) => {
      if (sql.includes('count(*)')) return { rows: [{ total: '100', sold: '0' }] };
      if (sql.includes('FROM seats WHERE event_id')) {
        const ids = params[1] as number[];
        return { rows: ids.map((id) => ({ id: String(id), status: taken.has(id) ? 'held' : 'available' })) };
      }
      if (sql.startsWith('UPDATE seats')) {
        const ids = params[1] as number[];
        ids.forEach(id => taken.add(id));
        return { rows: ids.map(id => ({ id: String(id) })), rowCount: ids.length };
      }
      if (sql.includes('base_price_cents')) return { rows: [{ base_price_cents: 5000 }] };
      if (sql.startsWith('INSERT INTO orders')) return { rows: [{ id: '1' }] };
      return { rows: [], rowCount: 0 };
    });
    const svc = make(query);
    await svc.hold(1, 'a@b.c', [5]);
    await expect(svc.hold(1, 'x@y.z', [5])).rejects.toThrow();
  });
});
