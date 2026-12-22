import { once } from 'node:events';
import { Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { createApp, CreateAppOptions } from './app';
import { AppConfig, DEFAULT_TENANT_POLICIES } from './config';
import { MemorySink } from './sinks/memorySink';
import { BatchSink, BatchWriteResult, DlqEntry, EventRecord } from './sinks/types';
import { makeConfig } from './testing';

interface TestServer {
  baseUrl: string;
  context: ReturnType<typeof createApp>;
  close: () => Promise<void>;
}

async function startApp(config: AppConfig, options: CreateAppOptions = {}): Promise<TestServer> {
  const context = createApp(config, options);
  const server: Server = context.app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    context,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await context.writer.stop();
      await context.sink.close?.();
    },
  };
}

function postEvent(baseUrl: string, payload: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${baseUrl}/v1/events`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-tenant-id': 'acme',
      'idempotency-key': 'key-1',
      ...headers,
    },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
}

const sampleEvent = {
  id: 'evt-100',
  type: 'order.created',
  occurredAt: '2026-01-02T03:04:05Z',
  data: { orderId: 100, total: 42.5 },
};

describe('api-ts ingestion HTTP surface', () => {
  it('accepts a valid event, batches it, and reports status and metrics', async () => {
    const sink = new MemorySink();
    const server = await startApp(makeConfig(), { sink });
    try {
      const response = await postEvent(server.baseUrl, sampleEvent);
      expect(response.status).toBe(202);
      await expect(response.json()).resolves.toMatchObject({
        accepted: true,
        status: 'queued',
        eventId: 'evt-100',
        tenantId: 'acme',
      });

      const flush = await server.context.writer.flushAll();
      expect(flush).toEqual({ batches: 1, events: 1, inserted: 1, duplicates: 0, dlq: 0 });
      expect(sink.eventCount).toBe(1);
      expect(sink.getEvents()[0]).toMatchObject({
        tenantId: 'acme',
        eventId: 'evt-100',
        eventType: 'order.created',
        occurredAt: '2026-01-02T03:04:05.000Z',
        payload: { orderId: 100, total: 42.5 },
      });

      const status = await fetch(`${server.baseUrl}/status`);
      expect(status.status).toBe(200);
      await expect(status.json()).resolves.toMatchObject({
        status: 'ok',
        queue: { depth: 0, capacity: 100, batchMaxEvents: 50, batchWindowMs: 20 },
        sink: 'memory',
        writer: { batches: 1, events: 1, inserted: 1, duplicates: 0, dlq: 0 },
      });

      const metrics = await (await fetch(`${server.baseUrl}/metrics`)).text();
      expect(metrics).toContain('queue_depth 0');
      expect(metrics).toContain('# TYPE batch_flush_ms gauge');
      expect(metrics).toContain('# TYPE rss_bytes gauge');
      expect(metrics).toContain('batch_events_written_total 1');
      expect(metrics).toContain('batch_flushes_total{result="ok"} 1');
      expect(metrics).toContain('ingest_events_accepted_total 1');

      // Same event again: accepted to the queue, but the sink's ON CONFLICT
      // semantics skip the duplicate row at write time.
      const replay = await postEvent(server.baseUrl, sampleEvent, { 'idempotency-key': 'key-2' });
      expect(replay.status).toBe(202);
      const secondFlush = await server.context.writer.flushAll();
      expect(secondFlush).toMatchObject({ inserted: 0, duplicates: 1 });
      expect(sink.eventCount).toBe(1);
    } finally {
      await server.close();
    }
  });

  it('rejects malformed requests and tenant policy violations with specific codes', async () => {
    const policies = {
      ...DEFAULT_TENANT_POLICIES,
      globex: { enabled: true, allowedEventTypes: ['order.created'], maxBodyBytes: 128 },
      disabled: { enabled: false, allowedEventTypes: ['*'], maxBodyBytes: 1024 },
    };
    const server = await startApp(makeConfig({ tenantPolicies: policies }));
    try {
      const expectations: Array<[Promise<Response>, number, string]> = [
        [postEvent(server.baseUrl, sampleEvent, { 'x-tenant-id': '' }), 400, 'missing_tenant'],
        [postEvent(server.baseUrl, sampleEvent, { 'idempotency-key': '' }), 400, 'missing_idempotency_key'],
        [postEvent(server.baseUrl, sampleEvent, { 'idempotency-key': 'bad key!' }), 400, 'invalid_idempotency_key'],
        [postEvent(server.baseUrl, '{not-json'), 400, 'invalid_json'],
        [postEvent(server.baseUrl, { type: 'order.created' }), 422, 'invalid_envelope'],
        [postEvent(server.baseUrl, sampleEvent, { 'x-tenant-id': 'nobody' }), 403, 'unknown_tenant'],
        [postEvent(server.baseUrl, sampleEvent, { 'x-tenant-id': 'disabled' }), 403, 'tenant_disabled'],
        [
          postEvent(server.baseUrl, { type: 'user.deleted', data: { id: 1 } }, { 'x-tenant-id': 'globex' }),
          403,
          'event_type_not_allowed',
        ],
        [
          postEvent(
            server.baseUrl,
            { type: 'order.created', data: { padding: 'x'.repeat(200) } },
            { 'x-tenant-id': 'globex' }
          ),
          413,
          'payload_too_large',
        ],
      ];
      for (const [promise, status, code] of expectations) {
        const response = await promise;
        expect(response.status).toBe(status);
        await expect(response.json()).resolves.toMatchObject({ code });
      }
    } finally {
      await server.close();
    }
  });

  it('enforces the optional shared edge token', async () => {
    const server = await startApp(makeConfig({ edgeAuthToken: 'super-secret' }));
    try {
      const unauthorized = await postEvent(server.baseUrl, sampleEvent);
      expect(unauthorized.status).toBe(401);
      await expect(unauthorized.json()).resolves.toMatchObject({ code: 'invalid_edge_token' });

      const wrong = await postEvent(server.baseUrl, sampleEvent, { 'x-edge-auth-token': 'nope' });
      expect(wrong.status).toBe(401);

      const authorized = await postEvent(server.baseUrl, sampleEvent, { 'x-edge-auth-token': 'super-secret' });
      expect(authorized.status).toBe(202);
    } finally {
      await server.close();
    }
  });

  it('returns 503 with Retry-After when the bounded queue is full', async () => {
    const server = await startApp(makeConfig({ queueMaxSize: 1 }));
    try {
      const first = await postEvent(server.baseUrl, sampleEvent);
      expect(first.status).toBe(202);
      const second = await postEvent(server.baseUrl, sampleEvent, { 'idempotency-key': 'key-2' });
      expect(second.status).toBe(503);
      expect(second.headers.get('retry-after')).toBe('1');
      await expect(second.json()).resolves.toMatchObject({
        code: 'queue_full',
        retryAfterSeconds: 1,
        queueDepth: 1,
      });
      const status = await (await fetch(`${server.baseUrl}/status`)).json();
      expect(status).toMatchObject({ queue: { depth: 1, capacity: 1 } });
    } finally {
      await server.close();
    }
  });

  it('separates failed batches into the DLQ and exposes them via /dlq', async () => {
    class FailingBatchSink implements BatchSink {
      dlq = new MemorySink();
      async writeBatch(_events: EventRecord[]): Promise<BatchWriteResult> {
        throw new Error('statement timeout');
      }
      async writeDlq(entries: DlqEntry[]): Promise<void> {
        await this.dlq.writeDlq(entries);
      }
      async listDlq(limit: number): Promise<DlqEntry[]> {
        return this.dlq.listDlq(limit);
      }
    }
    const sink = new FailingBatchSink();
    const server = await startApp(makeConfig(), { sink });
    try {
      const accepted = await postEvent(server.baseUrl, sampleEvent);
      expect(accepted.status).toBe(202);
      await server.context.writer.flushAll();

      const dlqResponse = await fetch(`${server.baseUrl}/dlq?limit=10`);
      expect(dlqResponse.status).toBe(200);
      const dlq = (await dlqResponse.json()) as { count: number; entries: DlqEntry[] };
      expect(dlq.count).toBe(1);
      expect(dlq.entries[0]).toMatchObject({
        tenantId: 'acme',
        eventId: 'evt-100',
        eventType: 'order.created',
        reason: 'batch_write_failed',
        error: 'statement timeout',
      });

      const status = await (await fetch(`${server.baseUrl}/status`)).json();
      expect(status).toMatchObject({ queue: { depth: 0 }, writer: { dlq: 1, failures: 1 } });
      const metrics = await (await fetch(`${server.baseUrl}/metrics`)).text();
      expect(metrics).toContain('dlq_events_total 1');
      expect(metrics).toContain('batch_write_failures_total 1');
    } finally {
      await server.close();
    }
  });

  it('serves health checks and a JSON 404', async () => {
    const server = await startApp(makeConfig());
    try {
      expect((await fetch(`${server.baseUrl}/health`)).status).toBe(200);
      const notFound = await fetch(`${server.baseUrl}/nope`);
      expect(notFound.status).toBe(404);
      await expect(notFound.json()).resolves.toMatchObject({ code: 'not_found' });
    } finally {
      await server.close();
    }
  });
});
