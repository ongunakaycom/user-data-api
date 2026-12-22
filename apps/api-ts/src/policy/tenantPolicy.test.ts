import { describe, expect, it } from 'vitest';
import { DEFAULT_TENANT_POLICIES, parseTenantPolicies } from '../config';
import { evaluateTenantPolicy, isEventTypeAllowed } from './tenantPolicy';

describe('tenant policy', () => {
  it('supports exact, prefix wildcard and global wildcard event types', () => {
    expect(isEventTypeAllowed(['order.created'], 'order.created')).toBe(true);
    expect(isEventTypeAllowed(['order.created'], 'order.deleted')).toBe(false);
    expect(isEventTypeAllowed(['telemetry.*'], 'telemetry.cpu.usage')).toBe(true);
    expect(isEventTypeAllowed(['telemetry.*'], 'telemetry')).toBe(false);
    expect(isEventTypeAllowed(['telemetry.*'], 'telemetryX.cpu')).toBe(false);
    expect(isEventTypeAllowed(['*'], 'anything.at.all')).toBe(true);
  });

  it('rejects unknown and disabled tenants', () => {
    expect(evaluateTenantPolicy(DEFAULT_TENANT_POLICIES, 'unknown', 'order.created', 10)).toMatchObject({
      allowed: false,
      status: 403,
      code: 'unknown_tenant',
    });
    const policies = { acme: { enabled: false, allowedEventTypes: ['*'], maxBodyBytes: 1024 } };
    expect(evaluateTenantPolicy(policies, 'acme', 'order.created', 10)).toMatchObject({
      allowed: false,
      status: 403,
      code: 'tenant_disabled',
    });
  });

  it('enforces tenant event type allowlists and payload limits', () => {
    expect(evaluateTenantPolicy(DEFAULT_TENANT_POLICIES, 'globex', 'order.created', 100).allowed).toBe(true);
    expect(evaluateTenantPolicy(DEFAULT_TENANT_POLICIES, 'globex', 'user.deleted', 100)).toMatchObject({
      allowed: false,
      status: 403,
      code: 'event_type_not_allowed',
    });
    expect(
      evaluateTenantPolicy(
        { acme: { enabled: true, allowedEventTypes: ['*'], maxBodyBytes: 100 } },
        'acme',
        'order.created',
        101
      )
    ).toMatchObject({ allowed: false, status: 413, code: 'payload_too_large' });
  });

  it('parses TENANT_POLICIES JSON and rejects malformed config', () => {
    const policies = parseTenantPolicies(
      JSON.stringify({ acme: { allowedEventTypes: ['order.*'], maxBodyBytes: 2048 } })
    );
    expect(policies.acme).toEqual({ enabled: true, allowedEventTypes: ['order.*'], maxBodyBytes: 2048 });
    expect(() => parseTenantPolicies('[]')).toThrow();
    expect(() => parseTenantPolicies('{"acme":{"allowedEventTypes":"*"}}')).toThrow();
  });
});
