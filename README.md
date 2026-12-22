# Global Webhook / Telemetry Ingestion Storm Pipeline

A scaffolded backend architecture for absorbing bursty, untrusted webhook and
telemetry traffic and writing it to Postgres without losing idempotency or
falling over under backpressure.

- **`apps/edge-rust`** — public ingest edge (Rust + Tokio + Axum): HMAC-SHA256
  signature verification with replay window, `Idempotency-Key` dedup with
  in-flight coalescing, per-IP token-bucket rate limiting with `429` +
  `Retry-After`, backpressure propagation, cooperative RSS shedding, and
  Prometheus metrics.
- **`apps/api-ts`** — internal origin (TypeScript + Express, pnpm workspace):
  raw envelope validation, tenant policy, bounded in-memory queue →
  windowed batch writer with idempotent `ON CONFLICT DO NOTHING` SQL, separate
  DLQ, and `/status`, `/dlq`, `/metrics` endpoints.
- **`apps/web-sim`** — static Vite + TypeScript simulation UI (pnpm workspace)
  that replays pre-generated telemetry artifacts from
  `public/telemetry/*.json`; `scripts/export-telemetry.mjs` deterministically
  generates those fixtures with a seeded PRNG (no runtime randomness).
- **`deploy/`** — `compose.yml` (Postgres + api-ts + edge-rust + Prometheus) and
  Prometheus scrape config.
- **`sql/schema.sql`** — `webhook_events` and `webhook_dlq` tables.

Full write/read path, backpressure matrix, queue-to-batch-writer contract, and
honest limits are documented in **[`docs/architecture.md`](docs/architecture.md)**.

## Quickstart

```bash
docker compose -f deploy/compose.yml up -d --build
curl -s http://127.0.0.1:8080/healthz
curl -s http://127.0.0.1:8080/metrics
```

Send a signed event (development secret `dev-acme-secret`):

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

Send the same request again: the edge replays the stored response with
`x-edge-dedup: duplicate` without calling `api-ts`.

Inspect the pipeline:

```bash
curl -s http://127.0.0.1:8080/metrics      # dedup_ratio, rss_bytes, ...
docker compose -f deploy/compose.yml exec api-ts wget -qO- http://127.0.0.1:3000/status
docker compose -f deploy/compose.yml exec api-ts wget -qO- http://127.0.0.1:3000/metrics   # queue_depth, batch_flush_ms, rss_bytes
docker compose -f deploy/compose.yml exec api-ts wget -qO- http://127.0.0.1:3000/dlq
```

## Local development

Prerequisites: Node.js `^22.12.0 || ^24.0.0` (CI uses Node 24), pnpm 10, Rust
(toolchain stable) for the edge.

```bash
pnpm install
pnpm run export:telemetry   # regenerate apps/web-sim/public/telemetry/*.json
pnpm run verify:telemetry   # fail if committed artifacts are stale
pnpm run lint               # tsc --noEmit across api-ts and web-sim
pnpm run build              # api-ts dist + web-sim static dist
pnpm run test               # vitest (validation, policy, queue, batch writer, HTTP)
pnpm run dev:web            # Vite dev server for the simulation UI

cd apps/edge-rust
cargo fmt --check
cargo clippy --all-targets --locked -- -D warnings
cargo test --locked
cargo build --locked --release
```

`api-ts` runs without Postgres by using an in-memory sink when `DATABASE_URL`
is unset. Copy `.env.example` for all tunables.

If Rust is unavailable locally, delegate edge verification to GitHub Actions:
`CI` (`.github/workflows/ci.yml`) runs the `edge-rust` job, or trigger the
manual `Shadow Load` workflow (`.github/workflows/shadow-load.yml`) with
`gh workflow run shadow-load.yml --ref <branch>`.

## Simulation dashboard (`apps/web-sim`)

The static dashboard loads `manifest.json` plus scenario fixtures from
`apps/web-sim/public/telemetry/` and replays a fixed timeline of the edge →
origin → queue → batch-writer path. Two deterministic scenarios are exported:

- `black-friday-webhooks.json` — rate limiting, queue saturation, slow DB
  window, a `statement_timeout` batch routed to `webhook_dlq`, then recovery.
- `telemetry-fleet-reconnect.json` — dedup LRU fills and the cooperative edge
  RSS guard sheds with `503 memory_pressure` before recovering.

The UI uses no runtime randomness and no live telemetry; `pnpm run build:web`
exported artifacts are checked in and verified in CI with
`pnpm run verify:telemetry` plus `git diff --exit-code`.

## Endpoints at a glance

| Service | Endpoint | Purpose |
|---|---|---|
| edge-rust | `POST /v1/ingest` | Public signed + deduped + rate-limited ingest |
| edge-rust | `GET /healthz`, `/readyz`, `/metrics` | Health, readiness, Prometheus metrics |
| api-ts | `POST /v1/events` | Internal origin endpoint called by the edge |
| api-ts | `GET /status`, `/dlq`, `/metrics`, `/health`, `/ready` | Status, DLQ view, Prometheus metrics, health |

## Important limits

- Edge dedup/rate-limit state is **per replica**; the database primary key
  `(tenant_id, event_id)` with `ON CONFLICT DO NOTHING` is the authoritative
  idempotency backstop.
- The `api-ts` queue and writer are in-memory: `202` means accepted into the
  queue, not durably committed. See `docs/architecture.md` for failure modes.
