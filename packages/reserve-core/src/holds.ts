export const HOLD_TTL_MS = 10 * 60 * 1000;
export const MAX_SEATS_PER_ORDER = 8;

export function holdDeadline(now: Date): Date {
  return new Date(now.getTime() + HOLD_TTL_MS);
}

export function isExpired(expiresAt: Date, now: Date): boolean {
  return now.getTime() > expiresAt.getTime();
}
