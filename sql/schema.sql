-- Queue-to-batch-writer schema for the webhook/telemetry ingestion pipeline.
-- Applied automatically by deploy/compose.yml (postgres init) or manually with:
--   psql "$DATABASE_URL" -f sql/schema.sql

-- Main event store.
-- PRIMARY KEY (tenant_id, event_id) is the idempotency contract: the batch
-- writer inserts with `INSERT ... ON CONFLICT (tenant_id, event_id) DO NOTHING`
-- so re-delivered batches and duplicate Idempotency-Keys are skipped rather
-- than failing the flush. event_id is the envelope `id` (or the Idempotency-Key
-- when `id` is absent).
CREATE TABLE IF NOT EXISTS webhook_events (
    tenant_id   text        NOT NULL,
    event_id    text        NOT NULL,
    event_type  text        NOT NULL,
    occurred_at timestamptz NOT NULL,
    received_at timestamptz NOT NULL,
    payload     jsonb       NOT NULL,
    PRIMARY KEY (tenant_id, event_id)
);

CREATE INDEX IF NOT EXISTS webhook_events_tenant_occurred_idx
    ON webhook_events (tenant_id, occurred_at DESC);

-- Dead-letter queue, physically separate from webhook_events.
-- A batch that fails its write (statement timeout, DB error, etc.) is routed
-- here with reason/error context so it never blocks later flushes. Operators
-- inspect it via GET /dlq and replay from this table.
CREATE TABLE IF NOT EXISTS webhook_dlq (
    id          bigserial   PRIMARY KEY,
    tenant_id   text        NOT NULL,
    event_id    text        NOT NULL,
    event_type  text        NOT NULL,
    reason      text        NOT NULL,
    error       text        NOT NULL,
    payload     jsonb       NOT NULL,
    failed_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS webhook_dlq_failed_at_idx
    ON webhook_dlq (failed_at DESC, id DESC);
