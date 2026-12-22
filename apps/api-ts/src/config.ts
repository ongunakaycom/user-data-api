export type TenantPolicy = {
  enabled: boolean;
  /** Exact event types, "*" for all, or prefix wildcards such as "telemetry.*". */
  allowedEventTypes: string[];
  maxBodyBytes: number;
};

export interface AppConfig {
  port: number;
  /** Hard bound on the in-memory ingestion queue. */
  queueMaxSize: number;
  /** Flush immediately once this many events are buffered (or the window elapses). */
  batchMaxEvents: number;
  /** Windowed batching window in milliseconds. */
  batchWindowMs: number;
  /** Soft byte cap per batch to keep multi-row inserts bounded. */
  batchMaxBytes: number;
  /** Global raw-body cap enforced by express.raw before tenant policy runs. */
  maxBodyBytes: number;
  tenantPolicies: Record<string, TenantPolicy>;
  /** Optional shared secret required from edge-rust (`x-edge-auth-token`). */
  edgeAuthToken?: string;
  databaseUrl?: string;
  /** Postgres statement_timeout applied with SET LOCAL inside each batch tx. */
  dbStatementTimeoutMs: number;
  /** Max connections in the pg pool (size for PgBouncer transaction pooling). */
  dbPoolMax: number;
  /** Upper bound for /dlq responses and the in-memory fallback DLQ. */
  dlqListLimit: number;
}

export const DEFAULT_TENANT_POLICIES: Record<string, TenantPolicy> = {
  acme: { enabled: true, allowedEventTypes: ['*'], maxBodyBytes: 256 * 1024 },
  globex: {
    enabled: true,
    allowedEventTypes: ['order.created', 'order.updated', 'telemetry.*'],
    maxBodyBytes: 128 * 1024,
  },
};

function envInt(env: NodeJS.ProcessEnv, key: string, fallback: number, min = 1): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value < min) {
    return fallback;
  }
  return value;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function parseTenantPolicies(raw: string | undefined): Record<string, TenantPolicy> {
  if (!raw || raw.trim() === '') {
    return DEFAULT_TENANT_POLICIES;
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('TENANT_POLICIES must be a JSON object keyed by tenant id');
  }
  const policies: Record<string, TenantPolicy> = {};
  for (const [tenant, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`TENANT_POLICIES["${tenant}"] must be an object`);
    }
    const candidate = value as Partial<TenantPolicy>;
    const allowed = candidate.allowedEventTypes;
    if (!Array.isArray(allowed) || allowed.some((item) => typeof item !== 'string' || item.length === 0)) {
      throw new Error(`TENANT_POLICIES["${tenant}"].allowedEventTypes must be a string array`);
    }
    policies[tenant] = {
      enabled: candidate.enabled !== false,
      allowedEventTypes: allowed,
      maxBodyBytes:
        typeof candidate.maxBodyBytes === 'number' && candidate.maxBodyBytes > 0
          ? Math.floor(candidate.maxBodyBytes)
          : 256 * 1024,
    };
  }
  return policies;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const databaseUrl = nonEmpty(env.DATABASE_URL);
  const edgeAuthToken = nonEmpty(env.EDGE_AUTH_TOKEN);
  const maxBodyBytes = envInt(env, 'MAX_BODY_BYTES', 1_048_576, 1024);

  return {
    port: envInt(env, 'PORT', 3000, 1),
    queueMaxSize: envInt(env, 'QUEUE_MAX_SIZE', 10_000, 1),
    batchMaxEvents: envInt(env, 'BATCH_MAX_EVENTS', 500, 1),
    batchWindowMs: envInt(env, 'BATCH_WINDOW_MS', 50, 1),
    batchMaxBytes: envInt(env, 'BATCH_MAX_BYTES', 4 * 1024 * 1024, 1024),
    maxBodyBytes,
    tenantPolicies: parseTenantPolicies(env.TENANT_POLICIES),
    edgeAuthToken,
    databaseUrl,
    dbStatementTimeoutMs: envInt(env, 'DB_STATEMENT_TIMEOUT_MS', 2000, 50),
    dbPoolMax: envInt(env, 'DB_POOL_MAX', 10, 1),
    dlqListLimit: envInt(env, 'DLQ_LIST_LIMIT', 100, 1),
  };
}
