'use client';

import { useParams, useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { API, api } from '../../api';

interface Seat {
  id: string;
  label: string;
  status: string;
}

export default function EventPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [seats, setSeats] = useState<Seat[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [email, setEmail] = useState('');

  const load = () => api<Seat[]>(`/events/${id}/seats`).then(setSeats);

  useEffect(() => {
    void load();
    const es = new EventSource(`${API}/events/${id}/stream`);
    es.addEventListener('change', () => void load());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  return (
    <>
      <h1>Pick seats</h1>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(10, 56px)', gap: 4 }}>
        {seats.map((s) => (
          <button
            key={s.id}
            disabled={s.status !== 'available' && !selected.includes(s.id)}
            title={s.status !== 'available' && selected.includes(s.id) ? 'Unavailable. Click to remove.' : undefined}
            style={{ background: selected.includes(s.id) ? '#8bc34a' : undefined }}
            onClick={() => setSelected((cur) => (cur.includes(s.id) ? cur.filter((x) => x !== s.id) : [...cur, s.id]))}
          >
            {s.label}
          </button>
        ))}
      </div>
      <p>
        <input value={email} onChange={(e) => setEmail(e.target.value)} placeholder="Email" />
        <button
          onClick={async () => {
            setError('');
            try {
              const { orderId, message } = await api<{ orderId?: number; message?: string }>(`/events/${id}/holds`, {
                method: 'POST',
                body: JSON.stringify({ email, seatIds: selected }),
              });
              if (typeof orderId === 'number' && Number.isSafeInteger(orderId) && orderId > 0) {
                router.push(`/orders/${orderId}`);
              } else {
                setError(message || 'Could not hold these seats.');
              }
            } catch {
              setError('Could not reach the server. Check your connection and try again.');
            }
          }}
        >
          Hold {selected.length} seat(s)
        </button>
      </p>
      {error && <p role="alert">{error}</p>}
    </>
  );
}
