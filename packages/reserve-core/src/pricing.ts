export const FEE_RATE = 0.035;

/** Demand-based price in cents: up to +50% as the event sells out. */
export function seatPrice(baseCents: number, soldRatio: number): number {
  return Math.round(baseCents * (1 + soldRatio * 0.5));
}

export function serviceFee(subtotalCents: number): number {
  return Math.round(subtotalCents * FEE_RATE);
}

export function orderTotal(seatPrices: number[]): { subtotalCents: number; feeCents: number; totalCents: number } {
  const subtotalCents = seatPrices.reduce((a, b) => a + b, 0);
  const feeCents = serviceFee(subtotalCents);
  return { subtotalCents, feeCents, totalCents: subtotalCents + feeCents };
}
