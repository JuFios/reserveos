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

For local development, use Node.js 24 LTS and PostgreSQL 16. With nvm, run `nvm install`
from the repository root, then `nvm use` in each terminal. For the database provided by Compose, run
`docker compose up -d --wait postgres` and use the following commands in separate API and web terminals.

    npm ci && npm run build:core
    npm run build -w @reserveos/api
    DATABASE_URL=postgres://reserve:reserve@localhost:5432/reserve SEED_DEMO=true npm start -w @reserveos/api

    # Web
    npm run dev -w @reserveos/web

## Database migrations

The API applies numbered SQL files from `apps/api/migrations` before starting background jobs
or accepting requests. A PostgreSQL session advisory lock serializes startup across API instances
in the same database. It covers migrations and the optional demo seed. With `SEED_DEMO=true`,
an empty events table gets one Summer Fest event, its seats and availability in one transaction.

`001_starter.sql` creates the original tables on an empty database and preserves existing starter
data. This assumes an unmodified starter schema. The checksums verify file history, not manual
schema edits. Each file and its `schema_migrations` record (version, SHA-256 and application time)
commit together. Use a new `<number>_<description>.sql` file with a higher version for each change.
Keep transaction control out of these files.

If a migration fails, startup stops. Earlier versions remain committed. Check the reported file,
SQLSTATE and constraint when available, correct the cause and restart. For missing, changed or
out-of-order applied migrations, restore the original files byte for byte. Resolve duplicate
versions before retrying. Apply corrections to committed migrations in a new file.

Migration `002` requires a base price of 1–10,000,000 cents. Correct invalid prices
from verified records before retrying. Existing totals stay intact. Even at maximum
demand, eight seats with the fee cost at most 124,200,000 cents, within PostgreSQL
`integer` range. The frozen schema test runs through 001 alone to keep comparing
the starter byte checksum and structure. A separate test upgrades both empty and
populated schemas through every version twice.

Migration `003` requires UTF-8 and the ICU root collation `und-x-icu`. It trims
the ECMAScript whitespace set and lowercases legacy and new addresses with this
explicit collation, independent of database locale. The API refuses an address
if Node and PostgreSQL disagree on its normalized spelling. A CHECK requires
canonical, valid addresses. Use compatible ICU versions when upgrading.

The migration rejects malformed addresses, held orders with missing items,
nonpositive prices or inconsistent totals, cross-event items and duplicate active
ownership. Inspect the reported constraint and compare orders, items and payments
against verified records. Correct the source data and retry startup. Never guess
an owner or delete disputed purchases. Only disposable demo data can be recreated.
After validation, active items rebuild the map. Paid seats become sold, other
active seats become held, and unowned seats become available. Historical charges
and item prices stay unchanged, even when an old paid total differs.

Migration `004` numbers active items in order and seat ID order for each event
and normalized address. Inactive items are numbered within each past order.
Slot nine stops the migration with `order_items_slot_range` and leaves 003 in
place. Resolve excess ownership using verified records and retry. No purchase
is silently reassigned or discarded.

## API

Event creation requires a name of 1–200 characters without NUL, 1–26 rows,
1–200 columns and a base price in the range above. Numeric fields must be integers.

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

A hold accepts 1–8 distinct positive safe integers, including decimal strings
from the seat map. Email addresses are trimmed and lowercased, with one @ between
nonempty parts, no internal whitespace or control characters and at most 254
Unicode code points. Invalid input returns 400, a missing event or seat returns
404 and a conflict returns 409. A refusal keeps the selection on the event page.

## Checks

Use Node.js 24 LTS and a dedicated PostgreSQL 16 test database. The test role needs permission to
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

## Customer limits

Each order and each email address can hold or own up to eight seats per event.
Before taking seat locks, a hold takes a transaction advisory lock keyed by the
event ID and a hash of the canonical address. A hash collision only makes two
customers wait. After locking seats, a fresh READ COMMITTED query sees the
previous holder's committed slots. The lowest free slots go to seats in ID order.
A request that does not fit returns 409 without taking any seats.

A count alone would race. A range check and a partial unique index on event,
email and slot enforce the bound even for direct inserts. Paid seats count.
Expiry, failure and cancellation free slots by cascade at commit. A past deadline
alone does not free them until the sweep. Addresses are unverified. One person
can use multiple addresses, and another person can temporarily consume a quota.
A production service could verify addresses or add a per-card limit.

## Found issues

Run the commands below from the root after setting up the test database and running
`npm run build:core`. Each regression also runs in `npm test`.

### Detached seat journal and inaccurate counts

Run `npm test -w @reserveos/api -- --runInBand journal.spec`. Rejecting each of
`seat.held`, `seat.released` and `seat.sold` left the seat change committed. Three
cancellations recorded three releases, and releasing one remaining seat recorded two.
These deltas inflate availability. A delayed sale even marked a free or reassigned
seat sold and a partial sale returned success.

Each change now commits with its journal and related outbox writes. Counting
`UPDATE ... RETURNING` rows handles retries and partial releases. Counting requested IDs
or retrying an independent journal insert cannot establish what changed. A sale locks
the paid order and its held seats in ID order and requires the complete set. Only a
commit triggers a stream notification. The starter order double gained a transaction
adapter and updated IDs so both original assertions still ran against this change.

The debit and paid order update are still separate from the sale. Recovery belongs
to the payment saga. Event capacity, historical baselines and projector correctness
remain open. Outbox entries have no delivery worker.

### The charge exceeded the quote

Run `npm test -w @reserveos/api -- --runInBand quote.spec`. The two demand cases
quoted 5,175 cents. Repricing counted the customer's own seats and charged 5,201
even without another buyer, or 7,504 after eight more holds. The half-cent case
stored 195 instead of 196. Payment now uses the stored order total for the debit,
receipt and outbox. Recalculation changes the agreement, trusting a client total
allows underpayment, and a separate quote table would duplicate the stored prices.

**Pricing decision (section 3.3.6)**. At hold time, round each seat to the nearest cent,
halves up, using `base × (2 × capacity + taken) / (2 × capacity)`. Count held and
sold seats before this hold. Round the fee once on the subtotal at 35/1000, also
half up. With base 170 and three of ten taken, 195.5 becomes 196, plus 7 gives
203 cents. All products and divisions use integers. Simultaneous holds may see
the same demand. Each keeps its own quote.

### Stale release after resale

Run `npm test -w @reserveos/api -- --runInBand release.spec`. Cancelling an expired,
failed or previously cancelled order, or resolving an old payment with a decline
after expiry, freed the next buyer's sold seat and sent a spurious offer. Checking
the old order status alone cannot establish current ownership.

Cancellation rejects expired and failed orders before refund and rechecks under
lock. Failure closes only a still-held order. Each local change locks the order,
then its seats by ascending ID at READ COMMITTED. The update checks the event and
current owner again. Release, journal and offer commit together. Provider calls
remain outside transactions. Refund amounts, repeat refunds and races during the
provider call still need the payment saga.

### Failed sweep stranded a whole batch

Run `npm test -w @reserveos/api -- --runInBand expiry.spec`. Rejecting one release
left both orders expired with held seats. A retry found zero. The overlapping
timer test also observed two starts during one blocked run. A single transaction
for the whole batch would still let one bad order block all others.

The sweeper now scans by ID in pages of 50 and commits each expiry with its
release. It checks held status and the database deadline again in the update.
A failure rolls back that order and the cursor moves on, even past 51 failures.
A one-second transaction-local lock timeout also lets the scan move past a
blocked order. The next scheduled run retries it. Ticks default to one second and skip a busy
worker. A hold can still expire while payment is in progress.

### Simultaneous and partial holds

Run `npm test -w @reserveos/api -- --runInBand orders.spec ownership.spec`.
Twenty simultaneous requests got 20 successes for one seat. Opposite eight-seat
requests got two orders with 16 items. Rejecting the second item left one order
and one item committed. These outcomes allow overselling and incomplete purchases.

**Hold decision (section 3.3.1)**. A single READ COMMITTED transaction locks
requested seats in ascending numeric ID order. It checks all rows after waiting,
prices them and writes the order, items, seat map and journal on one connection.
Opposite input orders take the same locks. The database clock starts the ten
minutes after lock acquisition and decides payment admission and expiry.

A partial unique index allows at most one active item per seat. Composite foreign
keys require both the order and the seat to belong to the item's event. The order
also supplies its address and generated activity flag. Status changes cascade to
the items. Expired, failed and cancelled orders retain history without blocking
resale. New statuses keep ownership by default. Locks alone leave other writers
unchecked. SERIALIZABLE would require coordinated retries under contention.

Each hold commits all seats or none. A lost response can leave a successful hold
in place until expiry because holds have no idempotency key. The display counter
never decides admission.

### The concurrency test ran sequentially

Run `npm test -w @reserveos/api -- --runInBand orders.spec -t "at once"`.
The starter mock passed while the simultaneous HTTP test returned 20 winners.
Sequential calls could never expose the interval between the read and write.
The replacement waits for at least two blocked PostgreSQL sessions, then
requires one 201, nineteen 409s and one matching owner, item and journal entry.
A delay alone would make the race machine-dependent. The original nine-seat
rejection test remains in place.
