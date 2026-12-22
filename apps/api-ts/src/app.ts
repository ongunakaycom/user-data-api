import express, { Express, NextFunction, Request, Response } from 'express';
import { AppConfig } from './config';
import { createMetrics, MetricsRegistry } from './metrics';
import { createEdgeAuthMiddleware, createValidateMiddleware } from './middleware/validation';
import { BatchWriter } from './services/batchWriter';
import { IngestionQueue } from './services/queueService';
import { MemorySink } from './sinks/memorySink';
import { PgSink } from './sinks/pgSink';
import { BatchSink } from './sinks/types';

export interface CreateAppOptions {
  sink?: BatchSink;
  queue?: IngestionQueue;
  metrics?: MetricsRegistry;
  writer?: BatchWriter;
}

export interface AppContext {
  app: Express;
  config: AppConfig;
  metrics: MetricsRegistry;
  queue: IngestionQueue;
  sink: BatchSink;
  writer: BatchWriter;
}

export function createSink(config: AppConfig): BatchSink {
  if (config.databaseUrl) {
    return new PgSink(config.databaseUrl, {
      statementTimeoutMs: config.dbStatementTimeoutMs,
      poolMax: config.dbPoolMax,
    });
  }
  return new MemorySink(Math.max(1000, config.dlqListLimit * 10));
}

export function createApp(config: AppConfig, options: CreateAppOptions = {}): AppContext {
  const metrics = options.metrics ?? createMetrics();
  const queue = options.queue ?? new IngestionQueue(config.queueMaxSize, metrics);
  const sink = options.sink ?? createSink(config);
  const writer =
    options.writer ??
    new BatchWriter({
      queue,
      sink,
      maxEvents: config.batchMaxEvents,
      windowMs: config.batchWindowMs,
      maxBytes: config.batchMaxBytes,
      metrics,
    });

  const app = express();
  app.disable('x-powered-by');

  const edgeAuth = createEdgeAuthMiddleware(config.edgeAuthToken);
  const validate = createValidateMiddleware(config, metrics);
  const rawBody = express.raw({ type: () => true, limit: config.maxBodyBytes });

  app.get('/health', (_req: Request, res: Response) => {
    res.json({ status: 'ok' });
  });

  app.get('/ready', (_req: Request, res: Response) => {
    res.json({ status: 'ready' });
  });

  app.get('/metrics', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.status(200).send(metrics.render());
  });

  app.get('/status', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      uptimeSeconds: process.uptime(),
      queue: {
        depth: queue.length,
        capacity: queue.capacity,
        batchMaxEvents: config.batchMaxEvents,
        batchWindowMs: config.batchWindowMs,
      },
      writer: writer.statistics(),
      sink: config.databaseUrl ? 'postgres' : 'memory',
    });
  });

  app.get('/dlq', async (req: Request, res: Response) => {
    const rawLimit = typeof req.query.limit === 'string' ? Number.parseInt(req.query.limit, 10) : NaN;
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(config.dlqListLimit, rawLimit))
      : Math.min(50, config.dlqListLimit);
    try {
      const entries = await sink.listDlq(limit);
      res.json({ count: entries.length, entries });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[api-ts] /dlq read failed:', message);
      res.status(503).json({ error: 'DLQ is unavailable', code: 'dlq_unavailable' });
    }
  });

  app.post('/v1/events', edgeAuth, rawBody, validate, (req: Request, res: Response) => {
    const event = req.ingestEvent;
    if (!event) {
      res.status(500).json({ error: 'Internal Server Error', code: 'missing_event_context' });
      return;
    }
    const enqueued = queue.enqueue(event);
    if (!enqueued.accepted) {
      metrics.inc('ingest_events_rejected_total', 'Ingest requests rejected before enqueue', 1, {
        reason: 'queue_full',
      });
      res.setHeader('Retry-After', '1');
      res.status(503).json({
        error: 'Ingestion queue is full, retry shortly',
        code: 'queue_full',
        retryAfterSeconds: 1,
        queueDepth: enqueued.depth,
      });
      return;
    }
    metrics.inc('ingest_events_accepted_total', 'Events accepted into the bounded queue');
    res.status(202).json({
      accepted: true,
      status: 'queued',
      eventId: event.eventId,
      tenantId: event.tenantId,
      queueDepth: enqueued.depth,
    });
  });

  app.use((req: Request, res: Response) => {
    res.status(404).json({ error: 'Not Found', code: 'not_found', path: req.originalUrl });
  });

  app.use((err: Error & { status?: number; type?: string }, _req: Request, res: Response, _next: NextFunction) => {
    if (err.type === 'entity.too.large' || err.status === 413) {
      res.status(413).json({ error: 'Payload too large', code: 'payload_too_large' });
      return;
    }
    if (typeof err.status === 'number' && err.status >= 400 && err.status < 500) {
      res.status(err.status).json({ error: err.message || 'Bad Request', code: 'bad_request' });
      return;
    }
    console.error('[api-ts] unhandled error:', err.message);
    res.status(500).json({
      error: 'Internal Server Error',
      code: 'internal_error',
      message: process.env.NODE_ENV === 'development' ? err.message : undefined,
    });
  });

  return { app, config, metrics, queue, sink, writer };
}
