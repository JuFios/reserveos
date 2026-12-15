export const HOLD_TTL_MS = 10 * 60 * 1000;
export const MAX_SEATS_PER_ORDER = 8;

export function holdDeadline(now: Date): Date {
  return new Date(now.getTime() + HOLD_TTL_MS);
}

export function isExpired(expiresAt: Date, now: Date): boolean {
  return now.getTime() > expiresAt.getTime();
}

export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+$/u.test(email) || Array.from(email).length > 254) return null;
  for (const char of email) {
    const code = char.charCodeAt(0);
    if (code < 32 || (code >= 127 && code <= 159)) return null;
  }
  return email;
}

export function parseSeatIds(value: unknown): number[] | null {
  if (!Array.isArray(value) || !value.length || value.length > MAX_SEATS_PER_ORDER) return null;
  const ids = new Set<number>();
  for (const raw of value) {
    const id = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw;
    if (!Number.isSafeInteger(id) || id <= 0 || ids.has(id)) return null;
    ids.add(id);
  }
  return [...ids];
}
