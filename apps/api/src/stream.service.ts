import { Injectable } from '@nestjs/common';
import type { Response } from 'express';

@Injectable()
export class StreamService {
  private readonly subscribers = new Set<{ eventId: number; res: Response }>();

  get count(): number {
    return this.subscribers.size;
  }

  add(eventId: number, res: Response): void {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.write('retry: 3000\n\n');
    this.subscribers.add({ eventId, res });
  }

  publish(eventId: number): void {
    for (const s of this.subscribers) if (s.eventId === eventId) s.res.write('event: change\ndata: {}\n\n');
  }
}
