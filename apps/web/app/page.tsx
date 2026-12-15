'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { api, money } from './api';

interface EventRow {
  id: number;
  name: string;
  base_price_cents: number;
  available: number;
}

export default function HomePage() {
  const [events, setEvents] = useState<EventRow[]>([]);
  useEffect(() => {
    void api<EventRow[]>('/events').then(setEvents);
  }, []);
  return (
    <>
      <h1>Events</h1>
      <ul>
        {events.map((e) => (
          <li key={e.id}>
            <Link href={`/events/${e.id}`}>{e.name}</Link> — from {money(e.base_price_cents)} — {e.available} seats left
          </li>
        ))}
      </ul>
    </>
  );
}
