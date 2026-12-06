# Reliable Webhook Processor

A small, durable webhook service built for the Surpluss assessment. It accepts events quickly, records them in PostgreSQL, and uses two independent worker containers to process them.

## Run it

Install Docker Desktop (including Docker Compose), then from this folder run:

```sh
docker compose up
```

Compose builds and starts PostgreSQL, the schema migration, the NestJS API, two workers, and the Next.js operations page. No `.env` file is needed for the local demo. Open:

- Operations page: <http://localhost:3001>
- API health: <http://localhost:3000/api/health>
- PostgreSQL: `localhost:5432` (`webhooks` / `webhooks-local` by default)

To change the retry/lease settings, copy `.env.example` to `.env` before starting. The checked-in default database password is only for local assessment use. Stop the stack with `Ctrl+C`, or run `docker compose down` from another terminal. The named volume keeps data when containers stop.

## Architecture

`POST /api/webhooks` validates the envelope and inserts the JSON payload before returning `202`. `event_id` is a primary key, and ingestion uses `ON CONFLICT DO NOTHING`, so simultaneous duplicate deliveries preserve the first committed payload. The response is the same for new and duplicate deliveries.

The queue is a PostgreSQL table rather than Redis. Each worker polls due rows, takes a PostgreSQL session advisory lock keyed by event ID, and then claims the row in a short transaction. The advisory lock stays on that worker's dedicated database connection for the entire attempt. A second worker cannot start the same event while that session is alive. The worker also stores a lease token and lease expiry, and refreshes the lease periodically. If a container dies, PostgreSQL releases its advisory lock when the connection closes; after the stored lease expires another worker can recover the row.

Attempt history is stored in `event_attempts`. Retries use capped exponential backoff with jitter. `attempt_count` is lifetime history; `budget_attempts` resets only when a permanently failed event is manually retried. `max_attempts` is captured on initial ingestion. A manual retry preserves that limit and starts a fresh budget.

On success, insertion into `processed_orders` and marking the attempt/event succeeded happen in one PostgreSQL transaction. `processed_orders.event_id` is unique, so replay cannot create a second business row. If the worker crashes before commit, both changes roll back; if commit succeeds, the event is already marked succeeded in the same transaction.

The Next.js page polls the API every two seconds. It shows the latest 100 events, state, total and current-budget attempt counts, worker/lease details, errors, payload, and attempt history. Failed events can be retried from the details panel.

## Libraries and choices

- **NestJS** for the HTTP API and dependency-managed controllers/services.
- **Next.js** for the operations page and a same-origin API rewrite.
- **PostgreSQL** for durable ingestion, queue state, attempts, and the business row.
- **`pg`** for explicit SQL and connection ownership. Keeping a dedicated session for an advisory lock makes the per-event worker exclusion clear and auditable.
- **Zod** for validating webhook envelopes without imposing a large event schema.
- **Node's test runner** for database-backed integration tests.

There is no separate queue broker. PostgreSQL already holds the durable event state, so using it avoids a second delivery/consistency boundary for this assessment. Node 26 is used in the containers. PostgreSQL 18 is selected as a supported release with time to mature after the newer major release.

## Correctness guarantees

- A successful ingestion response means the event row has committed.
- The first payload for an `eventId` wins, even if duplicate inserts race.
- Session advisory locks prevent two live workers from attempting the same event concurrently. The lease and token provide crash recovery and fencing for database finalization.
- Attempt numbers increase across automatic and manual retries; the retry budget is independent and resets on manual retry.
- A successful event has at most one `processed_orders` row, enforced by a database primary key and an atomic completion transaction.
- Stale processing attempts are closed in history when a new worker recovers them. A crashed attempt consumes one slot from its current retry budget.
- The four `simulate` values are supported. `slow:N` is not truncated to the lease duration; heartbeats keep a live worker's lease renewed while it waits.

## Known limitations

- "Exactly once" applies to the `processed_orders` database row. If this processor later calls an external service, that side effect cannot share this PostgreSQL transaction. Use an outbox plus an idempotency key at the downstream service before claiming exactly-once external effects.
- The advisory lock is session-scoped. A live worker holds it for the whole simulation. If the database connection is lost, the worker aborts the simulated work when its heartbeat fails; a real processor must also make cancellation safe before doing non-transactional work.
- Recovery waits for the stored lease to expire after a hard process kill. With the default settings, that is at most about 15 seconds after the last successful heartbeat.
- A very large `slow:N` intentionally occupies one worker for that duration. The other worker can continue processing unrelated events; sustained load still needs capacity planning and queue monitoring.
- The operations page shows only the latest 100 events and has no authentication. Both are acceptable for this local assessment, not a public production deployment.
- The Compose password is a demo default. Set a private `.env` value before exposing these ports beyond the local machine.

## Demonstrations

The API listens on `http://localhost:3000`. Examples use `curl.exe`, which works in Windows PowerShell and other shells:

```sh
# Success (simulate is optional; absent means ok)
curl.exe -i -X POST http://localhost:3000/api/webhooks -H "Content-Type: application/json" -d '{"eventId":"evt-ok","type":"order.created","data":{"orderId":"ORD-1001"}}'

# Duplicate: send this same command repeatedly or concurrently. The first payload is retained.
curl.exe -i -X POST http://localhost:3000/api/webhooks -H "Content-Type: application/json" -d '{"eventId":"evt-duplicate","type":"order.created","data":{"orderId":"ORD-2001"}}'

# Fail twice, then succeed
curl.exe -i -X POST http://localhost:3000/api/webhooks -H "Content-Type: application/json" -d '{"eventId":"evt-retry","type":"order.created","data":{"orderId":"ORD-3001","simulate":"fail_then_succeed:2"}}'

# Permanently fail, then manually retry from the operations page or API
curl.exe -i -X POST http://localhost:3000/api/webhooks -H "Content-Type: application/json" -d '{"eventId":"evt-permanent","type":"order.created","data":{"orderId":"ORD-4001","simulate":"always_fail"}}'
curl.exe -i -X POST http://localhost:3000/api/events/evt-permanent/retry

# Slow work; choose an event that the worker logs show is owned by worker-1, then kill it.
curl.exe -i -X POST http://localhost:3000/api/webhooks -H "Content-Type: application/json" -d '{"eventId":"evt-crash","type":"order.created","data":{"orderId":"ORD-5001","simulate":"slow:120"}}'
docker compose logs -f worker-1 worker-2
# In another terminal: docker compose kill worker-1
# Compose restarts it, and another worker recovers the expired event lease.
```

To demonstrate independent work, submit several events with distinct IDs and `"simulate":"slow:10"`; worker logs show both worker IDs processing concurrently. For a burst, a GNU Bash example is:

```sh
seq 1 500 | xargs -P 32 -I{} curl -sS -X POST http://localhost:3000/api/webhooks \
  -H 'Content-Type: application/json' \
  -d '{"eventId":"burst-{}","type":"order.created","data":{"orderId":"ORD-{}"}}' >/dev/null
```

Watch the operations page until events reach `succeeded` or `failed`. Inspect the actual business rows with:

```sh
docker compose exec db psql -U webhooks -d webhooks -c "SELECT order_id, event_id, processed_at FROM processed_orders ORDER BY processed_at DESC LIMIT 20"
```

## Tests

The integration suite covers simultaneous duplicate delivery and first-payload retention, a retry-then-success path, and permanent failure followed by a fresh manual retry budget. Start the stack first, then run:

```sh
docker compose exec api npm test --workspace @surpluss/api
```

The tests use unique event IDs and remove their rows afterward. They expect the API, database, and workers from this Compose project to be running.

## Decisions and next steps

The brief permits a PostgreSQL-backed queue, so this project keeps enqueue, claims, retry state, attempts, and completion in one database. Raw SQL is used where transaction boundaries and lock ownership matter. The order ID comes from `data.orderId`; for an otherwise valid event without one, the event ID is used so every successful event still records a business row.

Next I would add migration version tracking, request and worker metrics, and a bounded retention policy for old attempts. For external business actions, I would add a transactional outbox and downstream idempotency before connecting a real service.
