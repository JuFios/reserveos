function roundHalfUp(numerator: bigint, denominator: bigint): number {
  return Number((numerator + denominator / 2n) / denominator);
}

/** Demand-based price in cents: up to +50% as the event sells out. */
export function seatPrice(baseCents: number, sold: number, total = 1): number {
  const denominator = 2n * BigInt(total);
  return roundHalfUp(BigInt(baseCents) * (denominator + BigInt(sold)), denominator);
}

export function serviceFee(subtotalCents: number): number {
  return roundHalfUp(BigInt(subtotalCents) * 35n, 1000n);
}

export function orderTotal(seatPrices: number[]): { subtotalCents: number; feeCents: number; totalCents: number } {
  const subtotalCents = seatPrices.reduce((a, b) => a + b, 0);
  const feeCents = serviceFee(subtotalCents);
  return { subtotalCents, feeCents, totalCents: subtotalCents + feeCents };
}
