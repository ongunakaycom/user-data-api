import { describe, expect, it } from 'vitest';
import { MetricsRegistry } from '../metrics';
import { makeEvent } from '../testing';
import { IngestionQueue } from './queueService';

describe('IngestionQueue', () => {
  it('bounds capacity and signals backpressure', () => {
    const metrics = new MetricsRegistry();
    const queue = new IngestionQueue(2, metrics);
    expect(queue.enqueue(makeEvent({ eventId: '1' }))).toEqual({ accepted: true, depth: 1 });
    expect(queue.enqueue(makeEvent({ eventId: '2' }))).toEqual({ accepted: true, depth: 2 });
    expect(queue.enqueue(makeEvent({ eventId: '3' }))).toEqual({ accepted: false, reason: 'queue_full', depth: 2 });
    expect(queue.length).toBe(2);
    expect(metrics.getCounter('queue_dropped_total')).toBe(1);
    expect(metrics.render()).toContain('queue_depth 2');
  });

  it('dequeues FIFO batches respecting maxEvents and maxBytes', () => {
    const queue = new IngestionQueue(10);
    for (let i = 0; i < 5; i += 1) {
      queue.enqueue(makeEvent({ eventId: `e-${i}`, approxBytes: 100 }));
    }
    const first = queue.dequeueBatch(3, 1000);
    expect(first.map((event) => event.eventId)).toEqual(['e-0', 'e-1', 'e-2']);
    expect(queue.length).toBe(2);

    // First event is always included; the second would exceed the byte cap.
    const second = queue.dequeueBatch(3, 100);
    expect(second.map((event) => event.eventId)).toEqual(['e-3']);
    expect(queue.length).toBe(1);
    expect(queue.dequeueBatch(3, 1000).map((event) => event.eventId)).toEqual(['e-4']);
    expect(queue.length).toBe(0);
  });

  it('wakes waiters when the target count is reached', async () => {
    const queue = new IngestionQueue(10);
    const started = Date.now();
    const waiting = queue.waitForCount(2, 1000);
    queue.enqueue(makeEvent({ eventId: 'a' }));
    queue.enqueue(makeEvent({ eventId: 'b' }));
    await waiting;
    expect(Date.now() - started).toBeLessThan(500);
    expect(queue.length).toBe(2);
  });

  it('resolves waitForCount on timeout', async () => {
    const queue = new IngestionQueue(10);
    const started = Date.now();
    await queue.waitForCount(5, 30);
    expect(Date.now() - started).toBeGreaterThanOrEqual(20);
  });
});
