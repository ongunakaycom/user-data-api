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
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'apps', 'web-sim', 'public', 'telemetry');
const SCHEMA_VERSION = 1;
const GENERATED_AT = '2026-01-15T00:00:00.000Z';
const GLOBAL_SEED = 0x5eed2026;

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

  for (const definition of SCENARIOS) {
    const scenario = generateScenario(definition);
    const fileName = `${definition.id}.json`;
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
  files.set('manifest.json', escapeJsonText(manifest));
  return files;
}

async function main() {
  const check = process.argv.includes('--check');
  const files = await buildArtifacts();

  if (check) {
    const problems = [];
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
    console.log(`Telemetry artifacts are deterministic and up to date (${files.size} files).`);
    return;
  }

  await mkdir(OUT_DIR, { recursive: true });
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
