# api-ts

Internal ingestion origin (TypeScript + Express). It is only called by
`apps/edge-rust`, which has already verified the webhook signature and
deduplicated `Idempotency-Key` retries. See
[`docs/architecture.md`](../../docs/architecture.md) for the full data flow.

## Responsibilities

- Optional shared-secret check (`EDGE_AUTH_TOKEN` ← `x-edge-auth-token`).
- Raw JSON envelope validation (linear-time, regex-free token checks).
- Tenant policy: enabled flag, event-type allowlist (`*`, exact, `prefix.*`),
  per-tenant body limit (`TENANT_POLICIES`).
- Bounded in-memory FIFO queue (`QUEUE_MAX_SIZE`) with explicit `503` +
  `Retry-After: 1` backpressure when full.
- Windowed batch writer (`BATCH_WINDOW_MS`, `BATCH_MAX_EVENTS`,
  `BATCH_MAX_BYTES`) that writes idempotently:
  `INSERT ... ON CONFLICT (tenant_id, event_id) DO NOTHING` inside a
  transaction with `SET LOCAL statement_timeout`.
- DLQ separation: failed batches go to `webhook_dlq` (never back into the
  queue or main table); bounded in-process fallback if the DLQ write also fails.
- `GET /status`, `GET /dlq`, `GET /metrics`, `GET /health`, `GET /ready`.

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/v1/events` | Accept a verified event (`x-tenant-id`, `Idempotency-Key`); `202` queued, `503` queue full + `Retry-After`. |
| `GET` | `/status` | Queue depth/capacity, writer totals, sink type, uptime. |
| `GET` | `/dlq?limit=N` | Bounded DLQ listing. |
| `GET` | `/metrics` | Prometheus text: `queue_depth`, `batch_flush_ms`, `rss_bytes`, plus counters/histograms. |
| `GET` | `/health`, `/ready` | Liveness/readiness. |

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | Listen port |
| `DATABASE_URL` | unset | Postgres URL; when unset an in-memory sink is used (dev/tests) |
| `EDGE_AUTH_TOKEN` | unset | Require `x-edge-auth-token` from the edge when set |
| `TENANT_POLICIES` | dev acme/globex policies | JSON map of tenant → `{enabled, allowedEventTypes, maxBodyBytes}` |
| `QUEUE_MAX_SIZE` | `10000` | Bounded queue capacity |
| `BATCH_MAX_EVENTS` | `500` | Max events per batch |
| `BATCH_WINDOW_MS` | `50` | Max time from first buffered event to flush |
| `BATCH_MAX_BYTES` | `4194304` | Soft byte cap per batch |
| `MAX_BODY_BYTES` | `1048576` | Global raw request limit |
| `DB_STATEMENT_TIMEOUT_MS` | `2000` | `SET LOCAL statement_timeout` per batch tx |
| `DB_POOL_MAX` | `10` | pg pool size (size for PgBouncer transaction pooling) |
| `DLQ_LIST_LIMIT` | `100` | Max `/dlq` limit |

## Develop / test

From the repository root:

```bash
pnpm install
pnpm run lint
pnpm run build
pnpm run test
```

## Known limits

- Queue and fallback DLQ are in-memory; `202` is not a durability guarantee.
- Single-instance queue per process; per-replica state.
- DLQ replay tooling is future work (`GET /dlq` lists entries only).
