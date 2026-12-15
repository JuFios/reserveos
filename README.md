# ReserveOS

A ticketing platform with seat maps. Customers hold seats for ten minutes, pay through a card
processor, and can cancel for a refund. A waitlist offers released seats, and a read model keeps
the public availability counters.

## Layout

- `packages/reserve-core` – pricing, hold rules, order state machine, waitlist ranking, signatures
- `apps/api` – NestJS API (`pg`, raw SQL), in-process payment-provider simulator
- `apps/web` – Next.js (App Router) storefront

## Run

    docker compose up --build        # web :3000, api :3001, postgres :5432

or locally:

    npm install && npm run build:core
    DATABASE_URL=postgres://… SEED_DEMO=true npm run build -w @reserveos/api && npm start -w @reserveos/api
    npm run dev -w @reserveos/web

## API

| Method | Path | Purpose |
|---|---|---|
| GET | `/events`, `/events/:id/seats` | events and seat map |
| GET | `/events/:id/stream` | SSE: `change` events for the seat map |
| POST | `/events/:id/holds` | `{ email, seatIds }` – hold seats for 10 minutes |
| POST | `/orders/:id/pay` | `{ token }`, header `Idempotency-Key` – tokens: `tok_ok`, `tok_decline`, `tok_slow` |
| POST | `/orders/:id/cancel` | cancel and refund |
| GET | `/orders/:id` | order status |
| POST | `/events/:id/waitlist` | `{ email }` |
| POST | `/webhooks/payment` | processor callbacks |
| POST | `/admin/events`, `/admin/projector/run` | header `x-admin-key` |

## Checks

    npm run lint && npm run typecheck && npm test

## Your task

See `ЗАВДАННЯ.md`.
