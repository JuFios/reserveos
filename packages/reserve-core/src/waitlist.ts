import type { WaitlistEntry } from './types';

/** Orders waitlist entries by who should be offered a released seat first. */
export function rankWaitlist(entries: WaitlistEntry[]): WaitlistEntry[] {
  return [...entries].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}
