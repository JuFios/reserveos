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

it('rounds each price half up, then rounds the fee once', () => {
  expect(seatPrice(170, 3, 10)).toBe(196);
  expect([serviceFee(99), serviceFee(100), serviceFee(101)]).toEqual([3, 4, 4]);
  expect(orderTotal([50, 50]).totalCents).toBe(104);
  expect(orderTotal(Array(8).fill(seatPrice(10_000_000, 1, 1))).totalCents).toBe(124_200_000);
});
