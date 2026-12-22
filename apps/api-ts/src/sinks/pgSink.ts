import { Pool, PoolClient } from 'pg';
import { BatchSink, BatchWriteResult, DlqEntry, EventRecord } from './types';

export interface PgSinkOptions {
  statementTimeoutMs: number;
  poolMax: number;
}

/**
 * Postgres batch sink.
 *
 * Pooler assumptions (PgBouncer transaction pooling):
 * - No session-level state is kept; `statement_timeout` is applied with
 *   `SET LOCAL` inside the same transaction as the INSERT.
 * - No named prepared statements are used (pg's unnamed parameterized queries
 *   are transaction-pooling safe).
 * - Each batch is one multi-row `INSERT ... ON CONFLICT DO NOTHING` statement,
 *   bounded by BATCH_MAX_EVENTS / BATCH_MAX_BYTES.
 */
export class PgSink implements BatchSink {
  private readonly pool: Pool;
  private readonly statementTimeoutMs: number;

  constructor(databaseUrl: string, options: PgSinkOptions) {
    this.statementTimeoutMs = Math.max(50, Math.floor(options.statementTimeoutMs));
    this.pool = new Pool({
      connectionString: databaseUrl,
      max: Math.max(1, Math.floor(options.poolMax)),
      application_name: 'api-ts-batch-writer',
      statement_timeout: this.statementTimeoutMs,
      query_timeout: this.statementTimeoutMs + 500,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
      allowExitOnIdle: true,
    });
  }

  private async transaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL statement_timeout = ${this.statementTimeoutMs}`);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async writeBatch(events: EventRecord[]): Promise<BatchWriteResult> {
    if (events.length === 0) {
      return { inserted: 0, duplicates: 0 };
    }
    const values: unknown[] = [];
    const rows: string[] = [];
    for (const event of events) {
      const offset = values.length;
      rows.push(`($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5}, $${offset + 6})`);
      values.push(
        event.tenantId,
        event.eventId,
        event.eventType,
        event.occurredAt,
        event.receivedAt,
        JSON.stringify(event.payload)
      );
    }

    const text =
      'INSERT INTO webhook_events (tenant_id, event_id, event_type, occurred_at, received_at, payload) VALUES ' +
      `${rows.join(', ')} ON CONFLICT (tenant_id, event_id) DO NOTHING`;

    const inserted = await this.transaction(async (client) => {
      const result = await client.query(text, values);
      return result.rowCount ?? 0;
    });

    return { inserted, duplicates: events.length - inserted };
  }

  async writeDlq(entries: DlqEntry[]): Promise<void> {
    if (entries.length === 0) {
      return;
    }
    const values: unknown[] = [];
    const rows: string[] = [];
    for (const entry of entries) {
      const offset = values.length;
      rows.push(
        `($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5}, $${offset + 6}, $${offset + 7})`
      );
      values.push(
        entry.tenantId,
        entry.eventId,
        entry.eventType,
        entry.reason,
        entry.error,
        JSON.stringify(entry.payload),
        entry.failedAt
      );
    }
    const text =
      'INSERT INTO webhook_dlq (tenant_id, event_id, event_type, reason, error, payload, failed_at) VALUES ' +
      rows.join(', ');
    await this.transaction(async (client) => {
      await client.query(text, values);
    });
  }

  async listDlq(limit: number): Promise<DlqEntry[]> {
    const bounded = Math.max(1, Math.min(500, Math.floor(limit)));
    const result = await this.pool.query<{
      tenant_id: string;
      event_id: string;
      event_type: string;
      reason: string;
      error: string;
      payload: unknown;
      failed_at: Date;
    }>(
      `SELECT tenant_id, event_id, event_type, reason, error, payload, failed_at
         FROM webhook_dlq
        ORDER BY failed_at DESC, id DESC
        LIMIT $1`,
      [bounded]
    );
    return result.rows.map((row) => ({
      tenantId: row.tenant_id,
      eventId: row.event_id,
      eventType: row.event_type,
      reason: row.reason,
      error: row.error,
      payload: row.payload,
      failedAt: row.failed_at.toISOString(),
    }));
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
