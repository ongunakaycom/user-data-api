import { describe, expect, it } from 'vitest';
import { MetricsRegistry } from '../metrics';
import { MemorySink } from '../sinks/memorySink';
import { BatchSink, BatchWriteResult, DlqEntry, EventRecord } from '../sinks/types';
import { makeConfig, makeEvent } from '../testing';
import { BatchWriter } from './batchWriter';
import { IngestionQueue } from './queueService';

function writerFor(sink: BatchSink, queue: IngestionQueue, metrics?: MetricsRegistry, config = makeConfig()) {
  return new BatchWriter({
    queue,
    sink,
    maxEvents: config.batchMaxEvents,
    windowMs: config.batchWindowMs,
    maxBytes: config.batchMaxBytes,
    metrics,
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('condition not met before timeout');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

class FailingBatchSink implements BatchSink {
  dlq = new MemorySink();
  attempts = 0;
  failDlq = false;

  async writeBatch(_events: EventRecord[]): Promise<BatchWriteResult> {
    this.attempts += 1;
    throw new Error('simulated statement timeout');
  }

  async writeDlq(entries: DlqEntry[]): Promise<void> {
    if (this.failDlq) {
      throw new Error('dlq unavailable');
    }
    await this.dlq.writeDlq(entries);
  }

  async listDlq(limit: number): Promise<DlqEntry[]> {
    return this.dlq.listDlq(limit);
  }
}

describe('BatchWriter', () => {
  it('writes batches idempotently (duplicates reported, not re-inserted)', async () => {
    const metrics = new MetricsRegistry();
    const queue = new IngestionQueue(100, metrics);
    const sink = new MemorySink();
    const writer = writerFor(sink, queue, metrics);

    queue.enqueue(makeEvent({ eventId: 'e-1' }));
    queue.enqueue(makeEvent({ eventId: 'e-2' }));
    const first = await writer.flushAll();
    expect(first).toEqual({ batches: 1, events: 2, inserted: 2, duplicates: 0, dlq: 0 });

    // Re-delivery of the same idempotency/event ids hits ON CONFLICT DO NOTHING.
    queue.enqueue(makeEvent({ eventId: 'e-1' }));
    queue.enqueue(makeEvent({ eventId: 'e-3' }));
    const second = await writer.flushAll();
    expect(second).toEqual({ batches: 1, events: 2, inserted: 1, duplicates: 1, dlq: 0 });
    expect(sink.eventCount).toBe(3);
    expect(metrics.getCounter('batch_events_written_total')).toBe(3);
    expect(metrics.getCounter('batch_events_deduplicated_total')).toBe(1);
    expect(metrics.render()).toContain('batch_flush_ms ');
    expect(metrics.render()).toContain('batch_flush_duration_ms_bucket');
  });

  it('flushes on the time window in the background', async () => {
    const metrics = new MetricsRegistry();
    const config = makeConfig({ batchWindowMs: 25, batchMaxEvents: 100 });
    const queue = new IngestionQueue(100, metrics);
    const sink = new MemorySink();
    const writer = writerFor(sink, queue, metrics, config);

    writer.start();
    queue.enqueue(makeEvent({ eventId: 'e-1' }));
    queue.enqueue(makeEvent({ eventId: 'e-2' }));
    await waitFor(() => sink.eventCount === 2);
    expect(writer.statistics().inserted).toBe(2);
    expect(metrics.getCounter('batch_flushes_total', { result: 'ok' })).toBeGreaterThanOrEqual(1);
    await writer.stop();
  });

  it('flushes early once maxEvents is reached', async () => {
    const config = makeConfig({ batchWindowMs: 1000, batchMaxEvents: 3 });
    const queue = new IngestionQueue(100);
    const sink = new MemorySink();
    const writer = writerFor(sink, queue, undefined, config);

    writer.start();
    const started = Date.now();
    queue.enqueue(makeEvent({ eventId: 'e-1' }));
    queue.enqueue(makeEvent({ eventId: 'e-2' }));
    queue.enqueue(makeEvent({ eventId: 'e-3' }));
    await waitFor(() => sink.eventCount === 3, 500);
    expect(Date.now() - started).toBeLessThan(500);
    await writer.stop();
  });

  it('routes failed batches to the DLQ and keeps flushing later batches', async () => {
    const metrics = new MetricsRegistry();
    const queue = new IngestionQueue(100, metrics);
    const sink = new FailingBatchSink();
    const writer = writerFor(sink, queue, metrics);

    queue.enqueue(makeEvent({ eventId: 'bad-1' }));
    queue.enqueue(makeEvent({ eventId: 'bad-2' }));
    const result = await writer.flushAll();

    expect(result).toEqual({ batches: 1, events: 2, inserted: 0, duplicates: 0, dlq: 2 });
    expect(await sink.listDlq(10)).toHaveLength(2);
    expect((await sink.listDlq(10))[0]).toMatchObject({ reason: 'batch_write_failed', error: 'simulated statement timeout' });
    expect(metrics.getCounter('batch_write_failures_total')).toBe(1);
    expect(metrics.getCounter('dlq_events_total')).toBe(2);
    expect(metrics.getCounter('batch_flushes_total', { result: 'error' })).toBe(1);

    // A subsequent batch is still attempted after the failed one.
    queue.enqueue(makeEvent({ eventId: 'bad-3' }));
    await writer.flushAll();
    expect(sink.attempts).toBe(2);
    expect(await sink.listDlq(10)).toHaveLength(3);
  });

  it('keeps a bounded in-memory fallback when the DLQ store also fails', async () => {
    const queue = new IngestionQueue(100);
    const sink = new FailingBatchSink();
    sink.failDlq = true;
    const writer = writerFor(sink, queue);
    queue.enqueue(makeEvent({ eventId: 'x-1' }));
    await writer.flushAll();
    expect(writer.statistics().fallbackDlqDepth).toBe(1);
    expect(writer.recentFallbackDlq(5)[0].eventId).toBe('x-1');
  });
});
