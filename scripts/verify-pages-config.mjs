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
const llmsRuleIndex = redirects.findIndex((line) => /^\/llms\.txt\s+\/llms\.txt\s+200$/.test(line));
const openapiRuleIndex = redirects.findIndex((line) => /^\/openapi\.yaml\s+\/openapi\.yaml\s+200$/.test(line));
const spaRuleIndex = redirects.findIndex((line) => /^\/\*\s+\/index\.html\s+200$/.test(line));
if (telemetryRuleIndex === -1) {
  problems.push('_redirects must pin /telemetry/* to /telemetry/:splat 200');
}
if (llmsRuleIndex === -1) {
  problems.push('_redirects must pin /llms.txt to /llms.txt 200');
}
if (openapiRuleIndex === -1) {
  problems.push('_redirects must pin /openapi.yaml to /openapi.yaml 200');
}
if (spaRuleIndex === -1) {
  problems.push('_redirects must keep the SPA fallback /* /index.html 200');
}
const pinnedRuleIndexes = [telemetryRuleIndex, llmsRuleIndex, openapiRuleIndex].filter((i) => i !== -1);
for (const index of pinnedRuleIndexes) {
  if (index > spaRuleIndex) {
    problems.push('_redirects must place pinned static rules before the /* SPA fallback');
  }
}
if (redirects.some((line) => /^\/telemetry\/.*\/index\.html/.test(line))) {
  problems.push('_redirects must never rewrite /telemetry/* to index.html');
}
if (redirects.some((line) => /^\/llms\.txt.*\/index\.html/.test(line))) {
  problems.push('_redirects must never rewrite /llms.txt to index.html');
}
if (redirects.some((line) => /^\/openapi\.yaml.*\/index\.html/.test(line))) {
  problems.push('_redirects must never rewrite /openapi.yaml to index.html');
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

const pinnedTextPaths = ['/llms.txt', '/openapi.yaml'];
for (const pattern of pinnedTextPaths) {
  const rule = headers.find((r) => r.pattern === pattern);
  if (!rule) {
    problems.push(`_headers must define a ${pattern} rule`);
    continue;
  }
  const contentType = rule.headers.get('content-type') ?? '';
  if (!/^text\/plain\b/i.test(contentType) || !/charset=utf-8/i.test(contentType)) {
    problems.push(`_headers ${pattern} must set Content-Type: text/plain; charset=utf-8`);
  }
  if (!rule.headers.has('x-content-type-options')) {
    problems.push(`_headers ${pattern} must set X-Content-Type-Options: nosniff`);
  }
  const cacheControl = rule.headers.get('cache-control') ?? '';
  if (!/public/i.test(cacheControl) || !/max-age=\d+/i.test(cacheControl)) {
    problems.push(`_headers ${pattern} must set an explicit public Cache-Control max-age`);
  }
  if (/no-store|no-cache/i.test(cacheControl)) {
    problems.push(`_headers ${pattern} should allow edge caching of deterministic text`);
  }
}

const wildcard = headers.find((rule) => rule.pattern === '/*');
if (wildcard && wildcard.headers.has('cache-control')) {
  problems.push('_headers /* must not override the isolated /telemetry/* cache policy');
}
if (wildcard) {
  const csp = wildcard.headers.get('content-security-policy') ?? '';
  if (!/frame-ancestors 'none'/i.test(csp)) {
    problems.push('_headers /* must set Content-Security-Policy frame-ancestors none');
  }
  if (!/tools=\(self\)/i.test(wildcard.headers.get('permissions-policy') ?? '')) {
    problems.push('_headers /* must set Permissions-Policy: tools=(self)');
  }
  if (!/^strict-origin-when-cross-origin$/i.test(wildcard.headers.get('referrer-policy') ?? '')) {
    problems.push('_headers /* must set Referrer-Policy: strict-origin-when-cross-origin');
  }
}

// robots.txt must exist and allow agent discovery paths.
const robotsPath = path.join(PUBLIC_DIR, 'robots.txt');
try {
  const robots = await readFile(robotsPath, 'utf8');
  if (!/User-agent:\s*\*/i.test(robots)) {
    problems.push('robots.txt must contain a User-agent: * rule');
  }
  if (!/Allow:\s*\/llms\.txt/i.test(robots)) {
    problems.push('robots.txt must Allow: /llms.txt');
  }
  if (!/Sitemap:/i.test(robots)) {
    problems.push('robots.txt must declare a Sitemap: URL');
  }
} catch {
  problems.push('robots.txt is missing from public/');
}

// sitemap.xml must exist and list the canonical static URLs.
const sitemapPath = path.join(PUBLIC_DIR, 'sitemap.xml');
try {
  const sitemap = await readFile(sitemapPath, 'utf8');
  if (!/<urlset[^>]*>/i.test(sitemap)) {
    problems.push('sitemap.xml must contain a <urlset> element');
  }
  if (!/<loc>https:\/\/user-data-api-sim\.pages\.dev\/<\/loc>/.test(sitemap)) {
    problems.push('sitemap.xml must list the canonical homepage URL');
  }
  if (!/<loc>.*llms\.txt<\/loc>/.test(sitemap)) {
    problems.push('sitemap.xml must list /llms.txt');
  }
  if (!/<loc>.*openapi\.yaml<\/loc>/.test(sitemap)) {
    problems.push('sitemap.xml must list /openapi.yaml');
  }
} catch {
  problems.push('sitemap.xml is missing from public/');
}

if (problems.length > 0) {
  console.error('Cloudflare Pages configuration is invalid:');
  for (const problem of problems) {
    console.error(`  - ${problem}`);
  }
  process.exit(1);
}

console.log('Cloudflare Pages routing/headers isolate /telemetry/* from SPA rewrites.');
