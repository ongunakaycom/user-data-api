# Contributing to `user-data-api`

Thanks for contributing to the Global Webhook / Telemetry Ingestion Storm Pipeline.

## Before you write code

Read [`AGENTS.md`](AGENTS.md) — it is the binding contract for coding agents and humans alike: monorepo surfaces, the deterministic verification gate, zero-leak telemetry, Cloudflare Pages routing/cache isolation, backpressure/idempotency invariants, and the `src/middleware` legacy check.

## Prerequisites

- Node `^22.12.0 || ^24.0.0` and pnpm 10 (from root `packageManager`)
- Rust stable toolchain (for `apps/edge-rust` checks)

## Local verification (TypeScript / web)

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

Shortcut: `pnpm run predeploy` runs the full Cloudflare Pages pre-deploy gate (including `pnpm audit`).

## Rust ingest edge

```bash
cd apps/edge-rust
cargo fmt --check
cargo clippy --all-targets --locked -- -D warnings
cargo test --locked
cargo build --locked --release
```

Never remove `--locked` or weaken Clippy's `-D warnings`. If Rust is unavailable locally, use `.github/workflows/shadow-load.yml` (`gh workflow run shadow-load.yml --ref <branch>`) or CI.

## Pull requests

- Target `main`; one change set per PR.
- Regenerate telemetry artifacts via `pnpm run export:telemetry` — never hand-edit files under `apps/web-sim/public/telemetry/`.
- Keep workflow permissions at `contents: read` and `persist-credentials: false`; no paid cloud resources or runtime secrets in CI/Pages.
- Branch protection on `main` requires the `build-and-test` and `edge-rust` CI checks to be green.

## Security

See [`SECURITY.md`](SECURITY.md). Report vulnerabilities privately via GitHub Security Advisories.
