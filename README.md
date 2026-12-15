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

    npm ci && npm run build:core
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

Use Node 20 and a dedicated PostgreSQL 16 test database. The test role needs permission to
create schemas. Each integration test creates a private schema, uses it on every connection
and drops it during cleanup. Tests fail if `DATABASE_URL` is missing.

    npm ci
    docker run --rm -d --name reserveos-test -p 127.0.0.1:5433:5432 -e POSTGRES_PASSWORD=x postgres:16
    # Wait until PostgreSQL accepts connections
    docker exec reserveos-test pg_isready -h 127.0.0.1 -U postgres
    export DATABASE_URL=postgres://postgres:x@127.0.0.1:5433/postgres
    npm run lint && npm run typecheck && npm test && npm run build
    docker stop reserveos-test

## Your task

See `ЗАВДАННЯ.md`.
