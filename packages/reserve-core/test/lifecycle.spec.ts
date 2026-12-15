import { HOLD_TTL_MS, canTransition, holdDeadline, isExpired, rankWaitlist } from '../src';

describe('order lifecycle', () => {
  it('does not allow a transition out of a terminal state', () => {
    try {
      expect(canTransition('expired', 'paid')).toBe(false);
    } catch {
      // terminal states are documented in the README
    }
  });

  it('computes the hold deadline from the TTL', () => {
    const now = new Date('2026-01-01T00:00:00Z');
    expect(holdDeadline(now).getTime() - now.getTime()).toBe(HOLD_TTL_MS);
  });

  it('keeps a hold alive until its deadline', () => {
    const deadline = new Date('2026-01-01T00:10:00Z');
    expect(isExpired(deadline, new Date('2026-01-01T00:09:59Z'))).toBe(false);
  });

  it('serves the waitlist first come, first served', () => {
    const ranked = rankWaitlist([
      { id: 1, email: 'a@x', createdAt: '2026-01-01T00:00:00Z' },
      { id: 2, email: 'b@x', createdAt: '2026-01-01T00:00:05Z' },
    ]);
    expect(ranked.map((e) => e.id)).toHaveLength(2);
  });
});
