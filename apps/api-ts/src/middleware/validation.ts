import { Request, Response, NextFunction } from 'express';
import { AppConfig } from '../config';
import { MetricsRegistry } from '../metrics';
import { evaluateTenantPolicy } from '../policy/tenantPolicy';
import { IngestEvent } from '../sinks/types';

declare global {
  namespace Express {
    interface Request {
      ingestEvent?: IngestEvent;
    }
  }
}

export type EnvelopeResult =
  | {
      ok: true;
      eventType: string;
      eventId?: string;
      occurredAt?: string;
      payload: unknown;
    }
  | { ok: false; status: 400 | 422; code: string; message: string };

const TOKEN_CHARS = /^[A-Za-z0-9_.:-]+$/;

export function isTokenLike(value: string, maxLength: number): boolean {
  return value.length > 0 && value.length <= maxLength && TOKEN_CHARS.test(value);
}

/** Linear-time validation of the JSON webhook/telemetry envelope. */
export function validateEnvelope(rawBody: Buffer): EnvelopeResult {
  if (rawBody.length === 0) {
    return { ok: false, status: 400, code: 'empty_body', message: 'Request body is required' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return { ok: false, status: 400, code: 'invalid_json', message: 'Body must be valid JSON' };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, status: 422, code: 'invalid_envelope', message: 'Body must be a JSON object' };
  }
  const record = parsed as Record<string, unknown>;

  const eventType = record.type;
  if (typeof eventType !== 'string' || !isTokenLike(eventType, 128)) {
    return {
      ok: false,
      status: 422,
      code: 'invalid_envelope',
      message: 'Field "type" must be a token-like string (1-128 chars: letters, digits, _ . : -)',
    };
  }

  if (!('data' in record) || record.data === null || typeof record.data !== 'object') {
    return {
      ok: false,
      status: 422,
      code: 'invalid_envelope',
      message: 'Field "data" must be a JSON object or array',
    };
  }

  let eventId: string | undefined;
  if (record.id !== undefined) {
    if (typeof record.id !== 'string' || !isTokenLike(record.id, 128)) {
      return {
        ok: false,
        status: 422,
        code: 'invalid_envelope',
        message: 'Field "id" must be a token-like string (1-128 chars)',
      };
    }
    eventId = record.id;
  }

  let occurredAt: string | undefined;
  if (record.occurredAt !== undefined) {
    if (
      typeof record.occurredAt !== 'string' ||
      record.occurredAt.length > 64 ||
      !Number.isFinite(Date.parse(record.occurredAt))
    ) {
      return {
        ok: false,
        status: 422,
        code: 'invalid_envelope',
        message: 'Field "occurredAt" must be an ISO-8601 timestamp',
      };
    }
    occurredAt = new Date(record.occurredAt).toISOString();
  }

  return { ok: true, eventType, eventId, occurredAt, payload: record.data };
}

function headerValue(req: Request, name: string): string | undefined {
  // Express req.get() returns a single string (duplicate headers are joined)
  // or undefined, never the string[] shape of req.headers[name].
  const value = req.get(name);
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function rawBodyBytes(body: unknown): Buffer {
  // Express json/raw parsers can expose request bodies as strings, arrays or
  // Buffers depending on middleware. Narrow explicitly so URL/body parameter
  // tampering cannot create string-vs-array type confusion.
  if (typeof body === 'string') {
    return Buffer.from(body, 'utf8');
  }
  if (Array.isArray(body)) {
    return Buffer.alloc(0);
  }
  if (Buffer.isBuffer(body)) {
    return body;
  }
  return Buffer.alloc(0);
}

function reject(
  res: Response,
  metrics: MetricsRegistry | undefined,
  status: number,
  code: string,
  message: string
): void {
  metrics?.inc('ingest_events_rejected_total', 'Ingest requests rejected before enqueue', 1, {
    reason: code,
  });
  res.status(status).json({ error: message, code });
}

export function createValidateMiddleware(config: AppConfig, metrics?: MetricsRegistry) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const tenantId = headerValue(req, 'x-tenant-id');
    if (!tenantId) {
      reject(res, metrics, 400, 'missing_tenant', 'Header "x-tenant-id" is required');
      return;
    }
    if (!isTokenLike(tenantId, 64)) {
      reject(res, metrics, 400, 'invalid_tenant', 'Header "x-tenant-id" is malformed');
      return;
    }

    const idempotencyKey = headerValue(req, 'idempotency-key');
    if (!idempotencyKey) {
      reject(res, metrics, 400, 'missing_idempotency_key', 'Header "Idempotency-Key" is required');
      return;
    }
    if (!isTokenLike(idempotencyKey, 128)) {
      reject(res, metrics, 400, 'invalid_idempotency_key', 'Header "Idempotency-Key" is malformed');
      return;
    }

    const rawBody = rawBodyBytes(req.body);
    const envelope = validateEnvelope(rawBody);
    if (!envelope.ok) {
      reject(res, metrics, envelope.status, envelope.code, envelope.message);
      return;
    }

    const policy = evaluateTenantPolicy(config.tenantPolicies, tenantId, envelope.eventType, rawBody.length);
    if (!policy.allowed) {
      reject(res, metrics, policy.status, policy.code, policy.message);
      return;
    }

    const receivedAt = new Date().toISOString();
    req.ingestEvent = {
      tenantId,
      eventId: envelope.eventId ?? idempotencyKey,
      idempotencyKey,
      eventType: envelope.eventType,
      occurredAt: envelope.occurredAt ?? receivedAt,
      receivedAt,
      payload: envelope.payload,
      approxBytes: rawBody.length,
    };
    next();
  };
}

/** Shared-secret check for requests arriving from edge-rust (optional). */
export function createEdgeAuthMiddleware(token: string | undefined) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!token) {
      next();
      return;
    }
    const provided = headerValue(req, 'x-edge-auth-token');
    if (provided !== token) {
      res.status(401).json({ error: 'Unauthorized edge call', code: 'invalid_edge_token' });
      return;
    }
    next();
  };
}
