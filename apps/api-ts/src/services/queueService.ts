import { MetricsRegistry } from '../metrics';
import { IngestEvent } from '../sinks/types';

export type EnqueueResult =
  | { accepted: true; depth: number }
  | { accepted: false; reason: 'queue_full'; depth: number };

/**
 * Bounded, single-instance, in-memory FIFO queue between HTTP ingestion and
 * the batch writer. Producers get an explicit backpressure signal when full.
 */
export class IngestionQueue {
  private items: IngestEvent[] = [];
  private head = 0;
  private waiters: Array<() => void> = [];

  constructor(private readonly maxSize: number, private readonly metrics?: MetricsRegistry) {
    if (!Number.isInteger(maxSize) || maxSize < 1) {
      throw new Error('queue maxSize must be a positive integer');
    }
    metrics?.setGauge('queue_capacity', 'Configured maximum queue depth', maxSize);
    metrics?.setGauge('queue_depth', 'Current in-memory ingestion queue depth', 0);
  }

  get length(): number {
    return this.items.length - this.head;
  }

  get capacity(): number {
    return this.maxSize;
  }

  enqueue(event: IngestEvent): EnqueueResult {
    if (this.length >= this.maxSize) {
      this.metrics?.inc('queue_dropped_total', 'Enqueues rejected because the bounded queue was full');
      return { accepted: false, reason: 'queue_full', depth: this.length };
    }
    this.items.push(event);
    this.metrics?.inc('queue_enqueued_total', 'Events accepted into the in-memory queue');
    this.metrics?.setGauge('queue_depth', 'Current in-memory ingestion queue depth', this.length);
    this.wakeAll();
    return { accepted: true, depth: this.length };
  }

  dequeueBatch(maxEvents: number, maxBytes: number): IngestEvent[] {
    const batch: IngestEvent[] = [];
    let bytes = 0;
    while (this.length > 0 && batch.length < maxEvents) {
      const next = this.items[this.head];
      if (batch.length > 0 && bytes + next.approxBytes > maxBytes) {
        break;
      }
      batch.push(next);
      bytes += next.approxBytes;
      this.head += 1;
    }
    if (batch.length > 0) {
      // Compact the backing array once the consumed prefix dominates.
      if (this.head >= 1024 || this.head === this.items.length) {
        this.items = this.items.slice(this.head);
        this.head = 0;
      }
      this.metrics?.setGauge('queue_depth', 'Current in-memory ingestion queue depth', this.length);
    }
    return batch;
  }

  /** Resolves when the next enqueue happens or the timeout elapses. */
  private waitForNotify(timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      const waiter = (): void => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) {
          this.waiters.splice(index, 1);
        }
        resolve();
      }, Math.max(1, timeoutMs));
      this.waiters.push(waiter);
    });
  }

  /**
   * Resolves when `length >= target` or `timeoutMs` elapses. Used by the batch
   * writer to fill a window without busy waiting.
   */
  async waitForCount(target: number, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (this.length < target) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return;
      }
      await this.waitForNotify(remaining);
    }
  }

  /** Wakes every waiting batch loop (used on stop). */
  wakeAll(): void {
    if (this.waiters.length === 0) {
      return;
    }
    const waiters = this.waiters;
    this.waiters = [];
    for (const waiter of waiters) {
      waiter();
    }
  }
}
