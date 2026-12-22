#!/usr/bin/env node
/**
 * Verifies the Cloudflare Pages routing/headers contract for apps/web-sim.
 *
 * The static UI is the always-on Replay Production surface: telemetry JSON
 * must be served directly from /telemetry/* never through the SPA fallback.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT, 'apps', 'web-sim', 'public');

function stripComments(contents) {
  return contents
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
}

function parseHeaders(contents) {
  const rules = [];
  let current = null;
  for (const line of contents.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      current = { pattern: trimmed, headers: new Map() };
      rules.push(current);
      continue;
    }
    const separator = trimmed.indexOf(':');
    if (separator === -1 || !current) {
      throw new Error(`Malformed _headers line: ${line}`);
    }
    current.headers.set(trimmed.slice(0, separator).trim().toLowerCase(), trimmed.slice(separator + 1).trim());
  }
  return rules;
}

const problems = [];
const redirects = stripComments(await readFile(path.join(PUBLIC_DIR, '_redirects'), 'utf8'));
const headers = parseHeaders(await readFile(path.join(PUBLIC_DIR, '_headers'), 'utf8'));

const telemetryRuleIndex = redirects.findIndex((line) => /^\/telemetry\/\*\s+\/telemetry\/:splat\s+200$/.test(line));
const spaRuleIndex = redirects.findIndex((line) => /^\/\*\s+\/index\.html\s+200$/.test(line));
if (telemetryRuleIndex === -1) {
  problems.push('_redirects must pin /telemetry/* to /telemetry/:splat 200');
}
if (spaRuleIndex === -1) {
  problems.push('_redirects must keep the SPA fallback /* /index.html 200');
}
if (telemetryRuleIndex !== -1 && spaRuleIndex !== -1 && telemetryRuleIndex > spaRuleIndex) {
  problems.push('_redirects must place the /telemetry/* rule before the /* SPA fallback');
}
if (redirects.some((line) => /^\/telemetry\/.*\/index\.html/.test(line))) {
  problems.push('_redirects must never rewrite /telemetry/* to index.html');
}

const telemetryHeaders = headers.find((rule) => rule.pattern === '/telemetry/*');
if (!telemetryHeaders) {
  problems.push('_headers must define a /telemetry/* rule');
} else {
  const contentType = telemetryHeaders.headers.get('content-type') ?? '';
  const cacheControl = telemetryHeaders.headers.get('cache-control') ?? '';
  if (!/^application\/json\b/i.test(contentType)) {
    problems.push('_headers /telemetry/* must set Content-Type: application/json');
  }
  if (!/public/i.test(cacheControl) || !/max-age=\d+/i.test(cacheControl)) {
    problems.push('_headers /telemetry/* must set an explicit public Cache-Control max-age');
  }
  if (/no-store|no-cache/i.test(cacheControl)) {
    problems.push('_headers /telemetry/* should allow edge caching of deterministic JSON');
  }
}

const indexHeaders = headers.find((rule) => rule.pattern === '/index.html');
if (!indexHeaders || !/no-cache|must-revalidate|max-age=0/i.test(indexHeaders.headers.get('cache-control') ?? '')) {
  problems.push('_headers /index.html must prevent stale SPA shell caching');
}

const wildcard = headers.find((rule) => rule.pattern === '/*');
if (wildcard && wildcard.headers.has('cache-control')) {
  problems.push('_headers /* must not override the isolated /telemetry/* cache policy');
}

if (problems.length > 0) {
  console.error('Cloudflare Pages configuration is invalid:');
  for (const problem of problems) {
    console.error(`  - ${problem}`);
  }
  process.exit(1);
}

console.log('Cloudflare Pages routing/headers isolate /telemetry/* from SPA rewrites.');
