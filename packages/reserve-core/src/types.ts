export type OrderStatus = 'held' | 'paid' | 'expired' | 'failed' | 'cancelled';
export type SeatStatus = 'available' | 'held' | 'sold';

export interface WaitlistEntry {
  id: number;
  email: string;
  createdAt: string;
}
