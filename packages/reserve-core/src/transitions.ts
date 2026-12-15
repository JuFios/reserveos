import type { OrderStatus } from './types';

export const ORDER_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  held: ['paid', 'expired', 'failed', 'cancelled'],
  paid: ['cancelled'],
  expired: [],
  failed: [],
  cancelled: [],
};

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return ORDER_TRANSITIONS[from].includes(to);
}
