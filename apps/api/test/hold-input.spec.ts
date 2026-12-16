import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Db } from '../src/db';
import { ReservationFixture, startReservations } from './support/reservations';

let f: ReservationFixture;
beforeEach(async () => { f = await startReservations(); });
afterEach(async () => { jest.restoreAllMocks(); await f?.close(); });

it('rejects malformed requests and unknown seats without any writes', async () => {
  const { eventId, seatIds } = await f.createEvent(1, 2);
  const other = await f.createEvent(1, 1);
  const path = `/events/${eventId}/holds`;
  const valid = { email: 'a@x.io', seatIds };
  const invalid = [
    {}, [], { ...valid, email: false }, { ...valid, email: 'a\0@x.io' },
    ...[[], '1', [1.1], [true], [null], [0], [-1], [1, '01'], [1, '1'], ['1e2'], [' 1'],
      [Number.MAX_SAFE_INTEGER + 1], Array.from({ length: 9 }, (_, i) => i + 1)].map(ids => ({ ...valid, seatIds: ids })),
  ];
  const connect = jest.spyOn(f.app.get(Db).pool, 'connect');
  const query = jest.spyOn(f.app.get(Db).pool, 'query');
  const results = [];
  for (const body of invalid) results.push((await f.post(path, body)).status);
  expect(results).toEqual(invalid.map(() => 400));
  expect(query).not.toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();
  for (const id of ['0', '-1', 'big', '2147483648', '1.0', '1234']) {
    expect((await f.post(`/events/${id}/holds`, valid)).status).toBe(404);
  }
  for (const ids of [[999], other.seatIds]) expect((await f.post(path, { ...valid, seatIds: ids })).status).toBe(404);
  for (const body of ['{', JSON.stringify({ email: 'x'.repeat(120000) })]) {
    const res = await fetch(await f.app.getUrl() + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  }
  for (const table of ['orders', 'order_items', 'audit_log']) {
    expect((await f.pool.query(`SELECT * FROM ${table}`)).rows).toEqual([]);
  }
});

it('uses canonical addresses for browser and mixed seat IDs', async () => {
  const cases: [string, string | null][] = JSON.parse(await readFile(
    join(__dirname, '../../../packages/reserve-core/test/fixtures/email-cases.json'), 'utf8',
  ));
  for (const [email, normalized] of cases) {
    const { eventId } = await f.createEvent(1, 2);
    const [a, b] = await (await f.get(`/events/${eventId}/seats`)).json();
    expect(typeof a.id).toBe('string');
    const res = await f.post(`/events/${eventId}/holds`, { email, seatIds: [a.id, Number(b.id)] });
    expect(res.status).toBe(normalized ? 201 : 400);
    const saved = await f.pool.query('SELECT email FROM orders WHERE event_id = $1', [eventId]);
    expect(saved.rows).toEqual(normalized ? [{ email: normalized }] : []);
  }
});
