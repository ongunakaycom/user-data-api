# web-sim

Static Vite + TypeScript simulation dashboard for the webhook/telemetry
ingestion storm pipeline. It renders the write/brownout path of
`edge-rust` → `api-ts` → Postgres / `webhook_dlq` using pre-generated JSON
telemetry under [`public/telemetry/`](public/telemetry/).

## Deterministic fixtures

The repository root script [`scripts/export-telemetry.mjs`](../../scripts/export-telemetry.mjs)
uses a seeded xorshift PRNG and writes:

- `public/telemetry/manifest.json`
- `public/telemetry/black-friday-webhooks.json`
- `public/telemetry/telemetry-fleet-reconnect.json`

There is no live telemetry and no runtime randomness in the UI or exporter.
Fixtures are committed and checked in CI for staleness.

## Commands

From the repository root:

```bash
pnpm run export:telemetry   # regenerate public/telemetry/*.json
pnpm run verify:telemetry   # --check: fail if committed JSON is stale
pnpm run dev:web            # export + Vite dev server
pnpm run build:web          # export + tsc --noEmit + vite build -> dist/
pnpm run preview:web        # preview the static dist/
```

`apps/web-sim/dist/` is a self-contained static site (relative `base: './'`)
including `telemetry/*.json`, so it can be hosted from a sub-path. For
Cloudflare Pages, `public/_redirects` keeps `/telemetry/*` ahead of the SPA
fallback and `public/_headers` sets JSON content type plus cache headers;
`pnpm run verify:pages` checks both files in CI.

## Scenarios

| Scenario | What it demonstrates |
|---|---|
| `black-friday-webhooks` | Per-IP 429 shedding, queue saturation with `503 queue_full`, slow DB flush window, one `statement_timeout` batch isolated in `webhook_dlq`, then recovery. |
| `telemetry-fleet-reconnect` | Dedup LRU fills under aggressive retries, edge RSS crosses the 95% soft cap, cooperative `503 memory_pressure` shedding, recovery below 85%. |

See [`docs/architecture.md`](../../docs/architecture.md) for the full pipeline
contract and backpressure matrix.
