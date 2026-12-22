import { AppConfig, DEFAULT_TENANT_POLICIES } from './config';
import { IngestEvent } from './sinks/types';

export function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 0,
    queueMaxSize: 100,
    batchMaxEvents: 50,
    batchWindowMs: 20,
    batchMaxBytes: 1024 * 1024,
    maxBodyBytes: 1024 * 1024,
    tenantPolicies: DEFAULT_TENANT_POLICIES,
    edgeAuthToken: undefined,
    databaseUrl: undefined,
    dbStatementTimeoutMs: 2000,
    dbPoolMax: 5,
    dlqListLimit: 100,
    ...overrides,
  };
}

export function makeEvent(overrides: Partial<IngestEvent> = {}): IngestEvent {
  const receivedAt = new Date().toISOString();
  return {
    tenantId: 'acme',
    eventId: 'evt-1',
    idempotencyKey: 'evt-1',
    eventType: 'order.created',
    occurredAt: receivedAt,
    receivedAt,
    payload: { orderId: 1 },
    approxBytes: 32,
    ...overrides,
  };
}
