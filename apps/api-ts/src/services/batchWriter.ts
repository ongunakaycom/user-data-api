import { MetricsRegistry } from '../metrics';
import { BatchSink, BatchWriteResult, DlqEntry, EventRecord, IngestEvent } from '../sinks/types';
import { IngestionQueue } from './queueService';

export interface BatchWriterOptions {
  queue: IngestionQueue;
  sink: BatchSink;
  maxEvents: number;
  windowMs: number;
  maxBytes: number;
  metrics?: MetricsRegistry;
  /** Bounded in-process fallback when even the DLQ write fails. */
  fallbackDlqMax?: number;
  logger?: Pick<Console, 'error' | 'warn'>;
}

export interface FlushResult {
  batches: number;
  events: number;
  inserted: number;
  duplicates: number;
  dlq: number;
}

const FLUSH_BUCKETS_MS = [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000];

/**
 * Queue-to-batch-writer worker.
 *
 * Contract:
 * - Drains up to `maxEvents` / `maxBytes` per batch, waiting up to `windowMs`
 *   from the first buffered event so low-traffic windows still flush promptly.
 * - Writes each batch with the sink's idempotent `ON CONFLICT DO NOTHING`
 *   semantics and records inserted vs duplicate rows.
 * - On write failure, routes the whole batch to the DLQ (`writeDlq`) so a
 *   poison/failed batch never blocks subsequent flushes. The DLQ is separate
 *   from the main event store and observable through `GET /dlq`.
 */
export class BatchWriter {
  private readonly queue: IngestionQueue;
  private readonly sink: BatchSink;
  private readonly maxEvents: number;
  private readonly windowMs: number;
  private readonly maxBytes: number;
  private readonly metrics?: MetricsRegistry;
  private readonly logger: Pick<Console, 'error' | 'warn'>;
  private readonly fallbackDlqMax: number;

  private fallbackDlq: DlqEntry[] = [];
  private running = false;
  private loopPromise: Promise<void> | null = null;
  private readonly totals = {
    batches: 0,
    events: 0,
    inserted: 0,
    duplicates: 0,
    dlq: 0,
    failures: 0,
  };

  constructor(options: BatchWriterOptions) {
    this.queue = options.queue;
    this.sink = options.sink;
    this.maxEvents = Math.max(1, Math.floor(options.maxEvents));
    this.windowMs = Math.max(1, Math.floor(options.windowMs));
    this.maxBytes = Math.max(1, Math.floor(options.maxBytes));
    this.metrics = options.metrics;
    this.fallbackDlqMax = Math.max(1, Math.floor(options.fallbackDlqMax ?? 1000));
    this.logger = options.logger ?? console;
  }

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.loopPromise = this.loop();
  }

  async stop(timeoutMs = 5000): Promise<void> {
    if (!this.running && !this.loopPromise) {
      await this.flushAll();
      return;
    }
    this.running = false;
    this.queue.wakeAll();
    const loop = this.loopPromise;
    this.loopPromise = null;
    if (loop) {
      await Promise.race([
        loop,
        new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
      ]);
    }
    // Drain whatever is still buffered after the background loop stopped.
    await this.flushAll();
  }

  statistics(): typeof this.totals & { running: boolean; fallbackDlqDepth: number } {
    return { ...this.totals, running: this.running, fallbackDlqDepth: this.fallbackDlq.length };
  }

  recentFallbackDlq(limit: number): DlqEntry[] {
    return this.fallbackDlq.slice(-Math.max(1, limit)).reverse();
  }

  private async loop(): Promise<void> {
    while (this.running) {
      if (this.queue.length === 0) {
        await this.queue.waitForCount(1, this.windowMs);
      }
      if (!this.running) {
        break;
      }
      if (this.queue.length === 0) {
        continue;
      }
      // Wait for the rest of the window (or until the batch is full).
      const windowDeadline = Date.now() + this.windowMs;
      while (this.running && this.queue.length < this.maxEvents) {
        const remaining = windowDeadline - Date.now();
        if (remaining <= 0) {
          break;
        }
        await this.queue.waitForCount(this.maxEvents, remaining);
      }
      const batch = this.queue.dequeueBatch(this.maxEvents, this.maxBytes);
      if (batch.length > 0) {
        await this.flushBatch(batch);
      }
    }
  }

  /** Synchronously drains all currently buffered events in max-size batches. */
  async flushAll(): Promise<FlushResult> {
    const result: FlushResult = { batches: 0, events: 0, inserted: 0, duplicates: 0, dlq: 0 };
    while (this.queue.length > 0) {
      const batch = this.queue.dequeueBatch(this.maxEvents, this.maxBytes);
      if (batch.length === 0) {
        break;
      }
      const flushed = await this.flushBatch(batch);
      result.batches += 1;
      result.events += batch.length;
      result.inserted += flushed.inserted;
      result.duplicates += flushed.duplicates;
      result.dlq += flushed.dlq;
    }
    return result;
  }

  private toRecord(event: IngestEvent): EventRecord {
    return {
      tenantId: event.tenantId,
      eventId: event.eventId,
      eventType: event.eventType,
      occurredAt: event.occurredAt,
      receivedAt: event.receivedAt,
      payload: event.payload,
    };
  }

  private async flushBatch(batch: IngestEvent[]): Promise<{ inserted: number; duplicates: number; dlq: number }> {
    const started = process.hrtime.bigint();
    const records = batch.map((event) => this.toRecord(event));
    this.totals.batches += 1;
    this.totals.events += batch.length;

    try {
      const result: BatchWriteResult = await this.sink.writeBatch(records);
      const durationMs = Number(process.hrtime.bigint() - started) / 1_000_000;
      this.totals.inserted += result.inserted;
      this.totals.duplicates += result.duplicates;
      this.recordFlushMetrics(durationMs, result.inserted, result.duplicates, 0, 'ok');
      return { inserted: result.inserted, duplicates: result.duplicates, dlq: 0 };
    } catch (error) {
      const durationMs = Number(process.hrtime.bigint() - started) / 1_000_000;
      const message = error instanceof Error ? error.message : String(error);
      this.totals.failures += 1;
      this.logger.error(`[batch-writer] batch of ${batch.length} failed: ${message}`);

      const failedAt = new Date().toISOString();
      const dlqEntries: DlqEntry[] = batch.map((event) => ({
        tenantId: event.tenantId,
        eventId: event.eventId,
        eventType: event.eventType,
        reason: 'batch_write_failed',
        error: message,
        payload: event.payload,
        failedAt,
      }));

      this.totals.dlq += dlqEntries.length;
      try {
        await this.sink.writeDlq(dlqEntries);
      } catch (dlqError) {
        const dlqMessage = dlqError instanceof Error ? dlqError.message : String(dlqError);
        this.logger.error(`[batch-writer] DLQ write failed, keeping bounded fallback: ${dlqMessage}`);
        this.metrics?.inc('dlq_write_failures_total', 'DLQ writes that failed and fell back to memory');
        this.fallbackDlq.push(...dlqEntries);
        if (this.fallbackDlq.length > this.fallbackDlqMax) {
          this.fallbackDlq.splice(0, this.fallbackDlq.length - this.fallbackDlqMax);
        }
      }
      this.recordFlushMetrics(durationMs, 0, 0, dlqEntries.length, 'error');
      return { inserted: 0, duplicates: 0, dlq: dlqEntries.length };
    }
  }

  private recordFlushMetrics(
    durationMs: number,
    inserted: number,
    duplicates: number,
    dlq: number,
    result: 'ok' | 'error'
  ): void {
    if (!this.metrics) {
      return;
    }
    this.metrics.setGauge('batch_flush_ms', 'Duration of the most recent batch flush in milliseconds', durationMs);
    this.metrics.observeHistogramMs(
      'batch_flush_duration_ms',
      'Batch flush duration in milliseconds',
      durationMs,
      FLUSH_BUCKETS_MS
    );
    this.metrics.inc('batch_flushes_total', 'Batch flushes by result', 1, { result });
    if (inserted > 0) {
      this.metrics.inc('batch_events_written_total', 'Event rows inserted by batch flushes', inserted);
    }
    if (duplicates > 0) {
      this.metrics.inc(
        'batch_events_deduplicated_total',
        'Event rows skipped as idempotent duplicates (ON CONFLICT DO NOTHING)',
        duplicates
      );
    }
    if (result === 'error') {
      this.metrics.inc('batch_write_failures_total', 'Batch flushes that failed and were routed to the DLQ');
    }
    if (dlq > 0) {
      this.metrics.inc('dlq_events_total', 'Events routed to the DLQ', dlq);
    }
  }
}
