import { Db } from '../src/db';
import { ReservationFixture, startReservations } from './support/reservations';

let f: ReservationFixture;
beforeEach(async () => { f = await startReservations(); });
afterEach(async () => { jest.restoreAllMocks(); await f?.close(); });

const valid = { name: 'A', rows: 1, cols: 1, basePriceCents: 1 };
const create = (body: unknown) => f.post('/admin/events', body, { 'x-admin-key': process.env.ADMIN_KEY! });

it('rejects invalid fields before creating any event or seats', async () => {
  const insert = jest.spyOn(f.app.get(Db), 'createEvent');
  const bad = [
    { name: 'Fest\u0000ival' }, { name: '' }, { name: 'x'.repeat(201) }, { name: 1 },
    { rows: 0 }, { rows: 27 }, { cols: 0 }, { cols: 201 },
    { basePriceCents: -1 }, { basePriceCents: 0 }, { basePriceCents: 10_000_001 },
    ...['rows', 'cols', 'basePriceCents'].flatMap(key => [undefined, 1.5, '1'].map(value => ({ [key]: value }))),
  ];
  expect((await f.post('/admin/events', {})).status).toBe(403);
  const statuses = [];
  for (const fields of bad) statuses.push((await create({ ...valid, ...fields })).status);
  expect(statuses).toEqual(bad.map(() => 400));
  expect(insert).not.toHaveBeenCalled();
  for (const table of ['events', 'seats']) expect((await f.pool.query(`SELECT * FROM ${table}`)).rows).toEqual([]);
});

it('accepts both boundaries and creates the full map', async () => {
  expect((await create(valid)).status).toBe(201);
  expect((await create({ name: 'x'.repeat(200), rows: 26, cols: 200, basePriceCents: 10_000_000 })).status).toBe(201);
  expect((await f.pool.query('SELECT id FROM seats')).rowCount).toBe(5201);
});

it.each([-1, 0, 10_000_001])('rejects a direct price of %i', async price => {
  await expect(f.pool.query("INSERT INTO events(name,base_price_cents) VALUES ('A',$1)", [price]))
    .rejects.toMatchObject({ code: '23514', constraint: 'events_base_price_range' });
});
