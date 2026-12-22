import { TenantPolicy } from '../config';

export type PolicyRejection = {
  allowed: false;
  status: 403 | 413;
  code: 'unknown_tenant' | 'tenant_disabled' | 'event_type_not_allowed' | 'payload_too_large';
  message: string;
};

export type PolicyDecision =
  | { allowed: true; tenantId: string; policy: TenantPolicy }
  | PolicyRejection;

/**
 * Linear wildcard matcher: supports "*", exact types, and "prefix.*".
 * No regex is used so a hostile pattern cannot cause backtracking.
 */
export function isEventTypeAllowed(allowed: readonly string[], eventType: string): boolean {
  for (const pattern of allowed) {
    if (pattern === '*') {
      return true;
    }
    if (pattern.endsWith('.*')) {
      const prefix = pattern.slice(0, -1); // keep trailing dot
      if (eventType.startsWith(prefix)) {
        return true;
      }
    } else if (pattern === eventType) {
      return true;
    }
  }
  return false;
}

export function evaluateTenantPolicy(
  policies: Record<string, TenantPolicy>,
  tenantId: string,
  eventType: string,
  bodyBytes: number
): PolicyDecision {
  const policy = policies[tenantId];
  if (!policy) {
    return {
      allowed: false,
      status: 403,
      code: 'unknown_tenant',
      message: `Unknown tenant "${tenantId}"`,
    };
  }
  if (!policy.enabled) {
    return {
      allowed: false,
      status: 403,
      code: 'tenant_disabled',
      message: `Tenant "${tenantId}" is disabled`,
    };
  }
  if (bodyBytes > policy.maxBodyBytes) {
    return {
      allowed: false,
      status: 413,
      code: 'payload_too_large',
      message: `Payload exceeds tenant limit of ${policy.maxBodyBytes} bytes`,
    };
  }
  if (!isEventTypeAllowed(policy.allowedEventTypes, eventType)) {
    return {
      allowed: false,
      status: 403,
      code: 'event_type_not_allowed',
      message: `Event type "${eventType}" is not allowed for tenant "${tenantId}"`,
    };
  }
  return { allowed: true, tenantId, policy };
}
