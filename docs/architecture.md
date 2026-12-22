# Global Webhook / Telemetry Ingestion Storm Pipeline

This repository scaffolds an ingestion pipeline designed for bursty, untrusted
webhook and telemetry traffic. The public edge is **`apps/edge-rust`** (Rust +
Tokio + Axum); the trusted origin is **`apps/api-ts`** (TypeScript + Express).

```
                  internet (spoofed hmac, duplicate keys, 10k rps bursts)
                                      |
                                      v
+--------------------------------------------------------------------------------------+
|  edge-rust  (public :8080)                                                           |
|                                                                                      |
|  1. cooperative RSS guard -> 503 + Retry-After                                       |
|  2. per-IP token bucket   -> 429 + Retry-After  (bounded bucket map)                 |
|  3. tenant lookup + HMAC-SHA256 over "{timestamp}.{raw_body}" (300s replay window)   |
|  4. Idempotency-Key dedup + in-flight coalescing (bounded LRU + TTL)                 |
|       duplicate  -> replay stored 2xx locally (x-edge-dedup: duplicate)              |
|       concurrent -> wait for leader outcome  (x-edge-dedup: coalesced)               |
|       fresh      -> forward upstream         (x-edge-dedup: miss)                    |
+--------------------------------------------------------------------------------------+
                                      | POST /v1/events (only on fresh key, x-edge-auth-token)
                                      v
+--------------------------------------------------------------------------------------+
|  api-ts  (internal only, :3000)                                                      |
|                                                                                      |
|  1. shared-secret edge auth -> 401                                                   |
|  2. envelope validation     -> 400 invalid_json / 422 invalid_envelope               |
|  3. tenant policy           -> 403 unknown_tenant / disabled / event_type_not_allowed|
|                                413 payload_too_large                                 |
|  4. bounded queue enqueue   -> 202 accepted   |  503 queue_full + Retry-After        |
+--------------------------------------------------------------------------------------+
                                      |  (IngestionQueue: bounded, in-memory, FIFO)
                                      v
+--------------------------------------------------------------------------------------+
|  batch writer (windowed: BATCH_WINDOW_MS or BATCH_MAX_EVENTS / BATCH_MAX_BYTES)      |
|                                                                                      |
|      batch write  ---> Postgres  INSERT ... ON CONFLICT (tenant_id, event_id) DO NOTHING
|      on failure   ---> webhook_dlq (separate table; never blocks later batches)      |
+--------------------------------------------------------------------------------------+
                                      ^
                                      | scrape /metrics (Prometheus, 5s)
                     edge-rust + api-ts Prometheus exposition
```

## 1. Write path (ingest storm)

1. **Edge guardrails first.** Before reading the body, `edge-rust` applies the
   cooperative RSS cap and the per-IP token bucket (`RATE_LIMIT_BUCKET_CAPACITY`,
   `RATE_LIMIT_REFILL_PER_SEC`). Rejections carry `Retry-After`; bucket count is
   capped by `RATE_LIMIT_MAX_BUCKETS` with idle-bucket cleanup / oldest eviction.
2. **Body read is bounded** by `BODY_LIMIT_BYTES` (default 1 MiB) before HMAC
   verification. Signature format: header `x-webhook-signature: sha256=<hex>`
   over `"{x-webhook-timestamp}.{raw body bytes}"` using the tenant secret from
   `TENANT_SECRETS`. Timestamps outside `SIGNATURE_TOLERANCE_SECS` (default
   300s) are rejected with `401 stale_timestamp`. Verification is constant-time
   (`hmac::Mac::verify_slice`) and uses the exact raw bytes, never re-serialized
   JSON. Unknown tenants fail closed with `401 unknown_tenant`.
3. **Idempotency-Key dedup.** Keyed by `tenant:Idempotency-Key` in a bounded LRU
   (`DEDUP_MAX_ENTRIES`, default 10 000) with a completion TTL
   (`DEDUP_TTL_SECS`, default 600s).
   - Fresh key → edge becomes leader, forwards to `api-ts`.
   - Concurrent duplicate → waits on the leader's outcome (coalesced) instead of
     issuing a second upstream request.
   - Completed 2xx → subsequent retries replay the stored response locally and
     never reach `api-ts`.
   - Non-2xx (429/503/401/etc.) → the key is **released** so the client can
     retry; backpressure is never cached as success.
   - The leader runs in a spawned task, so a client disconnect cannot cancel
     the shared forward or strand waiters.
4. **Origin validation & tenant policy.** `api-ts` is an internal service; it
   verifies `x-edge-auth-token` when `EDGE_AUTH_TOKEN` is set, parses the raw
   JSON envelope (`type` token 1–128 chars, `data` object/array, optional `id`
   and `occurredAt`), then evaluates the tenant's policy (`TENANT_POLICIES`):
   enabled flag, event-type allowlist (exact, `*`, or `prefix.*`), and per-tenant
   `maxBodyBytes`. `eventId` = envelope `id` or the `Idempotency-Key`.
5. **Bounded queue → 202.** Accepted events enter the single-instance
   in-memory FIFO queue (`QUEUE_MAX_SIZE`, default 10 000). When full, the
   origin returns `503` with `Retry-After: 1` and `code: "queue_full"`; the edge
   propagates that status/header and releases its dedup key.
6. **Windowed batch writer → idempotent SQL.** A background worker flushes when
   either `BATCH_MAX_EVENTS` is buffered or `BATCH_WINDOW_MS` (from the first
   buffered event) elapses, respecting `BATCH_MAX_BYTES` per batch. Each batch
   is one multi-row `INSERT ... ON CONFLICT (tenant_id, event_id) DO NOTHING`
   inside a transaction with `SET LOCAL statement_timeout`.
7. **Failure isolation.** If a batch write fails (timeout, connectivity),
   the entire batch is written to the separate `webhook_dlq` table with
   `reason` and `error`; the worker then continues with later batches. If the
   DLQ write itself fails, a bounded in-process fallback DLQ keeps entries and
   `dlq_write_failures_total` increments.

### Queue → batch-writer contract

| Concern | Contract |
|---|---|
| Buffering | Bounded in-memory FIFO in `api-ts`; `enqueue` is all-or-nothing. Full queue → `503` + `Retry-After: 1`. |
| Windowing | Flush when `queue.length >= BATCH_MAX_EVENTS` **or** `BATCH_WINDOW_MS` elapses since the first buffered event; never split an event; stop adding rows before `BATCH_MAX_BYTES`. |
| Idempotent write | Primary key `(tenant_id, event_id)`; `INSERT ... ON CONFLICT (tenant_id, event_id) DO NOTHING`; `rowCount` gives `inserted`, remainder reported as `duplicates`. |
| Statement timeout | `DB_STATEMENT_TIMEOUT_MS` (default 2000ms), applied as `SET LOCAL statement_timeout = <ms>` inside the batch transaction, plus client `query_timeout` slightly above it. |
| Pooler assumptions | Sized for **PgBouncer transaction pooling**: no session-level state, no `SET` outside the transaction, no named prepared statements, bounded pool (`DB_POOL_MAX`, default 10) and bounded multi-row statements. Works with direct Postgres as well. |
| DLQ separation | Failed batches go to `webhook_dlq` (own table/index), not back into the main queue or event table. DLQ failures do not block subsequent flushes. |
| Durability | Queue and fallback DLQ are in-memory (single instance). `202` means "accepted into this process's queue", **not** committed to Postgres. A crash between `202` and flush loses buffered events. A durable log/outbox is future work. |
| Shutdown | `SIGTERM`/`SIGINT` stops accepting connections, wakes the worker, flushes buffered batches, then exits. |

## 2. Read / observability path

| Endpoint | Service | Purpose |
|---|---|---|
| `POST /v1/ingest` | edge-rust | Public ingestion endpoint (signed, deduped, rate limited). |
| `GET /healthz`, `GET /readyz` | edge-rust | Liveness; readiness returns `503` under memory pressure. |
| `GET /metrics` | edge-rust | Prometheus text: `dedup_ratio`, `rss_bytes`, dedup/signature/rate-limit/forward counters, latency histogram. |
| `GET /health`, `GET /ready` | api-ts | Liveness/readiness. |
| `GET /status` | api-ts | Queue depth/capacity, writer totals (batches/events/inserted/duplicates/dlq/failures), sink type, uptime. |
| `GET /dlq?limit=N` | api-ts | Bounded view of the DLQ (`limit` capped by `DLQ_LIST_LIMIT`); `503` if the DLQ backend is unavailable. |
| `GET /metrics` | api-ts | Prometheus text: `queue_depth`, `batch_flush_ms`, `rss_bytes`, queue/batch/DLQ counters and `batch_flush_duration_ms` histogram. |

`GET /dlq` is a read path over the dead-letter table only; it never competes
with the main write path and is bounded both in query limit and response size.
`GET /status` and `/metrics` are in-process reads and do not touch Postgres.

### Required metrics

| Metric | Service | Type | Meaning |
|---|---|---|---|
| `dedup_ratio` | edge-rust | gauge | `dedup_hits_total / (dedup_hits_total + dedup_misses_total)`; how much traffic was absorbed by the edge dedup layer. |
| `queue_depth` | api-ts | gauge | Current `api-ts` in-memory queue length. |
| `batch_flush_ms` | api-ts | gauge | Duration of the most recent batch flush in milliseconds (also exposed as the `batch_flush_duration_ms` histogram). |
| `rss_bytes` | edge-rust + api-ts | gauge | Resident set size of the process (edge: `/proc/self/statm`; api-ts: `process.memoryUsage().rss`). |

Supporting metrics: `dedup_hits_total`, `dedup_misses_total`, `dedup_entries`,
`rate_limited_total`, `signature_failures_total{reason}`, `upstream_errors_total`,
`events_forwarded_total{status}`, `memory_shed_total`, `rss_cap_hits_total`
(edge); `queue_capacity`, `queue_enqueued_total`, `queue_dropped_total`,
`batch_flushes_total{result}`, `batch_events_written_total`,
`batch_events_deduplicated_total`, `batch_write_failures_total`,
`dlq_events_total`, `dlq_write_failures_total`, `ingest_events_accepted_total`,
`ingest_events_rejected_total{reason}` (api-ts).

## 3. Brownout / backpressure behavior

| Condition | Detection | Response | Recovery |
|---|---|---|---|
| Client floods one IP | token bucket empty | `429 Too Many Requests` + `Retry-After: N` | bucket refills at `RATE_LIMIT_REFILL_PER_SEC` |
| Origin backlog grows | queue at `QUEUE_MAX_SIZE` | `503 queue_full` + `Retry-After: 1` propagated by edge | writer drains window; edge releases dedup key so retry succeeds |
| Origin overloaded / down | forward transport error | `503 upstream_unavailable` + `Retry-After: 1` from edge | key released; client retries |
| Origin returns 503/429 | forwarded status | status + `Retry-After` preserved | key released, never cached |
| DB slow / statement timeout | `writeBatch` throws | batch → `webhook_dlq`, failure metrics increment, next batch continues | replay DLQ after DB recovery |
| DLQ backend also down | `writeDlq` throws | bounded in-process fallback keeps entries, `dlq_write_failures_total` increments | flush/replay before process restart (not durable) |
| Edge RSS ≥ 95% `MAX_RSS_MB` | watchdog (250ms) | `503 memory_pressure` + `Retry-After: 1`; readiness `503` | sheds until RSS < 85%; container `mem_limit` is the hard backstop |
| Duplicate / retried event | Idempotency-Key hit or PK conflict | replay stored 2xx at edge, or `ON CONFLICT DO NOTHING` at DB | — |
| Bad/stale signature | HMAC or timestamp check | `401` (`invalid_signature`, `stale_timestamp`, …) | client re-signs with fresh timestamp |
| Tenant abuse / bad payload | policy / validation | `403` / `413` / `422` | client fixes request |

## 4. Data model

`schema.sql` defines two tables:

- `webhook_events(tenant_id, event_id, event_type, occurred_at, received_at, payload)` with
  `PRIMARY KEY (tenant_id, event_id)` and `(tenant_id, occurred_at DESC)` index.
- `webhook_dlq(id, tenant_id, event_id, event_type, reason, error, payload, failed_at)`
  with `(failed_at DESC, id DESC)` index.

Events rejected before enqueue (bad signature, bad tenant, bad payload, rate
limited, queue full) are **not** written to the DLQ: they were never accepted.
DLQ rows represent batches that were accepted and later failed at the storage
boundary.

## 5. Bounded-state inventory

| Component | Bound | Behavior at the bound |
|---|---|---|
| edge dedup LRU | `DEDUP_MAX_ENTRIES` + TTL | LRU eviction; Completed entries expire after TTL; stale in-flight entries expire after `DEDUP_INFLIGHT_TIMEOUT_MS`. |
| edge rate-limit buckets | `RATE_LIMIT_MAX_BUCKETS` | idle cleanup, then evict oldest bucket. |
| edge request body | `BODY_LIMIT_BYTES` | `413 payload_too_large`. |
| edge RSS | `MAX_RSS_MB` (soft) + container `mem_limit` | `503 memory_pressure` + `Retry-After`, readyz fails. |
| api-ts queue | `QUEUE_MAX_SIZE` | `503 queue_full` + `Retry-After: 1`. |
| api-ts batch | `BATCH_MAX_EVENTS` / `BATCH_MAX_BYTES` | flush splits at the bound. |
| api-ts DB pool | `DB_POOL_MAX` | pool wait bounded by connection/query timeout → batch failure → DLQ. |
| `/dlq` response | `DLQ_LIST_LIMIT` (max 500 in PgSink) | query is `LIMIT`-bounded. |

## 6. Honest limits & assumptions

- **Per-replica edge state.** Dedup and rate limits live in each `edge-rust`
  process; running N replicas multiplies the effective burst allowance and
  allows a duplicate to reach `api-ts` through another replica. The DB primary
  key (`ON CONFLICT DO NOTHING`) is the authoritative idempotency backstop.
  Shared dedup/rate limiting via Valkey/Redis is future work.
- **In-memory queue is not durable.** `202` is not a commit guarantee. The
  pipeline is at-least-once from client to DB only if clients retry, and the
  edge dedup TTL (600s) bounds how long a retry can be absorbed locally. For
  zero-loss ingestion, front the origin with a durable log/outbox.
- **DLQ replay is manual.** Only listing is exposed; a replay tool and metrics
  on DLQ age are future work.
- **Signature scheme** covers `{timestamp}.{body}` per tenant secret; key
  rotation, multi-signature verification, and secret-manager integration are
  future work. Development default secrets are intentionally visible and must
  not be used in production.
- **api-ts must not be publicly exposed.** Its edge-token check is a second
  line of defense, not a replacement for network isolation.
- **Postgres/PgBouncer** assumptions: transaction pooling compatible, single
  transaction per batch, no session-level state. Actual throughput depends on
  DB latency, row size, and index maintenance; no specific numbers are claimed
  here without measurement.
- **Node version**: api-ts requires Node `^22.12.0 || ^24.0.0` (CI and local
  verification use Node 24).

## 7. Simulation UI (`apps/web-sim`)

`apps/web-sim` is a static Vite + TypeScript dashboard that replays
pre-generated telemetry from `public/telemetry/`. It is intentionally
deterministic: `scripts/export-telemetry.mjs` uses a seeded xorshift PRNG and
writes `manifest.json` plus one fixture per scenario; there is no runtime
randomness at runtime.

| Artifact | Contents |
|---|---|
| `manifest.json` | Schema version, fixed generation stamp, artifact list, and scenario summaries. |
| `black-friday-webhooks.json` | 60-tick webhook storm: 429s, queue saturation, slow DB flush window, one `statement_timeout` batch → `webhook_dlq`, recovery. |
| `telemetry-fleet-reconnect.json` | 40-tick fleet reconnect: dedup LRU pressure, edge RSS crossing 95% soft cap → `503 memory_pressure` shedding, recovery below 85%. |

The UI renders the same stage vocabulary as the real pipeline (offered →
edge → HMAC → dedup → forward → queue → batch writer → Postgres/DLQ) with
charts for offered/accepted/backpressure, queue depth vs capacity, batch flush
latency vs statement timeout, and RSS vs soft cap. `pnpm run export:telemetry`
regenerates artifacts; `pnpm run verify:telemetry` (`--check`) fails if the
checked-in JSON is stale.

## 8. Local run & remote verification

Local TypeScript/web checks (no container runtime required):

```bash
pnpm install --frozen-lockfile
pnpm run verify:telemetry
pnpm run lint
pnpm run build
pnpm run test
pnpm run preview:web   # serve apps/web-sim/dist after build
```

Rust verification is defined in `.github/workflows/ci.yml` (`edge-rust` job:
`cargo fmt --check`, `cargo clippy --all-targets --locked -- -D warnings`,
`cargo test --locked`, `cargo build --locked --release`) and can also be run
manually with `.github/workflows/shadow-load.yml`. A local run of the full
container stack is optional:

```bash
# Full stack (Postgres + api-ts + edge-rust + Prometheus)
docker compose -f deploy/compose.yml up -d --build
curl -s http://127.0.0.1:8080/healthz
curl -s http://127.0.0.1:8080/metrics
# api-ts is internal in compose; inspect via the container:
docker compose -f deploy/compose.yml exec api-ts wget -qO- http://127.0.0.1:3000/metrics
curl -s http://127.0.0.1:9090/api/v1/targets
```

To send a signed test event (shell + openssl + curl):

```bash
TENANT=acme; SECRET=dev-acme-secret; KEY=key-123
TS=$(date +%s); BODY='{"type":"order.created","data":{"orderId":123}}'
SIG="sha256=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac "$SECRET" -r | cut -d' ' -f1)"
curl -i -X POST http://127.0.0.1:8080/v1/ingest \
  -H "content-type: application/json" \
  -H "x-tenant-id: $TENANT" \
  -H "idempotency-key: $KEY" \
  -H "x-webhook-timestamp: $TS" \
  -H "x-webhook-signature: $SIG" \
  --data-raw "$BODY"
```

Repeating the same command returns the stored response with
`x-edge-dedup: duplicate` and does not reach `api-ts`.
