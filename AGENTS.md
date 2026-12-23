# AGENTS.md — user-data-api (Global Webhook / Telemetry Ingestion Storm Pipeline)

## Monorepo Architecture & Surfaces
- `apps/edge-rust/`: Public ingest edge (Rust + Tokio + Axum). Enforces HMAC-SHA256 + timestamp replay window, `Idempotency-Key` LRU/TTL dedup + in-flight coalescing, per-IP token-bucket rate limiting (`429` + `Retry-After`), cooperative RSS shedding (`503 memory_pressure` at >=95% `MAX_RSS_MB`, recovers <85%), and Prometheus metrics.
- `apps/api-ts/`: Internal origin (TypeScript + Express, pnpm workspace). Performs envelope validation, tenant policy checks, bounded in-memory queue (`503 queue_full`), windowed batch writer (`ON CONFLICT DO NOTHING` against `(tenant_id, event_id)`), bounded `webhook_dlq`, and `/status`, `/dlq`, `/metrics`. Runs with an in-memory sink when `DATABASE_URL` is unset.
- `apps/web-sim/`: Static Vite + TypeScript replay dashboard deployed to Cloudflare Pages (`https://user-data-api-sim.pages.dev/`). Replays pre-generated scenario fixtures from `apps/web-sim/public/telemetry/*.json`. Exposes WebMCP tools via `navigator.modelContext` and static agent discovery via `/llms.txt`.
- `scripts/export-telemetry.mjs`: Seeded-PRNG deterministic exporter for `apps/web-sim/public/telemetry/`.
- `sql/schema.sql` & `deploy/compose.yml`: Postgres schema (`webhook_events`, `webhook_dlq`) and local Compose stack (Postgres + `api-ts` + `edge-rust` + Prometheus).
- `docs/architecture.md`: Authoritative write/read contract, backpressure matrix, and single-instance limits.
- `docs/openapi.yaml`: Machine-readable OpenAPI 3.1 ingest contract for `edge-rust` and `api-ts`.

## Deterministic Verification Gate (Run Before Every Commit / PR)
1. **TypeScript, Telemetry & Cloudflare Pages Contract (Node 24 + pnpm 10):**
   ```bash
   pnpm install --frozen-lockfile
   pnpm run export:telemetry
   pnpm run verify:telemetry
   pnpm run verify:pages
   pnpm run lint
   pnpm run build
   pnpm run test
   git diff --exit-code apps/web-sim/public/telemetry/

```

*(Shortcut: `pnpm run predeploy` runs the full Pages pre-deploy gate including `pnpm audit`.)*
2. **Rust Ingest Edge (`apps/edge-rust`):**

```bash
cd apps/edge-rust
cargo fmt --check
cargo clippy --all-targets --locked -- -D warnings
cargo test --locked
cargo build --locked --release

```

*Fallback if Rust is unavailable in the agent sandbox:* Trigger `.github/workflows/shadow-load.yml` (`gh workflow run shadow-load.yml --ref <branch>`) or rely on `.github/workflows/ci.yml`—never remove `--locked` or weaken Clippy `-D warnings`.

## Non-Negotiable Architectural & Security Invariants

1. **Zero Runtime Randomness & Zero-Leak Telemetry:**
* Never use `Math.random()`, `Date.now()`, or live network calls in `scripts/export-telemetry.mjs` or `apps/web-sim`. Keep the seeded PRNG deterministic.
* Never hand-edit `apps/web-sim/public/telemetry/*.json`; modify `scripts/export-telemetry.mjs`, run `pnpm run export:telemetry`, and pass `pnpm run verify:telemetry`.
* Never introduce non-allowlisted keys or secret-like strings into exported JSON fixtures.


2. **Cloudflare Pages Routing & Cache Isolation:**
* Preserve `apps/web-sim/public/_redirects` pinning `/telemetry/*` and `/llms.txt` ahead of `/* /index.html 200` so JSON fixtures and agent-discovery files never fall back to the SPA HTML shell.
* Preserve `apps/web-sim/public/_headers` (`application/json` + `text/plain` with `max-age=300, stale-while-revalidate` on pinned paths, immutable hashed assets, revalidated `index.html`, strict CSP/nosniff/referrer/permissions headers). Always verify via `pnpm run verify:pages`.


3. **Backpressure & Idempotency Semantics:**
* `edge-rust` must ONLY cache `2xx` upstream outcomes in the dedup LRU. On `503` (`queue_full`, `memory_pressure`, `upstream_unavailable`, `upstream_timeout`) or `429`, release the dedup key so retries succeed after recovery.
* `202 Accepted` from `api-ts` means queued in memory, NOT durably committed to Postgres. Do not misrepresent durability in code, UI copy, or docs.
* Every in-memory structure (LRU dedup, IP rate buckets, `api-ts` queue, batch bytes/events, `/dlq` query limit) MUST remain strictly bounded.


4. **Zero Paid Cloud / Ephemeral CI Only:**
* Do not add paid cloud VMs, always-on servers, databases, or runtime secrets to Cloudflare Pages or GitHub Actions workflows. Keep workflow permissions at `contents: read`, `persist-credentials: false`, and `timeout-minutes: 15`.


5. **Legacy Path Check:**
* Root `src/middleware` was legacy carryover from before the `pnpm` workspace split and has been removed. All new code goes inside `apps/api-ts`, `apps/edge-rust`, `apps/web-sim`, `scripts/`, `docs/`, `sql/`, `deploy/`, or `.github/`; keep workspace boundaries clean.



*(Optional pointer: `.github/copilot-instructions.md` contains `Follow all repository architecture, verification, and security invariants in /AGENTS.md.` so GitHub Copilot Agents automatically inherit the same contract.)*
