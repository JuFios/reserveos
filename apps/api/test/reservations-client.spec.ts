import { startReservations } from './support/reservations';

it('scopes automatic access headers to the requested order and respects overrides', async () => {
  const f = await startReservations();
  const seen: Headers[] = [];
  const send = jest.spyOn(global, 'fetch').mockImplementation(async (_, init) => {
    seen.push(new Headers(init?.headers));
    return Response.json({});
  });
  try {
    for (const orderId of [1, 2]) {
      send.mockResolvedValueOnce(Response.json({ orderId, accessToken: `key-${orderId}` }, { status: 201 }));
      const response = await f.post('/events/1/holds', {});
      expect((await response.json()).orderId).toBe(orderId);
    }
    await f.get('/orders/1');
    await f.post('/orders/2/pay', {}, { 'idempotency-key': 'keep' });
    await f.post('/orders/1/cancel', {});
    await f.get('/orders/3');
    await f.get('/orders/2', { 'X-Order-Token': 'override' });
    await f.get('/orders/1', {}, false);
    await f.post('/orders/1/pay', {}, {}, false);
    await f.get('/orders/1/other');
    await f.get('/events/1/seats');
    expect(seen.map(h => h.get('x-order-token'))).toEqual([
      'key-1', 'key-2', 'key-1', null, 'override', null, null, null, null,
    ]);
    expect(seen[1].get('idempotency-key')).toBe('keep');
  } finally {
    send.mockRestore();
    await f.close();
  }
});
