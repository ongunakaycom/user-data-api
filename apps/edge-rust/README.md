# edge-rust

Public ingest edge for the webhook / telemetry ingestion storm pipeline
(Rust + Tokio + Axum). See [`docs/architecture.md`](../../docs/architecture.md)
for the full topology, backpressure matrix, and honest limits.

## Responsibilities

- HMAC-SHA256 signature check over `"{x-webhook-timestamp}.{raw_body}"` with a
  replay window; per-tenant secrets from `TENANT_SECRETS`.
- `Idempotency-Key` dedup with bounded LRU + TTL and in-flight coalescing.
  Duplicates replay the stored 2xx response (`x-edge-dedup: duplicate` /
  `coalesced`); non-2xx outcomes release the key for retry.
- Per-IP token-bucket rate limiting with `429` + `Retry-After` and a bounded
  bucket map.
- Backpressure propagation: forwards `503`/`429` + `Retry-After` from
  `api-ts`, and returns `503 upstream_unavailable` + `Retry-After: 1` when the
  origin is unreachable.
- Cooperative RSS guard (`MAX_RSS_MB`): sheds with `503` + `Retry-After: 1` at
  95% and recovers below 85%; pair with a container `mem_limit` as the hard cap.
- Prometheus `/metrics` including `dedup_ratio` and `rss_bytes`.
- `GET /healthz`, `GET /readyz`.

## Endpoints

| Method | Path | Notes |
|---|---|---|
| `POST` | `/v1/ingest` | Headers: `x-tenant-id`, `Idempotency-Key`, `x-webhook-timestamp`, `x-webhook-signature`. |
| `GET` | `/healthz`, `/readyz`, `/metrics` | Liveness, readiness (503 under memory pressure), Prometheus text. |

### Signature format

```
x-webhook-signature: sha256=<hex(HMAC_SHA256(secret, "{x-webhook-timestamp}.{raw_body}"))>
```

The timestamp is Unix seconds and must be within `SIGNATURE_TOLERANCE_SECS` of
the edge clock. Missing/invalid/stale signatures return `401` with a machine
readable `code`.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `8080` | Listen port |
| `UPSTREAM_URL` | `http://api-ts:3000` | Origin `api-ts` base URL |
| `EDGE_AUTH_TOKEN` | unset | Shared secret sent as `x-edge-auth-token` to api-ts |
| `TENANT_SECRETS` | dev defaults (`acme:dev-acme-secret,globex:dev-globex-secret`) | `tenant:secret,...` for HMAC verification; **override in production** |
| `SIGNATURE_TOLERANCE_SECS` | `300` | Allowed timestamp skew / replay window |
| `DEDUP_MAX_ENTRIES` | `10000` | Idempotency-Key LRU capacity |
| `DEDUP_TTL_SECS` | `600` | Retention of completed 2xx outcomes |
| `DEDUP_INFLIGHT_TIMEOUT_MS` | `10000` | Stale in-flight entry expiry |
| `RATE_LIMIT_BUCKET_CAPACITY` | `500` | Per-IP burst size |
| `RATE_LIMIT_REFILL_PER_SEC` | `250` | Per-IP sustained rate |
| `RATE_LIMIT_MAX_BUCKETS` | `10000` | Bounded tracked-IP map |
| `RATE_LIMIT_BUCKET_IDLE_SECS` | `300` | Idle bucket cleanup window |
| `UPSTREAM_TIMEOUT_MS` | `3000` | Forward timeout |
| `BODY_LIMIT_BYTES` | `1048576` | Max raw body bytes |
| `MAX_RSS_MB` | `256` | Cooperative RSS soft cap |
| `RUST_LOG` | `info` | Tracing filter |

## Develop / test

```bash
cd apps/edge-rust
cargo fmt --check
cargo clippy --all-targets --locked -- -D warnings
cargo test --locked
```

## Known limits

- Dedup and rate limits are **per replica**, not global. Cross-replica dedup is
  still enforced by Postgres `ON CONFLICT (tenant_id, event_id) DO NOTHING`.
- Dedup retains only 2xx outcomes; failures release the key so retries reach
  `api-ts`.
- Key rotation and secret-manager integration are future work.
