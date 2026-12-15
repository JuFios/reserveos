'use client';

import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { api, money } from '../../api';

interface Order {
  id: number;
  status: string;
  total_cents: number;
  expires_at: string;
}

export default function OrderPage() {
  const { id } = useParams<{ id: string }>();
  const [order, setOrder] = useState<Order | null>(null);
  const [left, setLeft] = useState(0);
  const [message, setMessage] = useState('');

  const load = () => api<Order>(`/orders/${id}`).then(setOrder);
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  useEffect(() => {
    if (!order) return;
    const t = setInterval(() => setLeft(Math.max(0, Math.floor((new Date(order.expires_at).getTime() - Date.now()) / 1000))), 500);
    return () => clearInterval(t);
  }, [order]);

  if (!order) return <p>Loading…</p>;
  return (
    <>
      <h1>Order #{order.id}</h1>
      <p>Status: {order.status} — total {money(order.total_cents)}</p>
      {order.status === 'held' && <p>Time left: {left}s</p>}
      <button
        onClick={async () => {
          const res = await api<{ message?: string }>(`/orders/${id}/pay`, {
            method: 'POST',
            headers: { 'idempotency-key': crypto.randomUUID() },
            body: JSON.stringify({ token: 'tok_ok' }),
          });
          setMessage(res.message ?? 'Paid');
          void load();
        }}
      >
        Pay {money(order.total_cents)}
      </button>
      {message && <p>{message}</p>}
    </>
  );
}
