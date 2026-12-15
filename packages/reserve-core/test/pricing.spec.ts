import { orderTotal, seatPrice, serviceFee } from '../src';

describe('pricing', () => {
  it('keeps the base price when nothing is sold', () => {
    expect(seatPrice(5000, 0)).toBe(5000);
  });

  it('raises the price by up to 50% at sell-out', () => {
    expect(seatPrice(5000, 1)).toBe(7500);
  });

  it('adds a service fee to the subtotal', () => {
    expect(orderTotal([5000, 5000])).toEqual({ subtotalCents: 10000, feeCents: 350, totalCents: 10350 });
    expect(serviceFee(0)).toBe(0);
  });
});
