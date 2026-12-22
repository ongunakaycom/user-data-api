import { BatchSink, BatchWriteResult, DlqEntry, EventRecord } from './types';

function eventKey(record: { tenantId: string; eventId: string }): string {
  return `${record.tenantId}\u0000${record.eventId}`;
}

/**
 * In-memory sink used for local development without Postgres and for unit
 * tests. It mirrors the SQL idempotency contract: duplicate (tenantId, eventId)
 * pairs are skipped and reported as duplicates.
 */
export class MemorySink implements BatchSink {
  private events = new Map<string, EventRecord>();
  private dlq: DlqEntry[] = [];

  constructor(private readonly maxDlqEntries = 1000) {}

  async writeBatch(events: EventRecord[]): Promise<BatchWriteResult> {
    let inserted = 0;
    let duplicates = 0;
    for (const event of events) {
      const key = eventKey(event);
      if (this.events.has(key)) {
        duplicates += 1;
      } else {
        this.events.set(key, event);
        inserted += 1;
      }
    }
    return { inserted, duplicates };
  }

  async writeDlq(entries: DlqEntry[]): Promise<void> {
    this.dlq.push(...entries);
    if (this.dlq.length > this.maxDlqEntries) {
      this.dlq.splice(0, this.dlq.length - this.maxDlqEntries);
    }
  }

  async listDlq(limit: number): Promise<DlqEntry[]> {
    return this.dlq.slice(-limit).reverse();
  }

  get eventCount(): number {
    return this.events.size;
  }

  get dlqCount(): number {
    return this.dlq.length;
  }

  getEvents(): EventRecord[] {
    return [...this.events.values()];
  }
}
