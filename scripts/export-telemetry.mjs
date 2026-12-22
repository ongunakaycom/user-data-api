#!/usr/bin/env node
/**
 * Deterministic telemetry exporter for apps/web-sim.
 *
 * Generates the pre-computed JSON artifacts under apps/web-sim/public/telemetry/
 * from a seeded model of the webhook/telemetry ingestion pipeline. The browser
 * never invents telemetry at runtime: it only fetches and replays these files.
 *
 * Usage:
 *   node scripts/export-telemetry.mjs          # write artifacts
 *   node scripts/export-telemetry.mjs --check  # fail if artifacts are stale
 *
 * Deliberately uses a seeded xorshift PRNG with no runtime randomness.
 */
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'apps', 'web-sim', 'public', 'telemetry');
const SCHEMA_VERSION = 1;
const GENERATED_AT = '2026-01-15T00:00:00.000Z';
const GLOBAL_SEED = 0x5eed2026;

// Zero-leak export contract: every emitted JSON object must use only these
// synthetic, allowlisted keys. No live telemetry, tenant data, env values or
// credentials can enter the artifacts.
const ALLOWED_MANIFEST_KEYS = new Set([
  'schemaVersion',
  'generator',
  'source',
  'deterministic',
  'generatedAt',
  'note',
  'artifacts',
  'scenarios',
]);
const ALLOWED_MANIFEST_SCENARIO_KEYS = new Set([
  'id',
  'title',
  'subtitle',
  'file',
  'ticks',
  'tickSeconds',
  'totals',
]);
const ALLOWED_MANIFEST_TOTALS_KEYS = new Set([
  'offered',
  'accepted',
  'rateLimited',
  'memoryShed',
  'queueFull',
  'dlq',
  'dedupRatio',
]);
const ALLOWED_SCENARIO_KEYS = new Set([
  'schemaVersion',
  'id',
  'title',
  'subtitle',
  'description',
  'seed',
  'tickSeconds',
  'ticks',
  'constants',
  'totals',
  'timeline',
  'events',
]);
const ALLOWED_CONSTANTS_KEYS = new Set([
  'queueCapacity',
  'dedupMaxEntries',
  'rateBucketCapacity',
  'rateRefillPerSec',
  'activeClientIps',
  'batchMaxEvents',
  'batchWindowMs',
  'dbStatementTimeoutMs',
  'maxRssMb',
  'maxBodyBytes',
  'signatureToleranceSecs',
]);
const ALLOWED_TOTALS_KEYS = new Set([
  'offered',
  'rateLimited',
  'memoryShed',
  'badSignature',
  'duplicates',
  'forwardAttempts',
  'queueFull',
  'accepted',
  'inserted',
  'conflicts',
  'dlq',
  'peakQueueDepth',
  'peakOffered',
  'peakFlushMs',
  'peakEdgeRssMb',
  'dedupRatio',
  'memoryPressureTicks',
]);
const ALLOWED_TIMELINE_KEYS = new Set([
  'tick',
  'tSec',
  'offered',
  'rateLimited',
  'memoryShed',
  'badSignature',
  'duplicates',
  'forwardAttempts',
  'accepted',
  'queueFull',
  'queueDepth',
  'batchEvents',
  'batchFlushMs',
  'inserted',
  'conflicts',
  'dlq',
  'dlqTotal',
  'acceptedTotal',
  'insertedTotal',
  'dedupRatio',
  'dedupEntries',
  'edgeRssMb',
  'apiRssMb',
  'memoryPressure',
  'dbState',
]);
const ALLOWED_EVENT_KEYS = new Set(['tick', 'level', 'stage', 'title', 'detail']);
const FORBIDDEN_KEY_PATTERN = /(secret|password|passwd|token|authorization|api[_-]?key|database[_-]?url|private[_-]?key)/i;
const FORBIDDEN_VALUE_PATTERN = /(gho_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+|dev-[a-z0-9-]*secret|postgres:\/\/[^\s"]+)/i;

function assertAllowedKeys(label, object, allowed) {
  if (object === null || typeof object !== 'object' || Array.isArray(object)) {
    throw new Error(`zero-leak allowlist: ${label} must be an object`);
  }
  for (const key of Object.keys(object)) {
    if (!allowed.has(key)) {
      throw new Error(`zero-leak allowlist: unexpected key "${key}" in ${label}`);
    }
    if (FORBIDDEN_KEY_PATTERN.test(key)) {
      throw new Error(`zero-leak allowlist: forbidden key "${key}" in ${label}`);
    }
  }
}

function assertNoForbiddenValues(label, value) {
  if (typeof value === 'string') {
    if (FORBIDDEN_VALUE_PATTERN.test(value)) {
      throw new Error(`zero-leak allowlist: forbidden value pattern in ${label}`);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertNoForbiddenValues(`${label}[${index}]`, entry));
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      assertNoForbiddenValues(`${label}.${key}`, entry);
    }
  }
}

function validateArtifacts(manifest, scenarios) {
  assertAllowedKeys('manifest', manifest, ALLOWED_MANIFEST_KEYS);
  assertNoForbiddenValues('manifest', manifest);
  if (manifest.schemaVersion !== SCHEMA_VERSION || manifest.deterministic !== true) {
    throw new Error('telemetry schema: manifest must have schemaVersion=1 and deterministic=true');
  }
  const expectedIds = SCENARIOS.map((definition) => definition.id);
  const scenarioIds = scenarios.map((scenario) => scenario.id);
  if (JSON.stringify(scenarioIds) !== JSON.stringify(expectedIds)) {
    throw new Error(`telemetry schema: scenario allowlist mismatch (${scenarioIds.join(', ')})`);
  }
  const expectedArtifacts = ['manifest.json', ...expectedIds.map((id) => `${id}.json`)];
  if (JSON.stringify(manifest.artifacts) !== JSON.stringify(expectedArtifacts)) {
    throw new Error(`telemetry schema: manifest artifacts mismatch (${manifest.artifacts?.join(', ')})`);
  }
  if (manifest.scenarios.length !== scenarios.length) {
    throw new Error('telemetry schema: manifest scenario count mismatch');
  }
  for (const scenario of manifest.scenarios) {
    assertAllowedKeys(`manifest.scenarios[${scenario.id}]`, scenario, ALLOWED_MANIFEST_SCENARIO_KEYS);
    assertAllowedKeys(`manifest.scenarios[${scenario.id}].totals`, scenario.totals, ALLOWED_MANIFEST_TOTALS_KEYS);
    if (scenario.file !== `${scenario.id}.json` || !expectedIds.includes(scenario.id)) {
      throw new Error(`telemetry schema: unexpected manifest scenario "${scenario.id}"`);
    }
  }
  for (const scenario of scenarios) {
    assertAllowedKeys(`scenario[${scenario.id}]`, scenario, ALLOWED_SCENARIO_KEYS);
    assertAllowedKeys(`scenario[${scenario.id}].constants`, scenario.constants, ALLOWED_CONSTANTS_KEYS);
    assertAllowedKeys(`scenario[${scenario.id}].totals`, scenario.totals, ALLOWED_TOTALS_KEYS);
    if (scenario.schemaVersion !== SCHEMA_VERSION) {
      throw new Error(`telemetry schema: scenario[${scenario.id}] has invalid schemaVersion`);
    }
    if (!Array.isArray(scenario.timeline) || scenario.timeline.length !== scenario.ticks) {
      throw new Error(`telemetry schema: scenario[${scenario.id}] timeline length must equal ticks`);
    }
    for (const point of scenario.timeline) {
      assertAllowedKeys(`scenario[${scenario.id}].timeline[${point.tick}]`, point, ALLOWED_TIMELINE_KEYS);
    }
    for (const [index, event] of scenario.events.entries()) {
      assertAllowedKeys(`scenario[${scenario.id}].events[${index}]`, event, ALLOWED_EVENT_KEYS);
    }
    assertNoForbiddenValues(`scenario[${scenario.id}]`, scenario);
  }
}

/** Small deterministic PRNG (xorshift32). */
function createRng(seed) {
  let state = (seed >>> 0) || 0x9e3779b9;
  return {
    next() {
      state ^= state << 13;
      state >>>= 0;
      state ^= state >>> 17;
      state ^= state << 5;
      state >>>= 0;
      return state / 0x100000000;
    },
    range(min, max) {
      return min + (max - min) * this.next();
    },
  };
}

function round(value, digits = 1) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function formatInt(value) {
  return String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

const SCENARIOS = [
  {
    id: 'black-friday-webhooks',
    title: 'Black Friday webhook storm',
    subtitle: 'Retry waves, queue saturation and a database brownout',
    description:
      'A sustained webhook surge with two retry waves. The edge sheds excess with 429s, duplicates are absorbed by Idempotency-Key dedup, the api-ts bounded queue saturates during a slow database window, and timed-out batches are isolated in webhook_dlq.',
    seed: 0x6b21f4a1,
    tickSeconds: 1,
    ticks: 60,
    constants: {
      queueMax: 3000,
      dedupMaxEntries: 10000,
      rateBucketCapacity: 700,
      rateRefillPerSec: 520,
      activeClientIps: 3,
      batchMaxEvents: 1100,
      batchWindowMs: 50,
      dbStatementTimeoutMs: 2000,
      maxRssMb: 256,
      edgeBaseRssMb: 72,
      edgeEntryRssMb: 122,
      apiBaseRssMb: 96,
      ttlDecay: 0.11,
      conflictRate: 0.012,
      badSignatureRate: 0.022,
    },
    slowTicks: [32, 33, 34, 35],
    timeoutTicks: [34],
    offered(tick, ticks, rng) {
      const t = tick / Math.max(1, ticks - 1);
      const wave = 700 + 2500 * Math.pow(Math.max(0, Math.sin(Math.PI * (0.08 + t * 1.35))), 1.7);
      const retryWave =
        tick >= 9 && tick <= 13
          ? 720 * Math.sin(((tick - 9 + 0.5) / 5) * Math.PI)
          : 0;
      const coreStorm = 1900 * Math.exp(-Math.pow((tick - 40) / 4.2, 2));
      return Math.max(180, Math.round(wave + retryWave + coreStorm + rng.range(-110, 110)));
    },
    duplicateRate(tick) {
      const retryWave = tick >= 9 && tick <= 14 ? 0.24 : 0;
      const storm = tick >= 36 && tick <= 45 ? 0.16 : 0;
      return 0.07 + retryWave + storm;
    },
  },
  {
    id: 'telemetry-fleet-reconnect',
    title: 'Telemetry fleet reconnect',
    subtitle: 'Dedup cache fills, edge RSS guard sheds load',
    description:
      'A fleet of agents reconnects after an outage and retries telemetry aggressively. Idempotency-Key duplicates climb, the bounded edge dedup LRU fills up, and the cooperative RSS guard sheds requests with 503 + Retry-After until memory recovers.',
    seed: 0x2f9a7c13,
    tickSeconds: 1,
    ticks: 40,
    constants: {
      queueMax: 4000,
      dedupMaxEntries: 10000,
      rateBucketCapacity: 900,
      rateRefillPerSec: 760,
      activeClientIps: 2,
      batchMaxEvents: 1100,
      batchWindowMs: 50,
      dbStatementTimeoutMs: 2000,
      maxRssMb: 256,
      edgeBaseRssMb: 118,
      edgeEntryRssMb: 142,
      apiBaseRssMb: 92,
      ttlDecay: 0.09,
      conflictRate: 0.009,
      badSignatureRate: 0.012,
    },
    slowTicks: [],
    timeoutTicks: [],
    offered(tick, ticks, rng) {
      const base = 760 + 340 * Math.sin((tick / ticks) * Math.PI * 2 - 0.8);
      const ripple = 140 * Math.sin(tick * 0.7);
      const reconnect = tick >= 14 && tick <= 23 ? 1150 * Math.exp(-Math.pow((tick - 18) / 3.2, 2)) : 0;
      return Math.max(180, Math.round(base + ripple + reconnect + rng.range(-70, 70)));
    },
    duplicateRate(tick) {
      return tick >= 13 && tick <= 26 ? 0.22 : 0.06;
    },
  },
];

function generateScenario(definition) {
  const c = definition.constants;
  const rng = createRng(definition.seed);
  const slowTicks = new Set(definition.slowTicks);
  const timeoutTicks = new Set(definition.timeoutTicks);
  const aggregateCapacity = c.rateBucketCapacity * c.activeClientIps;
  const aggregateRefill = c.rateRefillPerSec * c.activeClientIps;
  const pressureThreshold = c.maxRssMb * 0.95;
  const recoveryThreshold = c.maxRssMb * 0.85;

  let tokens = aggregateCapacity;
  let queueDepth = 0;
  let dedupEntries = 0;
  let edgeRssMb = c.edgeBaseRssMb;
  let memoryPressure = false;
  let dedupHitsTotal = 0;
  let freshTotal = 0;
  let acceptedTotal = 0;
  let insertedTotal = 0;
  let conflictsTotal = 0;
  let dlqTotal = 0;
  let peekQueueDepth = 0;
  let previousSlow = false;

  const events = [];
  const totals = {
    offered: 0,
    rateLimited: 0,
    memoryShed: 0,
    badSignature: 0,
    duplicates: 0,
    forwardAttempts: 0,
    queueFull: 0,
    accepted: 0,
    inserted: 0,
    conflicts: 0,
    dlq: 0,
  };
  const flags = {
    rate: false,
    queueHigh: false,
    queueFull: false,
    slow: false,
    timeout: false,
    memory: false,
  };

  const addEvent = (tick, level, stage, title, detail) => {
    events.push({ tick, level, stage, title, detail });
  };

  const timeline = [];
  for (let tick = 0; tick < definition.ticks; tick += 1) {
    const offered = definition.offered(tick, definition.ticks, rng);
    const memoryPressureNow = memoryPressure;
    const dbSlow = slowTicks.has(tick);
    const dbTimeout = timeoutTicks.has(tick);

    let memoryShed = 0;
    let rateLimited = 0;
    let badSignature = 0;
    let duplicates = 0;
    let forwardAttempts = 0;

    if (memoryPressureNow) {
      memoryShed = offered;
    } else {
      tokens = Math.min(aggregateCapacity, tokens + aggregateRefill * definition.tickSeconds);
      const rateAllowed = Math.min(offered, Math.floor(tokens));
      tokens -= rateAllowed;
      rateLimited = offered - rateAllowed;

      const badRate = clamp(c.badSignatureRate + (rng.next() - 0.5) * 0.01, 0, 0.25);
      badSignature = Math.min(rateAllowed, Math.round(rateAllowed * badRate));
      const afterAuth = rateAllowed - badSignature;

      const dupRate = clamp(definition.duplicateRate(tick) + (rng.next() - 0.5) * 0.03, 0.01, 0.65);
      duplicates = Math.min(afterAuth, Math.round(afterAuth * dupRate));
      forwardAttempts = afterAuth - duplicates;
    }

    // api-ts bounded queue: all-or-nothing enqueue, 503 + Retry-After on overflow.
    const available = Math.max(0, c.queueMax - queueDepth);
    const accepted = Math.min(forwardAttempts, available);
    const queueFull = forwardAttempts - accepted;
    queueDepth += accepted;
    const queueOccupancy = queueDepth;
    peekQueueDepth = Math.max(peekQueueDepth, queueDepth);

    // Windowed batch writer: flush up to batchMaxEvents per tick; slow DB shrinks drain rate.
    const flushCap = dbSlow ? Math.round(c.batchMaxEvents * 0.42) : c.batchMaxEvents;
    const batchEvents = Math.min(queueDepth, flushCap);
    queueDepth -= batchEvents;

    let batchFlushMs = 0;
    let inserted = 0;
    let conflicts = 0;
    let dlq = 0;
    let dbState = 'ok';

    if (batchEvents > 0) {
      if (dbTimeout) {
        dbState = 'timeout';
        batchFlushMs = c.dbStatementTimeoutMs;
        dlq = batchEvents;
      } else if (dbSlow) {
        dbState = 'slow';
        batchFlushMs = round(
          Math.min(c.dbStatementTimeoutMs - 120, 180 + batchEvents * 3.7 + rng.range(-15, 15)),
          1,
        );
        conflicts = Math.round(batchEvents * c.conflictRate * rng.range(0.7, 1.3));
        inserted = batchEvents - conflicts;
      } else {
        batchFlushMs = round(6 + batchEvents * 0.085 + rng.range(-1, 2), 1);
        conflicts = Math.round(batchEvents * c.conflictRate * rng.range(0.6, 1.4));
        inserted = batchEvents - conflicts;
      }
    }

    // Cumulative counters.
    dedupHitsTotal += duplicates;
    freshTotal += forwardAttempts;
    acceptedTotal += accepted;
    insertedTotal += inserted;
    conflictsTotal += conflicts;
    dlqTotal += dlq;

    totals.offered += offered;
    totals.rateLimited += rateLimited;
    totals.memoryShed += memoryShed;
    totals.badSignature += badSignature;
    totals.duplicates += duplicates;
    totals.forwardAttempts += forwardAttempts;
    totals.queueFull += queueFull;
    totals.accepted += accepted;
    totals.inserted += inserted;
    totals.conflicts += conflicts;
    totals.dlq += dlq;

    let displayedEdgeRss;
    if (memoryPressureNow) {
      displayedEdgeRss = edgeRssMb;
      // Shedding drops in-flight work and lets the bounded LRU evict entries.
      dedupEntries = Math.round(dedupEntries * 0.35);
      edgeRssMb = round(
        c.edgeBaseRssMb + (dedupEntries / c.dedupMaxEntries) * c.edgeEntryRssMb + rng.range(-1.2, 1.2),
        1,
      );
      if (edgeRssMb >= recoveryThreshold) {
        dedupEntries = Math.round(dedupEntries * 0.5);
        edgeRssMb = round(
          c.edgeBaseRssMb + (dedupEntries / c.dedupMaxEntries) * c.edgeEntryRssMb + rng.range(-1.2, 1.2),
          1,
        );
      }
      memoryPressure = false;
    } else {
      dedupEntries = Math.min(
        c.dedupMaxEntries,
        Math.round(dedupEntries * (1 - c.ttlDecay) + accepted),
      );
      const inflight = Math.min(24, (forwardAttempts / 100) * 1.6);
      edgeRssMb = round(
        c.edgeBaseRssMb +
          (dedupEntries / c.dedupMaxEntries) * c.edgeEntryRssMb +
          inflight +
          rng.range(-1.5, 1.5),
        1,
      );
      displayedEdgeRss = edgeRssMb;
      memoryPressure = edgeRssMb >= pressureThreshold;
    }

    const apiRssMb = round(
      c.apiBaseRssMb +
        (queueDepth / c.queueMax) * 58 +
        batchEvents * 0.015 +
        rng.range(-1.5, 1.5),
      1,
    );

    const dedupRatio = dedupHitsTotal + freshTotal > 0 ? dedupHitsTotal / (dedupHitsTotal + freshTotal) : 0;

    timeline.push({
      tick,
      tSec: tick * definition.tickSeconds,
      offered,
      rateLimited,
      memoryShed,
      badSignature,
      duplicates,
      forwardAttempts,
      accepted,
      queueFull,
      queueDepth,
      batchEvents,
      batchFlushMs,
      inserted,
      conflicts,
      dlq,
      dlqTotal,
      acceptedTotal,
      insertedTotal,
      dedupRatio: round(dedupRatio, 4),
      dedupEntries,
      edgeRssMb: displayedEdgeRss,
      apiRssMb,
      memoryPressure: memoryPressureNow,
      dbState,
    });

    // Deterministic narrative events for the UI log.
    if (rateLimited > 0 && !flags.rate) {
      flags.rate = true;
      addEvent(
        tick,
        'warn',
        'edge-rust',
        'Per-IP token buckets exhausted',
        `${formatInt(rateLimited)} requests shed with 429 + Retry-After in this tick.`,
      );
    }
    if (memoryPressureNow && !flags.memory) {
      flags.memory = true;
      addEvent(
        tick,
        'error',
        'edge-rust',
        'Cooperative RSS guard triggered',
        `Edge RSS reached ${displayedEdgeRss} MB (95% of ${c.maxRssMb} MB). Requests shed with 503 memory_pressure + Retry-After.`,
      );
    }
    if (queueOccupancy >= c.queueMax * 0.8 && !flags.queueHigh) {
      flags.queueHigh = true;
      addEvent(
        tick,
        'warn',
        'api-ts',
        'Queue approaching capacity',
        `queue_depth=${formatInt(queueOccupancy)} / ${formatInt(c.queueMax)}; enqueue remains all-or-nothing.`,
      );
    }
    if (queueFull > 0 && !flags.queueFull) {
      flags.queueFull = true;
      addEvent(
        tick,
        'error',
        'api-ts',
        'Queue full, backpressure propagated',
        `${formatInt(queueFull)} events rejected with 503 queue_full + Retry-After: 1; edge releases the Idempotency-Key.`,
      );
    }
    if (dbSlow && !dbTimeout && !flags.slow) {
      flags.slow = true;
      addEvent(
        tick,
        'warn',
        'batch-writer',
        'Batch flush latency rising',
        `Slow database window: flush capped at ${formatInt(flushCap)} events/tick, last batch ${batchFlushMs} ms.`,
      );
    }
    if (dbTimeout && !flags.timeout) {
      flags.timeout = true;
      addEvent(
        tick,
        'error',
        'batch-writer',
        'Statement timeout routed batch to DLQ',
        `${formatInt(dlq)} events hit SET LOCAL statement_timeout=${c.dbStatementTimeoutMs} ms and were written to webhook_dlq; later flushes continue.`,
      );
    }
    if (previousSlow && !dbSlow && flags.timeout) {
      addEvent(
        tick,
        'info',
        'batch-writer',
        'Database recovered',
        'Flush latency back to normal; DLQ rows remain isolated in webhook_dlq for replay.',
      );
    }
    previousSlow = dbSlow;
  }

  addEvent(
    definition.ticks - 1,
    'info',
    'summary',
    'Scenario complete',
    `${formatInt(totals.accepted)} accepted, ${formatInt(totals.rateLimited + totals.memoryShed + totals.queueFull)} backpressured, ${formatInt(totals.dlq)} rows sent to DLQ.`,
  );

  const totalDedupRatio =
    totals.duplicates + totals.forwardAttempts > 0
      ? round(totals.duplicates / (totals.duplicates + totals.forwardAttempts), 4)
      : 0;

  return {
    schemaVersion: SCHEMA_VERSION,
    id: definition.id,
    title: definition.title,
    subtitle: definition.subtitle,
    description: definition.description,
    seed: definition.seed,
    tickSeconds: definition.tickSeconds,
    ticks: definition.ticks,
    constants: {
      queueCapacity: c.queueMax,
      dedupMaxEntries: c.dedupMaxEntries,
      rateBucketCapacity: c.rateBucketCapacity,
      rateRefillPerSec: c.rateRefillPerSec,
      activeClientIps: c.activeClientIps,
      batchMaxEvents: c.batchMaxEvents,
      batchWindowMs: c.batchWindowMs,
      dbStatementTimeoutMs: c.dbStatementTimeoutMs,
      maxRssMb: c.maxRssMb,
      maxBodyBytes: 1048576,
      signatureToleranceSecs: 300,
    },
    totals: {
      ...totals,
      peakQueueDepth: peekQueueDepth,
      peakOffered: Math.max(...timeline.map((point) => point.offered)),
      peakFlushMs: Math.max(...timeline.map((point) => point.batchFlushMs)),
      peakEdgeRssMb: Math.max(...timeline.map((point) => point.edgeRssMb)),
      dedupRatio: totalDedupRatio,
      memoryPressureTicks: timeline.filter((point) => point.memoryPressure).length,
    },
    timeline,
    events,
  };
}

function escapeJsonText(value) {
  return JSON.stringify(value, null, 2) + '\n';
}

async function buildArtifacts() {
  const manifest = {
    schemaVersion: SCHEMA_VERSION,
    generator: 'scripts/export-telemetry.mjs',
    source: 'Deterministic synthetic model of the edge-rust + api-ts ingestion pipeline',
    deterministic: true,
    generatedAt: GENERATED_AT,
    note: 'No live telemetry and no runtime randomness. Regenerate with `pnpm run export:telemetry`.',
    artifacts: [],
    scenarios: [],
  };
  const files = new Map();
  const manifestScenarios = [];
  const scenarioObjects = [];

  for (const definition of SCENARIOS) {
    const scenario = generateScenario(definition);
    const fileName = `${definition.id}.json`;
    scenarioObjects.push(scenario);
    files.set(fileName, escapeJsonText(scenario));
    manifestScenarios.push({
      id: scenario.id,
      title: scenario.title,
      subtitle: scenario.subtitle,
      file: fileName,
      ticks: scenario.ticks,
      tickSeconds: scenario.tickSeconds,
      totals: {
        offered: scenario.totals.offered,
        accepted: scenario.totals.accepted,
        rateLimited: scenario.totals.rateLimited,
        memoryShed: scenario.totals.memoryShed,
        queueFull: scenario.totals.queueFull,
        dlq: scenario.totals.dlq,
        dedupRatio: scenario.totals.dedupRatio,
      },
    });
  }

  manifest.scenarios = manifestScenarios;
  manifest.artifacts = ['manifest.json', ...files.keys()];
  validateArtifacts(manifest, scenarioObjects);
  files.set('manifest.json', escapeJsonText(manifest));
  return files;
}

async function listUnexpectedEntries(allowed) {
  let entries;
  try {
    entries = await readdir(OUT_DIR, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .map((entry) => entry.name)
    .filter((name) => !allowed.has(name))
    .sort();
}

async function main() {
  const check = process.argv.includes('--check');
  const files = await buildArtifacts();
  const allowed = new Set(files.keys());

  if (check) {
    const problems = [];
    const unexpected = await listUnexpectedEntries(allowed);
    for (const name of unexpected) {
      problems.push(`${name}: not in zero-leak allowlist (remove or run pnpm run export:telemetry)`);
    }
    for (const [name, expected] of files) {
      const target = path.join(OUT_DIR, name);
      let actual;
      try {
        actual = await readFile(target, 'utf8');
      } catch {
        problems.push(`${name}: missing (run pnpm run export:telemetry)`);
        continue;
      }
      if (actual !== expected) {
        problems.push(`${name}: stale (run pnpm run export:telemetry)`);
      }
    }
    if (problems.length > 0) {
      console.error('Telemetry artifacts are out of date:');
      for (const problem of problems) {
        console.error(`  - ${problem}`);
      }
      process.exitCode = 1;
      return;
    }
    console.log(
      `Telemetry artifacts are deterministic, allowlisted, and up to date (${files.size} files, zero leaks).`,
    );
    return;
  }

  await mkdir(OUT_DIR, { recursive: true });
  for (const name of await listUnexpectedEntries(allowed)) {
    await rm(path.join(OUT_DIR, name), { recursive: true, force: true });
    console.log(`Removed non-allowlisted telemetry artifact: ${name}`);
  }
  for (const [name, contents] of files) {
    await writeFile(path.join(OUT_DIR, name), contents, 'utf8');
  }
  const totalBytes = [...files.values()].reduce((sum, contents) => sum + Buffer.byteLength(contents), 0);
  console.log(
    `Wrote ${files.size} telemetry artifacts to ${path.relative(ROOT, OUT_DIR)} (${formatInt(totalBytes)} bytes, deterministic).`,
  );
  for (const [name, contents] of files) {
    console.log(`  - ${name} (${formatInt(Buffer.byteLength(contents))} bytes)`);
  }
}

await main();
