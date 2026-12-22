export interface IngestEvent {
  tenantId: string;
  eventId: string;
  idempotencyKey: string;
  eventType: string;
  occurredAt: string;
  receivedAt: string;
  payload: unknown;
  approxBytes: number;
}

export interface EventRecord {
  tenantId: string;
  eventId: string;
  eventType: string;
  occurredAt: string;
  receivedAt: string;
  payload: unknown;
}

export interface DlqEntry {
  tenantId: string;
  eventId: string;
  eventType: string;
  reason: string;
  error: string;
  payload: unknown;
  failedAt: string;
}

export interface BatchWriteResult {
  inserted: number;
  duplicates: number;
}

/**
 * Queue-to-batch-writer contract.
 *
 * - `writeBatch` MUST be idempotent on (tenantId, eventId): re-delivery of the
 *   same batch must skip existing rows (SQL: ON CONFLICT DO NOTHING) and report
 *   those rows as `duplicates` rather than failing.
 * - `writeDlq` stores rejected batches separately from the main event table so
 *   poison/failed batches never block later flushes.
 * - `listDlq` powers `GET /dlq` and must itself be bounded by `limit`.
 */
export interface BatchSink {
  writeBatch(events: EventRecord[]): Promise<BatchWriteResult>;
  writeDlq(entries: DlqEntry[]): Promise<void>;
  listDlq(limit: number): Promise<DlqEntry[]>;
  close?(): Promise<void>;
}
