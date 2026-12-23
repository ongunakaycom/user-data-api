# Global Webhook / Telemetry Ingestion Storm Pipeline

![CI](https://img.shields.io/github/actions/workflow/status/ongunakaycom/user-data-api/ci.yml?branch=main&label=ci)
![Rust edge](https://img.shields.io/github/actions/workflow/status/ongunakaycom/user-data-api/ci.yml?branch=main&label=edge-rust)
![Deploy Pages](https://img.shields.io/github/actions/workflow/status/ongunakaycom/user-data-api/deploy-pages.yml?branch=main&label=deploy-pages)
![License](https://img.shields.io/github/license/ongunakaycom/user-data-api)
![Release](https://img.shields.io/github/v/release/ongunakaycom/user-data-api?label=Release&color=10b981)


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

Send the same request again: the edge replays `200 OK` with the stored body
and `x-edge-dedup: duplicate` without calling `api-ts`.

Inspect the pipeline:

```bash
curl -s http://127.0.0.1:8080/metrics      # dedup_ratio, rss_bytes, ...
docker compose -f deploy/compose.yml exec api-ts wget -qO- http://127.0.0.1:3000/status
docker compose -f deploy/compose.yml exec api-ts wget -qO- http://127.0.0.1:3000/metrics   # queue_depth, batch_flush_ms, rss_bytes
docker compose -f deploy/compose.yml exec api-ts wget -qO- http://127.0.0.1:3000/dlq
```

## Agent-ready contract

Coding agents (Claude Code, Codex, Copilot, Antigravity) and browser/HTTP
agents operate under the binding contract in **[`AGENTS.md`](AGENTS.md)**:
deterministic verification gate (`pnpm run predeploy` covers telemetry,
Cloudflare Pages routing/headers, lint, build, test, audit), zero-leak
telemetry allowlist, Cloudflare Pages `_redirects`/`_headers` isolation, and
backpressure/idempotency invariants. GitHub Copilot Agents inherit the same
contract via `.github/copilot-instructions.md`.

Agent surfaces:

- **`docs/openapi.yaml`** — OpenAPI 3.1 ingest contract for `edge-rust`
  (`POST /v1/ingest`, `/healthz`, `/readyz`, `/metrics`) and `api-ts`
  (`POST /v1/events`, `/status`, `/dlq`).
- **`apps/web-sim/src/agent/webMcp.ts`** — WebMCP tools registered via
  `navigator.modelContext`: `list_telemetry_scenarios`,
  `select_telemetry_scenario`, `inspect_pipeline_step`.
- **`apps/web-sim/public/llms.txt`** — static agent discovery (manifest +
  scenario JSON endpoints, OpenAPI contract).
- Governance: `SECURITY.md` (private vulnerability reporting), `CONTRIBUTING.md`
  (predeploy gate + `cargo clippy --locked`), `CODEOWNERS` (edge-rust,
  api-ts, web-sim, `.github/`).

## Local development

Prerequisites: Node.js `^22.12.0 || ^24.0.0` (CI uses Node 24), pnpm 10, Rust
(toolchain stable) for the edge.

```bash
pnpm install
pnpm run export:telemetry   # regenerate apps/web-sim/public/telemetry/*.json
pnpm run verify:telemetry   # fail if stale or outside zero-leak allowlist
pnpm run verify:pages       # check Cloudflare Pages routing/headers contract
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

Browser agents (Chromium WebMCP) can control the simulation directly via
`navigator.modelContext`: list scenarios, select a scenario, and inspect any
deterministic pipeline step (dedup ratio, RSS bytes, queue depth, DLQ count,
HTTP status breakdown). HTML controls carry stable `data-agent-*` attributes
(`scenario-selector`, `timeline-scrubber`, `play-pause-toggle`,
`edge-metrics-panel`, `origin-queue-panel`, `dlq-panel`, `status-summary`)
for Playwright/headless automation.

## Production & Operations

This repository has two deliberately separate production surfaces. Neither
provisions paid cloud VMs, GCP, or Oracle Cloud resources.

### (a) Always-on Replay Production — Cloudflare Pages

- Serves the static `apps/web-sim/dist` UI (HTML/CSS/JS + pre-generated JSON)
  from Cloudflare Pages. There is no always-on Rust/Node/Postgres server,
  webhook listener, database, or runtime secret in this surface.
- Telemetry artifacts are deterministically exported by
  `scripts/export-telemetry.mjs` (`pnpm run export:telemetry`) and committed
  under `apps/web-sim/public/telemetry/`. CI runs `pnpm run verify:telemetry`,
  which fails on stale files **or any file outside the zero-leak allowlist**;
  the exporter also rejects unexpected JSON keys and secret-like values.
- `apps/web-sim/public/_redirects` pins `/telemetry/*`, `/llms.txt`, and
  `/openapi.yaml` ahead of the SPA fallback (`/* /index.html 200`) so static
  agent-discovery files and JSON fixtures are never served as `index.html`.
  `apps/web-sim/public/_headers` sends JSON as `application/json` and pinned
  text files as `text/plain; charset=utf-8` with `X-Content-Type-Options:
  nosniff`, explicit cache headers (`max-age=300`, `stale-while-revalidate`),
  immutable hashed assets, revalidated `index.html`, plus strict CSP,
  `Permissions-Policy: tools=(self)`, and `Referrer-Policy` on `/*`;
  `pnpm run verify:pages` enforces this.
- **Always-on SLO targets** (not a provider SLA): 99.9% monthly edge
  availability for the static UI and `/telemetry/*.json`; 100% of main
  deployments pass deterministic allowlist export with zero secret-like
  content; 0 telemetry JSON URLs ever rewritten to the SPA shell; mutable
  telemetry revalidates within 5 minutes.

### (b) Ephemeral Shadow & Release Gate Production — GitHub Actions

- Ephemeral `ubuntu-latest` runners only, bounded by `timeout-minutes: 15`,
  with minimal `permissions: contents: read` and
  `persist-credentials: false` checkout. No paid cloud VM, GCP, Oracle,
  long-lived server, or production secret is used.
- **Release gate** (`.github/workflows/ci.yml`): runs on PRs/pushes to `main`
  and manual dispatch; enforces `pnpm install --frozen-lockfile`,
  `verify:telemetry`, `verify:pages`, lint, build, test, `pnpm audit`, clean
  `git diff --exit-code` for telemetry, plus Rust `cargo fmt --check`,
  `cargo clippy --all-targets --locked -- -D warnings`, `cargo test --locked`,
  and `cargo build --locked --release`.
- **Shadow verification** (`.github/workflows/shadow-load.yml`): manual
  `workflow_dispatch` re-run of the locked Rust edge and web-sim build with a
  scenario label; uploaded `web-sim-dist` artifact uses
  **`retention-days: 3`**. It performs no deployment and sends no live
  traffic.
- **CI/CD deploy pipeline** (`.github/workflows/deploy-pages.yml`): runs on
  pushes to `main` and `workflow_dispatch`. The `predeploy-gate` job runs
  `pnpm run predeploy` (frozen-lockfile install, `verify:telemetry` including
  allowlist/schema checks, `verify:pages`, lint, build, Vitest, `pnpm audit`)
  before any deploy step; the `deploy-pages` job downloads the built
  `apps/web-sim/dist` and runs
  `npx wrangler pages deploy apps/web-sim/dist --project-name user-data-api-sim --branch main`.
  The job is bound to the GitHub environment `cloudflare-pages` with URL
  `https://user-data-api-sim.pages.dev/`, so GitHub records each production
  deployment.
  The `smoke-pages` job then verifies live `200 OK` for `/`,
  `/llms.txt` (`text/plain` agent discovery, never rewritten to the SPA
  shell), `/telemetry/manifest.json`, every scenario JSON, and the SPA route
  fallback, ensuring `/telemetry/*` stays isolated from `index.html`.
- **Required GitHub Actions secrets** (repo-level, least privilege):
  `CLOUDFLARE_API_TOKEN` (Cloudflare API token with Pages:Edit for the target
  account) and `CLOUDFLARE_ACCOUNT_ID`. No tenant secrets or `DATABASE_URL` are
  used by CI, Shadow Load, or Deploy Pages.
- **Ephemeral SLO targets:** 100% of merges to `main` gated by green required
  CI checks; release-gate wall time p50 ≤ 10 min / p95 ≤ 20 min (hard 15-min
  per-job timeout); shadow-load runs complete within 15 min; 100% of artifacts
  expire within 3 days; 0 write permissions, 0 stale/non-allowlisted
  telemetry artifacts, 0 `pnpm audit` vulnerabilities at merge.

### Backpressure & status semantics

| Condition | Response | Meaning |
|---|---|---|
| Fresh event accepted by `api-ts` | `202 Accepted` (`x-edge-dedup: miss`) | Queued in **single-instance, in-memory** bounded queue; not yet committed to Postgres. |
| Retried duplicate after a 2xx | `200 OK` (`x-edge-dedup: duplicate`) | Replayed from bounded edge dedup LRU/TTL; no upstream call. |
| Concurrent duplicate | `200 OK` (`x-edge-dedup: coalesced`) | Waits on leader outcome; no second upstream call. Non-2xx leader results are preserved. |
| Per-IP token bucket empty | `429 Too Many Requests` + `Retry-After: N` | Bounded rate-limit buckets; refill at `RATE_LIMIT_REFILL_PER_SEC`. |
| Edge RSS ≥ 95% `MAX_RSS_MB` | `503 Service Unavailable` + `Retry-After: 1` (`memory_pressure`) | Cooperative RSS shedding until < 85%; `/readyz` also `503`; container `mem_limit` is the hard backstop. |
| `api-ts` queue full | `503 Service Unavailable` + `Retry-After: 1` (`queue_full`) | All-or-nothing enqueue; edge releases dedup key for retry. |
| Upstream down/slow | `503` + `Retry-After` (`upstream_unavailable`/`upstream_timeout`) | Key released; backpressure is never cached as success. |

### Single-instance bounded in-memory limits

Both services assume **one replica**; state is process-local, bounded, and lost
on restart. Multiple replicas multiply rate/dedup budgets; the database primary
key `(tenant_id, event_id)` with `ON CONFLICT DO NOTHING` remains the
authoritative idempotency backstop. Shared state (Redis/Valkey) is future work.

| Component | Default bound | Behavior at limit |
|---|---|---|
| `api-ts` queue | `QUEUE_MAX_SIZE=10000` | `503 queue_full` + `Retry-After: 1`; 202 is not durable. |
| `api-ts` batch writer | `BATCH_MAX_EVENTS=500`, `BATCH_MAX_BYTES=4 MiB`, `BATCH_WINDOW_MS=50` | Flush splits at bound; failed batches go to bounded `webhook_dlq` / fallback. |
| `api-ts` DB pool / `/dlq` | `DB_POOL_MAX=10`, `DLQ_LIST_LIMIT=100` | Pool wait/timeout → DLQ; `/dlq` query is `LIMIT`-bounded. |
| `edge-rust` dedup LRU | `DEDUP_MAX_ENTRIES=10000`, `DEDUP_TTL_SECS=600` | LRU eviction + TTL; only 2xx stored. |
| `edge-rust` rate limits | `RATE_LIMIT_MAX_BUCKETS=10000`, idle 300 s | Idle cleanup then oldest bucket eviction. |
| `edge-rust` body / RSS | `BODY_LIMIT_BYTES=1 MiB`, `MAX_RSS_MB=256` | `413 payload_too_large`; RSS shedding at 95%, recover below 85%. |

See [`docs/architecture.md`](docs/architecture.md#production--operations) for
the full Production & Operations contract and manual GitHub settings checklist.

## Endpoints at a glance

| Service | Endpoint | Purpose |
|---|---|---|
| edge-rust | `POST /v1/ingest` | Public signed + deduped + rate-limited ingest |
| edge-rust | `GET /healthz`, `/readyz`, `/metrics` | Health, readiness, Prometheus metrics |
| api-ts | `POST /v1/events` | Internal origin endpoint called by the edge |
| api-ts | `GET /status`, `/dlq`, `/metrics`, `/health`, `/ready` | Status, DLQ view, Prometheus metrics, health |

## Release & metadata

- `v1.0.0` — first tagged release; agent-ready surfaces (AGENTS.md, WebMCP
  tools, llms.txt, OpenAPI contract, governance files).
- GitHub topics: `rust`, `axum`, `tokio`, `typescript`, `pnpm`, `nodejs`,
  `webhooks`, `backpressure`, `idempotency`, `prometheus`, `cloudflare-pages`,
  `webmcp`, `rate-limiting`, `cors`.

## Important limits

- Edge dedup/rate-limit state is **per replica**; the database primary key
  `(tenant_id, event_id)` with `ON CONFLICT DO NOTHING` is the authoritative
  idempotency backstop.
- The `api-ts` queue and writer are in-memory: `202` means accepted into the
  queue, not durably committed. See `docs/architecture.md` for failure modes.
