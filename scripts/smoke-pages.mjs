#!/usr/bin/env node
/**
 * Post-deploy smoke test for the Cloudflare Pages Replay Production site.
 *
 * Verifies the static shell and every allowlisted telemetry artifact return
 * 200 OK, telemetry JSON stays JSON (never rewritten to the SPA index.html),
 * and unknown SPA routes still fall back to the app shell.
 */
const BASE_URL = (process.env.PAGES_BASE_URL ?? 'https://user-data-api-sim.pages.dev').replace(/\/+$/, '');
const MAX_ATTEMPTS = Number.parseInt(process.env.SMOKE_ATTEMPTS ?? '12', 10);
const RETRY_MS = Number.parseInt(process.env.SMOKE_RETRY_MS ?? '5000', 10);
const EXPECTED_ARTIFACTS = ['manifest.json', 'black-friday-webhooks.json', 'telemetry-fleet-reconnect.json'];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function get(path) {
  let lastError;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetch(`${BASE_URL}${path}`, { redirect: 'follow' });
      if (response.status === 200) {
        return response;
      }
      lastError = new Error(`GET ${path} -> HTTP ${response.status}`);
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
    }
    if (attempt < MAX_ATTEMPTS) {
      await sleep(RETRY_MS);
    }
  }
  throw lastError ?? new Error(`GET ${path} failed`);
}

function fail(message) {
  console.error(`[smoke] FAIL: ${message}`);
  process.exitCode = 1;
}

async function checkTelemetry(path) {
  const response = await get(path);
  const contentType = response.headers.get('content-type') ?? '';
  const body = await response.text();
  if (!/^application\/json\b/i.test(contentType)) {
    fail(`${path} expected application/json, got "${contentType}"`);
    return null;
  }
  if (/^\s*<!doctype html/i.test(body) || /<html[\s>]/i.test(body)) {
    fail(`${path} returned HTML/SPA fallback instead of isolated telemetry JSON`);
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    fail(`${path} is not valid JSON`);
    return null;
  }
  if (parsed.schemaVersion !== 1) {
    fail(`${path} has unexpected schemaVersion: ${parsed.schemaVersion}`);
    return null;
  }
  console.log(`[smoke] ok ${path} (application/json, schemaVersion=1, ${body.length} bytes)`);
  return parsed;
}

try {
  const root = await get('/');
  const rootType = root.headers.get('content-type') ?? '';
  const rootBody = await root.text();
  if (!/^text\/html\b/i.test(rootType) || !/<title[\s>]/i.test(rootBody)) {
    fail(`/ expected the HTML app shell, got "${rootType}"`);
  } else {
    console.log('[smoke] ok / (text/html app shell)');
  }

  // /llms.txt must serve as text/plain and never rewrite to the SPA shell.
  const llms = await get('/llms.txt');
  const llmsType = llms.headers.get('content-type') ?? '';
  const llmsBody = await llms.text();
  if (!/^text\/plain\b/i.test(llmsType) || !/charset=utf-8/i.test(llmsType)) {
    fail(`/llms.txt expected text/plain; charset=utf-8, got "${llmsType}"`);
  } else if (/^\s*<!doctype html/i.test(llmsBody) || /<html[\s>]/i.test(llmsBody)) {
    fail('/llms.txt returned HTML/SPA fallback instead of plain text');
  } else if (!llmsBody.includes('Global Webhook / Telemetry Ingestion Storm Pipeline')) {
    fail('/llms.txt missing expected pipeline description');
  } else {
    console.log('[smoke] ok /llms.txt (text/plain agent discovery)');
  }

  const manifest = await checkTelemetry('/telemetry/manifest.json');
  if (manifest) {
    if (!Array.isArray(manifest.artifacts) || !manifest.artifacts.includes('manifest.json')) {
      fail('manifest.json artifacts list is missing manifest.json');
    }
    for (const expected of EXPECTED_ARTIFACTS) {
      if (!manifest.artifacts?.includes(expected)) {
        fail(`manifest.json artifacts list is missing ${expected}`);
      }
    }
    for (const artifact of manifest.artifacts ?? []) {
      if (artifact === 'manifest.json') continue;
      await checkTelemetry(`/telemetry/${artifact}`);
    }
  } else {
    for (const artifact of EXPECTED_ARTIFACTS) {
      if (artifact !== 'manifest.json') {
        await checkTelemetry(`/telemetry/${artifact}`);
      }
    }
  }

  const spa = await get('/dashboard/smoke-test');
  const spaType = spa.headers.get('content-type') ?? '';
  const spaBody = await spa.text();
  if (!/^text\/html\b/i.test(spaType) || !/<title[\s>]/i.test(spaBody)) {
    fail(`/dashboard/smoke-test expected SPA HTML fallback, got "${spaType}"`);
  } else {
    console.log('[smoke] ok /dashboard/smoke-test (SPA fallback)');
  }
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

if (process.exitCode && process.exitCode !== 0) {
  console.error('[smoke] smoke test failed');
} else {
  console.log(`[smoke] all checks passed against ${BASE_URL}`);
}
