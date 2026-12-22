import cors, { CorsOptions } from 'cors';
import { RequestHandler } from 'express';

/**
 * Parses `CORS_ORIGIN` as a comma-separated list of explicit origins.
 * Wildcard entries are rejected so cross-origin access must always name the
 * exact scheme + host + port that is allowed.
 */
export function parseCorsOrigins(raw: string | undefined): string[] {
  if (!raw) {
    return [];
  }
  const origins = new Set<string>();
  for (const part of raw.split(',')) {
    const value = part.trim();
    if (!value || value.includes('*')) {
      continue;
    }
    try {
      const url = new URL(value);
      const isHttp = url.protocol === 'http:' || url.protocol === 'https:';
      // The configured value must be a bare origin (no path/query/hash).
      if (isHttp && url.origin === value.replace(/\/$/, '')) {
        origins.add(url.origin);
      }
    } catch {
      // Ignore malformed entries instead of widening access.
    }
  }
  return [...origins];
}

/**
 * Returns CORS middleware for the configured allowlist, or `null` when no
 * explicit origins are configured (same-origin only; no CORS headers).
 */
export function createCorsMiddleware(raw: string | undefined): RequestHandler | null {
  const origins = parseCorsOrigins(raw);
  if (origins.length === 0) {
    return null;
  }
  const options: CorsOptions = {
    origin: (origin, callback) => {
      // Requests without an Origin header (same-origin/curl) are not CORS.
      if (!origin || origins.includes(origin)) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  };
  return cors(options);
}
