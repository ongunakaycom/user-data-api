import { describe, expect, it } from 'vitest';
import { isTokenLike, validateEnvelope } from './validation';

const body = (value: unknown): Buffer => Buffer.from(JSON.stringify(value), 'utf8');

describe('validateEnvelope', () => {
  it('accepts a valid event envelope', () => {
    const result = validateEnvelope(
      body({ id: 'evt-1', type: 'order.created', occurredAt: '2026-01-02T03:04:05Z', data: { orderId: 7 } })
    );
    expect(result).toEqual({
      ok: true,
      eventType: 'order.created',
      eventId: 'evt-1',
      occurredAt: '2026-01-02T03:04:05.000Z',
      payload: { orderId: 7 },
    });
  });

  it('accepts a minimal envelope without optional fields', () => {
    const result = validateEnvelope(body({ type: 'telemetry.cpu', data: [1, 2, 3] }));
    expect(result.ok).toBe(true);
  });

  it('rejects empty and malformed bodies', () => {
    expect(validateEnvelope(Buffer.alloc(0))).toMatchObject({ ok: false, status: 400, code: 'empty_body' });
    expect(validateEnvelope(Buffer.from('{nope'))).toMatchObject({ ok: false, status: 400, code: 'invalid_json' });
    expect(validateEnvelope(body([1, 2]))).toMatchObject({ ok: false, status: 422, code: 'invalid_envelope' });
  });

  it('rejects malformed type, data, id and occurredAt', () => {
    expect(validateEnvelope(body({ data: {} }))).toMatchObject({ ok: false, status: 422 });
    expect(validateEnvelope(body({ type: 'bad type!', data: {} }))).toMatchObject({ ok: false, status: 422 });
    expect(validateEnvelope(body({ type: 'order.created' }))).toMatchObject({ ok: false, status: 422 });
    expect(validateEnvelope(body({ type: 'order.created', data: null }))).toMatchObject({ ok: false, status: 422 });
    expect(validateEnvelope(body({ type: 'order.created', data: {}, id: 'has space' }))).toMatchObject({
      ok: false,
      status: 422,
    });
    expect(validateEnvelope(body({ type: 'order.created', data: {}, occurredAt: 'not-a-date' }))).toMatchObject({
      ok: false,
      status: 422,
    });
  });

  it('bounds token-like strings without catastrophic backtracking', () => {
    expect(isTokenLike('a'.repeat(128), 128)).toBe(true);
    expect(isTokenLike('a'.repeat(129), 128)).toBe(false);
    expect(isTokenLike('a'.repeat(10000) + '!', 128)).toBe(false);
    expect(isTokenLike('tenant/../../etc', 64)).toBe(false);
  });
});
