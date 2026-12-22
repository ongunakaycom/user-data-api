import { once } from 'node:events';
import { Server } from 'node:http';
import { AddressInfo } from 'node:net';
import express from 'express';
import { describe, expect, it } from 'vitest';
import { createCorsMiddleware, parseCorsOrigins } from './cors';

describe('parseCorsOrigins', () => {
  it('accepts an explicit http(s) origin allowlist', () => {
    expect(parseCorsOrigins('https://app.example.com, http://localhost:5173')).toEqual([
      'https://app.example.com',
      'http://localhost:5173',
    ]);
    expect(parseCorsOrigins('https://app.example.com/')).toEqual(['https://app.example.com']);
  });

  it('ignores wildcards, malformed values, paths and duplicates', () => {
    expect(parseCorsOrigins(undefined)).toEqual([]);
    expect(parseCorsOrigins('')).toEqual([]);
    expect(parseCorsOrigins('*')).toEqual([]);
    expect(parseCorsOrigins('https://*.example.com')).toEqual([]);
    expect(parseCorsOrigins('not a url,ftp://example.com,https://app.example.com/path')).toEqual([]);
    expect(parseCorsOrigins('https://app.example.com, https://app.example.com')).toEqual([
      'https://app.example.com',
    ]);
  });
});

describe('createCorsMiddleware', () => {
  it('returns null when no explicit origins are configured', () => {
    expect(createCorsMiddleware(undefined)).toBeNull();
    expect(createCorsMiddleware('*')).toBeNull();
  });

  it('allows only listed origins and omits CORS headers otherwise', async () => {
    const app = express();
    const middleware = createCorsMiddleware('https://allowed.example,http://localhost:5173');
    expect(middleware).not.toBeNull();
    if (middleware) {
      app.use(middleware);
    }
    app.get('/ping', (_req, res) => {
      res.json({ ok: true });
    });

    const server: Server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${port}/ping`;
    try {
      const allowed = await fetch(url, { headers: { Origin: 'https://allowed.example' } });
      expect(allowed.status).toBe(200);
      expect(allowed.headers.get('access-control-allow-origin')).toBe('https://allowed.example');

      const denied = await fetch(url, { headers: { Origin: 'https://evil.example' } });
      expect(denied.status).toBe(200);
      expect(denied.headers.get('access-control-allow-origin')).toBeNull();

      const noOrigin = await fetch(url);
      expect(noOrigin.status).toBe(200);
      expect(noOrigin.headers.get('access-control-allow-origin')).toBeNull();

      const preflight = await fetch(url, {
        method: 'OPTIONS',
        headers: {
          Origin: 'http://localhost:5173',
          'Access-Control-Request-Method': 'POST',
        },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
