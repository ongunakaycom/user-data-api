import './styles.css';
import { registerSimWebMcpTools, type SimulationController } from './agent/webMcp';

interface ManifestScenario {
  id: string;
  title: string;
  subtitle: string;
  file: string;
  ticks: number;
  tickSeconds: number;
  totals: {
    offered: number;
    accepted: number;
    rateLimited: number;
    memoryShed: number;
    queueFull: number;
    dlq: number;
    dedupRatio: number;
  };
}

interface Manifest {
  schemaVersion: number;
  generator: string;
  source: string;
  deterministic: boolean;
  generatedAt: string;
  note: string;
  artifacts: string[];
  scenarios: ManifestScenario[];
}

interface ScenarioConstants {
  queueCapacity: number;
  dedupMaxEntries: number;
  rateBucketCapacity: number;
  rateRefillPerSec: number;
  activeClientIps: number;
  batchMaxEvents: number;
  batchWindowMs: number;
  dbStatementTimeoutMs: number;
  maxRssMb: number;
  maxBodyBytes: number;
  signatureToleranceSecs: number;
}

interface ScenarioTotals {
  offered: number;
  rateLimited: number;
  memoryShed: number;
  badSignature: number;
  duplicates: number;
  forwardAttempts: number;
  queueFull: number;
  accepted: number;
  inserted: number;
  conflicts: number;
  dlq: number;
  peakQueueDepth: number;
  peakOffered: number;
  peakFlushMs: number;
  peakEdgeRssMb: number;
  dedupRatio: number;
  memoryPressureTicks: number;
}

interface TimelinePoint {
  tick: number;
  tSec: number;
  offered: number;
  rateLimited: number;
  memoryShed: number;
  badSignature: number;
  duplicates: number;
  forwardAttempts: number;
  accepted: number;
  queueFull: number;
  queueDepth: number;
  batchEvents: number;
  batchFlushMs: number;
  inserted: number;
  conflicts: number;
  dlq: number;
  dlqTotal: number;
  acceptedTotal: number;
  insertedTotal: number;
  dedupRatio: number;
  dedupEntries: number;
  edgeRssMb: number;
  apiRssMb: number;
  memoryPressure: boolean;
  dbState: 'ok' | 'slow' | 'timeout';
}

interface ScenarioEvent {
  tick: number;
  level: 'info' | 'warn' | 'error';
  stage: string;
  title: string;
  detail: string;
}

interface Scenario {
  schemaVersion: number;
  id: string;
  title: string;
  subtitle: string;
  description: string;
  seed: number;
  tickSeconds: number;
  ticks: number;
  constants: ScenarioConstants;
  totals: ScenarioTotals;
  timeline: TimelinePoint[];
  events: ScenarioEvent[];
}

type Tone = 'ok' | 'warn' | 'danger' | 'info' | 'neutral';
type ChartTone = 'cyan' | 'blue' | 'violet' | 'amber' | 'rose' | 'slate' | 'green';

interface ChartSeries {
  label: string;
  color: ChartTone;
  values: number[];
  dashed?: boolean;
  fill?: boolean;
}

interface StatusModel {
  tone: Tone;
  title: string;
  detail: string;
}

const COLORS: Record<ChartTone, string> = {
  cyan: '#5eead4',
  blue: '#60a5fa',
  violet: '#c084fc',
  amber: '#fbbf24',
  rose: '#fb7185',
  slate: '#94a3b8',
  green: '#4ade80',
};

const BASE_INTERVAL_MS = 650;

let manifest: Manifest | null = null;
let scenario: Scenario | null = null;
let currentTick = 0;
let playing = false;
let speed = 1;
let timer: number | undefined;

/** WebMCP-controllable simulation surface exposed to navigator.modelContext. */
const simController: SimulationController = {
  getManifest: () => manifest,
  loadScenario: async (scenarioId: string) => {
    const entry = manifest?.scenarios.find((item) => item.id === scenarioId) ?? manifest?.scenarios[0];
    if (!entry || !manifest) return null;
    pause();
    const loaded = await fetchJson<Scenario>(`./telemetry/${entry.file}`);
    scenario = loaded;
    currentTick = 0;
    updateBriefing(loaded);
    update();
    return {
      id: loaded.id,
      title: loaded.title,
      ticks: loaded.ticks,
      tickSeconds: loaded.tickSeconds,
      totals: loaded.totals,
      constants: loaded.constants,
    };
  },
  setPlaybackStep(stepIndex: number) {
    if (!scenario) return null;
    pause();
    currentTick = Math.min(scenario.timeline.length - 1, Math.max(0, stepIndex));
    update();
    return this.getCurrentSnapshot();
  },
  getCurrentSnapshot: () => {
    if (!scenario || !manifest) return null;
    const point = scenario.timeline[currentTick];
    if (!point) return null;
    return {
      scenarioId: scenario.id,
      tick: point.tick,
      tSec: point.tSec,
      point,
      dedupRatio: point.dedupRatio,
      queueDepth: point.queueDepth,
      queueCapacity: scenario.constants.queueCapacity,
      edgeRssMb: point.edgeRssMb,
      maxRssMb: scenario.constants.maxRssMb,
      memoryPressure: point.memoryPressure,
      dlq: point.dlq,
      dlqTotal: point.dlqTotal,
      rateLimited: point.rateLimited,
      memoryShed: point.memoryShed,
      queueFull: point.queueFull,
      accepted: point.accepted,
      inserted: point.inserted,
      batchFlushMs: point.batchFlushMs,
      dbState: point.dbState,
    };
  },
};

function qs<T extends HTMLElement>(selector: string): T {
  const element = document.querySelector<T>(selector);
  if (!element) {
    throw new Error(`Missing required element: ${selector}`);
  }
  return element;
}

async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { cache: 'no-store' });
  if (!response.ok) {
    throw new Error(`Failed to load ${url} (HTTP ${response.status})`);
  }
  return (await response.json()) as T;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatInt(value: number): string {
  return String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function formatPct(ratio: number, digits = 1): string {
  return `${(ratio * 100).toFixed(digits)}%`;
}

function formatAxis(value: number): string {
  if (Math.abs(value) >= 1000) {
    const scaled = value / 1000;
    return `${scaled.toFixed(scaled >= 10 ? 0 : 1)}k`;
  }
  return String(Math.round(value));
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function valueAt(values: number[], index: number): number {
  if (values.length === 0) {
    return 0;
  }
  return values[clamp(index, 0, values.length - 1)] ?? 0;
}

function setText(id: string, value: string): void {
  qs<HTMLElement>(`#${id}`).textContent = value;
}

function setTone(element: HTMLElement, prefix: string, tone: ChartTone | Tone | 'active' | 'none'): void {
  const classes = [...element.classList].filter((name) => !name.startsWith(`${prefix}-`));
  element.className = classes.join(' ');
  if (tone !== 'none') {
    element.classList.add(`${prefix}-${tone}`);
  }
}

function setMeter(spanId: string, ratio: number, warnAt: number, dangerAt: number): void {
  const span = qs<HTMLElement>(`#${spanId}`);
  const meter = span.parentElement;
  span.style.width = `${clamp(ratio * 100, 0, 100).toFixed(1)}%`;
  if (meter) {
    meter.classList.toggle('is-warn', ratio >= warnAt && ratio < dangerAt);
    meter.classList.toggle('is-danger', ratio >= dangerAt);
  }
}

function setStageMeter(ratio: number): void {
  const span = qs<HTMLElement>('[data-meter="queue"]');
  span.style.width = `${clamp(ratio * 100, 0, 100).toFixed(1)}%`;
}

function updatePlayButton(): void {
  const button = qs<HTMLButtonElement>('#btnPlay');
  button.textContent = playing ? 'Pause' : 'Play';
  button.setAttribute('aria-pressed', String(playing));
}

function stopTimer(): void {
  if (timer !== undefined) {
    window.clearInterval(timer);
    timer = undefined;
  }
}

function schedule(): void {
  stopTimer();
  if (!playing || !scenario) {
    return;
  }
  const interval = Math.max(70, BASE_INTERVAL_MS / speed);
  timer = window.setInterval(() => {
    if (!scenario) {
      pause();
      return;
    }
    if (currentTick >= scenario.timeline.length - 1) {
      pause();
      return;
    }
    currentTick += 1;
    update();
  }, interval);
}

function pause(): void {
  playing = false;
  stopTimer();
  updatePlayButton();
}

function play(): void {
  if (!scenario) {
    return;
  }
  if (currentTick >= scenario.timeline.length - 1) {
    currentTick = 0;
  }
  playing = true;
  updatePlayButton();
  update();
  schedule();
}

function updateStatus(point: TimelinePoint, s: Scenario): StatusModel {
  const c = s.constants;
  const queueRatio = point.queueDepth / c.queueCapacity;
  const pressureThreshold = c.maxRssMb * 0.95;

  if (point.memoryPressure) {
    return {
      tone: 'danger',
      title: 'MEMORY PRESSURE · edge shedding 503',
      detail: `Edge RSS ${point.edgeRssMb.toFixed(1)} MB crossed 95% of the ${c.maxRssMb} MB soft cap. Offering 503 memory_pressure + Retry-After: 1; readiness is 503 until RSS recovers below 85%.`,
    };
  }
  if (point.dbState === 'timeout' || point.dlq > 0) {
    return {
      tone: 'danger',
      title: 'DLQ FAILOVER · batch writer timed out',
      detail: `${formatInt(point.dlq)} events hit SET LOCAL statement_timeout=${c.dbStatementTimeoutMs} ms and were isolated in webhook_dlq so later flushes can continue.`,
    };
  }
  if (point.queueFull > 0) {
    return {
      tone: 'danger',
      title: 'ORIGIN BACKPRESSURE · queue_full 503',
      detail: `api-ts queue is at its ${formatInt(c.queueCapacity)} bound. ${formatInt(point.queueFull)} events got 503 queue_full + Retry-After: 1; the edge propagates it and releases the Idempotency-Key.`,
    };
  }
  if (point.dbState === 'slow') {
    return {
      tone: 'warn',
      title: 'SLOW DATABASE WINDOW · reduced drain rate',
      detail: `Batch writer flushed ${formatInt(point.batchEvents)} events in ${point.batchFlushMs.toFixed(1)} ms, approaching the ${formatInt(c.dbStatementTimeoutMs)} ms statement timeout.`,
    };
  }
  if (queueRatio >= 0.8) {
    return {
      tone: 'warn',
      title: 'QUEUE APPROACHING CAPACITY',
      detail: `queue_depth=${formatInt(point.queueDepth)} / ${formatInt(c.queueCapacity)} (${formatPct(queueRatio)}). The windowed writer flushes up to ${formatInt(c.batchMaxEvents)} events per ${c.batchWindowMs} ms window.`,
    };
  }
  if (point.rateLimited > 0) {
    return {
      tone: 'warn',
      title: 'RATE LIMITED · per-IP token buckets',
      detail: `${formatInt(point.rateLimited)} of ${formatInt(point.offered)} offered requests were shed at the edge with 429 + Retry-After while buckets refilled.`,
    };
  }
  return {
    tone: 'ok',
    title: 'NOMINAL · pipeline within bounds',
    detail: `Queue at ${formatPct(queueRatio)} (${formatInt(point.queueDepth)} / ${formatInt(c.queueCapacity)}), last batch flush ${point.batchFlushMs.toFixed(1)} ms. ${formatInt(point.duplicates)} retries were replayed locally by Idempotency-Key dedup.`,
  };
}

function updateStages(point: TimelinePoint, s: Scenario): void {
  const c = s.constants;
  const passedEdge = Math.max(0, point.offered - point.memoryShed - point.rateLimited);
  const afterAuth = Math.max(0, passedEdge - point.badSignature);
  const queueRatio = point.queueDepth / c.queueCapacity;

  const setStage = (
    name: string,
    value: string,
    sub: string,
    tone: 'none' | 'active' | 'warn' | 'danger',
  ): void => {
    const stage = qs<HTMLElement>(`[data-stage="${name}"]`);
    const valueEl = stage.querySelector<HTMLElement>('.stage-value');
    const subEl = stage.querySelector<HTMLElement>('.stage-sub');
    if (valueEl) valueEl.textContent = value;
    if (subEl) subEl.textContent = sub;
    setTone(stage, 'is', tone);
  };

  setStage(
    'public',
    formatInt(point.offered),
    `offered per ${s.tickSeconds}s simulated tick`,
    'active',
  );
  setStage(
    'edge',
    formatInt(passedEdge),
    `429×${formatInt(point.rateLimited)} · mem 503×${formatInt(point.memoryShed)}`,
    point.memoryShed > 0 ? 'danger' : point.rateLimited > 0 ? 'warn' : 'none',
  );
  setStage(
    'auth',
    formatInt(afterAuth),
    `401 bad signatures ×${formatInt(point.badSignature)}`,
    point.badSignature > 0 ? 'warn' : 'none',
  );
  setStage(
    'dedup',
    formatInt(point.forwardAttempts),
    `local replays ×${formatInt(point.duplicates)} · ${formatPct(point.dedupRatio)} ratio`,
    'none',
  );
  setStage(
    'forward',
    formatInt(point.forwardAttempts),
    `queue_full 503 ×${formatInt(point.queueFull)}`,
    point.queueFull > 0 ? 'danger' : 'none',
  );
  setStage(
    'queue',
    `${formatInt(point.queueDepth)} / ${formatInt(c.queueCapacity)}`,
    `flushed ${formatInt(point.batchEvents)} · ${formatPct(queueRatio)} full`,
    queueRatio >= 0.9 ? 'danger' : queueRatio >= 0.75 ? 'warn' : 'none',
  );
  setStageMeter(queueRatio);
  setStage(
    'writer',
    point.batchEvents > 0 ? `${formatInt(point.inserted)} rows` : 'idle',
    `flush ${point.batchFlushMs.toFixed(1)} ms · conflicts ${formatInt(point.conflicts)}`,
    point.dbState === 'timeout' ? 'danger' : point.dbState === 'slow' ? 'warn' : 'none',
  );
  setStage(
    'storage',
    `DLQ ${formatInt(point.dlqTotal)}`,
    `inserted Σ ${formatInt(point.insertedTotal)} · tick DLQ +${formatInt(point.dlq)}`,
    point.dlq > 0 ? 'danger' : point.dlqTotal > 0 ? 'warn' : 'none',
  );
}

function linePath(values: number[], lastIndex: number, xOf: (index: number) => number, yOf: (value: number) => number): string {
  const count = Math.min(values.length, lastIndex + 1);
  let path = '';
  for (let index = 0; index < count; index += 1) {
    const value = values[index] ?? 0;
    const command = index === 0 ? 'M' : 'L';
    path += `${command}${xOf(index).toFixed(2)},${yOf(value).toFixed(2)} `;
  }
  return path.trim();
}

function renderChart(
  chartKey: string,
  seriesList: ChartSeries[],
  currentIndex: number,
  s: Scenario,
): void {
  const card = qs<HTMLElement>(`[data-chart="${chartKey}"]`);
  const body = qs<HTMLElement>(`[data-chart="${chartKey}"] .chart-body`);
  const legend = qs<HTMLElement>(`[data-chart="${chartKey}"] .chart-legend`);

  legend.innerHTML = seriesList
    .map(
      (series) =>
        `<span class="legend-item${series.dashed ? ' is-dashed' : ''}"><i style="background:${COLORS[series.color]}"></i>${escapeHtml(series.label)}</span>`,
    )
    .join('');

  const width = 720;
  const height = 205;
  const pad = { left: 46, right: 14, top: 14, bottom: 26 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;
  const pointCount = s.timeline.length;
  const maxValue = Math.max(1, ...seriesList.flatMap((series) => series.values));
  const yMax = maxValue * 1.14;
  const xOf = (index: number): number =>
    pointCount <= 1 ? pad.left + plotW / 2 : pad.left + (plotW * index) / (pointCount - 1);
  const yOf = (value: number): number => pad.top + plotH - (clamp(value, 0, yMax) / yMax) * plotH;
  const current = clamp(currentIndex, 0, Math.max(0, pointCount - 1));

  let svg = `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(card.querySelector('h3')?.textContent ?? chartKey)} chart">`;

  // Horizontal grid + y-axis labels.
  for (let step = 0; step <= 4; step += 1) {
    const ratio = step / 4;
    const y = pad.top + plotH * ratio;
    const labelValue = yMax * (1 - ratio);
    svg += `<line class="grid-line" x1="${pad.left}" y1="${y.toFixed(2)}" x2="${width - pad.right}" y2="${y.toFixed(2)}"/>`;
    svg += `<text x="${pad.left - 8}" y="${(y + 3).toFixed(2)}" text-anchor="end">${escapeHtml(formatAxis(labelValue))}</text>`;
  }

  // X-axis labels at 5 evenly spaced ticks.
  const labelIndices = [...new Set([0, Math.floor((pointCount - 1) / 4), Math.floor((pointCount - 1) / 2), Math.floor(((pointCount - 1) * 3) / 4), Math.max(0, pointCount - 1)])];
  for (const index of labelIndices) {
    const point = s.timeline[index];
    if (!point) continue;
    svg += `<text x="${xOf(index).toFixed(2)}" y="${height - 7}" text-anchor="${index === 0 ? 'start' : index === pointCount - 1 ? 'end' : 'middle'}">T+${point.tSec}s</text>`;
  }

  // Current-tick cursor.
  svg += `<line class="cursor-line" x1="${xOf(current).toFixed(2)}" y1="${pad.top}" x2="${xOf(current).toFixed(2)}" y2="${pad.top + plotH}"/>`;

  for (const series of seriesList) {
    const color = COLORS[series.color];
    if (series.dashed) {
      const dashedPath = linePath(series.values, series.values.length - 1, xOf, yOf);
      svg += `<path d="${dashedPath}" fill="none" stroke="${color}" stroke-width="1.5" stroke-opacity="0.55" stroke-dasharray="5 5" stroke-linecap="round"/>`;
      continue;
    }

    const fullPath = linePath(series.values, series.values.length - 1, xOf, yOf);
    svg += `<path d="${fullPath}" fill="none" stroke="${color}" stroke-width="1.3" stroke-opacity="0.26" stroke-linejoin="round" stroke-linecap="round"/>`;

    const partialPath = linePath(series.values, current, xOf, yOf);
    if (series.fill && current > 0) {
      const areaPath = `${partialPath} L${xOf(current).toFixed(2)},${(pad.top + plotH).toFixed(2)} L${xOf(0).toFixed(2)},${(pad.top + plotH).toFixed(2)} Z`;
      svg += `<path d="${areaPath}" fill="${color}" fill-opacity="0.11"/>`;
    }
    svg += `<path d="${partialPath}" fill="none" stroke="${color}" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"/>`;

    const currentValue = valueAt(series.values, current);
    svg += `<circle cx="${xOf(current).toFixed(2)}" cy="${yOf(currentValue).toFixed(2)}" r="3.4" fill="${color}" stroke="#0b1220" stroke-width="1.6"/>`;
  }

  svg += '</svg>';
  body.innerHTML = svg;
}

function updateCharts(point: TimelinePoint, s: Scenario): void {
  const c = s.constants;
  const backpressure = s.timeline.map((item) => item.rateLimited + item.memoryShed + item.queueFull);

  renderChart(
    'load',
    [
      { label: 'Offered', color: 'slate', values: s.timeline.map((item) => item.offered), fill: true },
      { label: 'Accepted 202', color: 'cyan', values: s.timeline.map((item) => item.accepted) },
      { label: 'Backpressure 429/503', color: 'rose', values: backpressure },
    ],
    currentTick,
    s,
  );

  renderChart(
    'queue',
    [
      {
        label: 'queue_depth',
        color: 'blue',
        values: s.timeline.map((item) => item.queueDepth),
        fill: true,
      },
      {
        label: `capacity ${formatInt(c.queueCapacity)}`,
        color: 'amber',
        values: s.timeline.map(() => c.queueCapacity),
        dashed: true,
      },
    ],
    currentTick,
    s,
  );

  const flushSeries: ChartSeries[] = [
    {
      label: 'batch_flush_ms',
      color: 'amber',
      values: s.timeline.map((item) => item.batchFlushMs),
      fill: true,
    },
  ];
  if (s.totals.peakFlushMs >= c.dbStatementTimeoutMs * 0.3) {
    flushSeries.push({
      label: `statement_timeout ${formatInt(c.dbStatementTimeoutMs)} ms`,
      color: 'rose',
      values: s.timeline.map(() => c.dbStatementTimeoutMs),
      dashed: true,
    });
  }
  renderChart('latency', flushSeries, currentTick, s);

  renderChart(
    'memory',
    [
      {
        label: 'edge rss_bytes',
        color: 'violet',
        values: s.timeline.map((item) => item.edgeRssMb),
        fill: true,
      },
      { label: 'api-ts rss_bytes', color: 'blue', values: s.timeline.map((item) => item.apiRssMb) },
      {
        label: `edge 95% soft cap (${(c.maxRssMb * 0.95).toFixed(1)} MB)`,
        color: 'rose',
        values: s.timeline.map(() => c.maxRssMb * 0.95),
        dashed: true,
      },
    ],
    currentTick,
    s,
  );

  // Keep the chart header in sync with the currently displayed point (used by aria labels).
  const latencyCard = qs<HTMLElement>('[data-chart="latency"]');
  latencyCard.dataset.currentFlushMs = point.batchFlushMs.toFixed(1);
}

function updateEventLog(point: TimelinePoint, s: Scenario): void {
  const container = qs<HTMLOListElement>('#eventLog');
  const visible = s.events
    .filter((event) => event.tick <= point.tick)
    .slice()
    .reverse();
  setText('eventCount', `${visible.length} / ${s.events.length} events`);

  if (visible.length === 0) {
    container.innerHTML = '<li class="empty-state">No notable events yet. Play or scrub forward.</li>';
    return;
  }

  container.innerHTML = visible
    .map(
      (event) => `
      <li class="event-item level-${event.level}">
        <span class="event-tick">T+${event.tick}s</span>
        <div>
          <div class="event-head">
            <span class="event-level">${escapeHtml(event.level)}</span>
            <span class="event-stage">${escapeHtml(event.stage)}</span>
            <span class="event-title">${escapeHtml(event.title)}</span>
          </div>
          <p class="event-detail">${escapeHtml(event.detail)}</p>
        </div>
      </li>`,
    )
    .join('');
}

function updateBriefing(s: Scenario): void {
  setText('briefingTitle', s.title);
  setText('briefingDescription', s.description);
  const c = s.constants;
  const items: Array<[string, string]> = [
    ['Seed', `0x${s.seed.toString(16)}`],
    ['Tick length', `${s.tickSeconds}s simulated · ${s.timeline.length} ticks`],
    ['Queue bound', `${formatInt(c.queueCapacity)} events`],
    ['Batch window', `${c.batchWindowMs} ms · max ${formatInt(c.batchMaxEvents)} events`],
    ['Statement timeout', `${formatInt(c.dbStatementTimeoutMs)} ms SET LOCAL`],
    ['Dedup LRU', `${formatInt(c.dedupMaxEntries)} keys · TTL 600s`],
    ['Rate buckets', `${formatInt(c.rateBucketCapacity)} cap · ${formatInt(c.rateRefillPerSec)}/s · ${c.activeClientIps} IPs`],
    ['Edge RSS cap', `${c.maxRssMb} MB (shed at 95%)`],
    ['Body limit', `${formatInt(c.maxBodyBytes)} bytes`],
    ['Replay window', `${c.signatureToleranceSecs}s signature tolerance`],
  ];
  qs<HTMLDListElement>('#configList').innerHTML = items
    .map(
      ([label, value]) =>
        `<div class="config-item"><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`,
    )
    .join('');
}

function updateArtifacts(): void {
  if (!manifest) return;
  const list = qs<HTMLUListElement>('#artifactList');
  list.innerHTML = manifest.artifacts
    .map(
      (file) =>
        `<li><a href="./telemetry/${encodeURIComponent(file)}" target="_blank" rel="noreferrer"><span>${escapeHtml(file)}</span><span class="artifact-size">JSON ↗</span></a></li>`,
    )
    .join('');
}

function update(): void {
  if (!scenario) return;
  const point = scenario.timeline[currentTick];
  if (!point) return;
  const s = scenario;
  const c = s.constants;

  // Controls.
  const scrubber = qs<HTMLInputElement>('#scrubber');
  scrubber.max = String(s.timeline.length - 1);
  scrubber.value = String(currentTick);
  setText('tickLabel', `T+${point.tSec}s`);
  setText('tickCounter', `${currentTick + 1} / ${s.timeline.length}`);

  // Status.
  const status = updateStatus(point, s);
  const banner = qs<HTMLElement>('#statusBanner');
  banner.className = `status-banner status-${status.tone}`;
  setText('statusTitle', status.title);
  setText('statusDetail', status.detail);

  // KPI cards.
  const queueRatio = point.queueDepth / c.queueCapacity;
  const edgeRatio = point.edgeRssMb / c.maxRssMb;
  const backpressure = point.rateLimited + point.memoryShed + point.queueFull;

  setText('kpiOffered', formatInt(point.offered));
  setText('kpiOfferedSub', `requests per ${s.tickSeconds}s tick · peak ${formatInt(s.totals.peakOffered)}`);

  setText('kpiAccepted', formatInt(point.accepted));
  setText('kpiAcceptedSub', `cumulative ${formatInt(point.acceptedTotal)} · 202 queued`);

  setText('kpiBackpressure', formatInt(backpressure));
  setText(
    'kpiBackpressureSub',
    `${formatInt(point.rateLimited)} 429 · ${formatInt(point.memoryShed)} mem · ${formatInt(point.queueFull)} queue`,
  );

  setText('kpiSignature', formatInt(point.badSignature));
  setText(
    'kpiSignatureSub',
    `${formatPct(point.badSignature / Math.max(1, point.offered))} of offered · HMAC mismatch/stale`,
  );

  setText('kpiDedup', formatPct(point.dedupRatio));
  setText(
    'kpiDedupSub',
    `${formatInt(point.duplicates)} replayed · ${formatInt(point.dedupEntries)} / ${formatInt(c.dedupMaxEntries)} LRU`,
  );

  setText('kpiQueue', `${formatInt(point.queueDepth)} / ${formatInt(c.queueCapacity)}`);
  setMeter('kpiQueueBar', queueRatio, 0.75, 0.9);
  setText(
    'kpiQueueSub',
    `${formatPct(queueRatio)} full · flushed ${formatInt(point.batchEvents)} this tick`,
  );

  setText('kpiFlush', `${point.batchFlushMs.toFixed(1)} ms`);
  setText(
    'kpiFlushSub',
    `batch ${formatInt(point.batchEvents)} events · limit ${formatInt(c.dbStatementTimeoutMs)} ms`,
  );

  setText('kpiDlq', formatInt(point.dlqTotal));
  setText('kpiDlqSub', `this tick +${formatInt(point.dlq)} · status ${point.dbState}`);

  setText('kpiEdgeRss', `${point.edgeRssMb.toFixed(1)} MB`);
  setMeter('kpiEdgeRssBar', edgeRatio, 0.85, 0.95);
  setText(
    'kpiEdgeRssSub',
    `soft cap ${c.maxRssMb} MB · ${formatInt(point.dedupEntries)} dedup entries${
      point.memoryPressure ? ' · SHEDDING' : ''
    }`,
  );

  setText('kpiApiRss', `${point.apiRssMb.toFixed(1)} MB`);
  setText('kpiApiRssSub', `not a hard bound · queue ${formatPct(queueRatio)}`);

  // Pipeline + charts + log.
  updateStages(point, s);
  updateCharts(point, s);
  updateEventLog(point, s);
}

async function loadScenario(id: string, autoplay: boolean): Promise<void> {
  if (!manifest) return;
  const entry = manifest.scenarios.find((item) => item.id === id) ?? manifest.scenarios[0];
  if (!entry) return;
  pause();
  const loaded = await fetchJson<Scenario>(`./telemetry/${entry.file}`);
  scenario = loaded;
  currentTick = 0;
  const select = qs<HTMLSelectElement>('#scenarioSelect');
  select.value = loaded.id;
  updateBriefing(loaded);
  update();
  if (autoplay) {
    play();
  }
}

async function boot(): Promise<void> {
  try {
    manifest = await fetchJson<Manifest>('./telemetry/manifest.json');
    setText('manifestStamp', `generated ${manifest.generatedAt.slice(0, 10)} · schema v${manifest.schemaVersion}`);
    const badge = qs<HTMLElement>('#manifestBadge');
    badge.textContent = manifest.deterministic ? 'deterministic · no runtime RNG' : 'pre-generated artifacts';
    badge.title = `${manifest.generator} — ${manifest.note}`;

    const select = qs<HTMLSelectElement>('#scenarioSelect');
    select.innerHTML = manifest.scenarios
      .map((item) => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.title)}</option>`)
      .join('');
    updateArtifacts();

    select.addEventListener('change', () => {
      void loadScenario(select.value, true).catch(showFatal);
    });

    qs<HTMLButtonElement>('#btnPlay').addEventListener('click', () => {
      if (playing) {
        pause();
      } else {
        play();
      }
    });

    qs<HTMLButtonElement>('#btnStep').addEventListener('click', () => {
      pause();
      if (!scenario) return;
      currentTick = Math.min(scenario.timeline.length - 1, currentTick + 1);
      update();
    });

    qs<HTMLButtonElement>('#btnRestart').addEventListener('click', () => {
      if (!scenario) return;
      currentTick = 0;
      update();
      if (playing) schedule();
    });

    const speedSelect = qs<HTMLSelectElement>('#speedSelect');
    speedSelect.addEventListener('change', () => {
      speed = Number(speedSelect.value) || 1;
      if (playing) schedule();
    });

    const scrubber = qs<HTMLInputElement>('#scrubber');
    scrubber.addEventListener('input', () => {
      pause();
      currentTick = Number(scrubber.value);
      update();
    });

    updatePlayButton();
    const first = manifest.scenarios[0];
    if (!first) {
      showFatal(new Error('Telemetry manifest contains no scenarios.'));
      return;
    }
    await loadScenario(first.id, true);
    registerSimWebMcpTools(simController);
  } catch (error) {
    showFatal(error instanceof Error ? error : new Error(String(error)));
  }
}

function showFatal(error: Error): void {
  pause();
  const banner = qs<HTMLElement>('#statusBanner');
  banner.className = 'status-banner status-danger';
  setText('statusTitle', 'FAILED TO LOAD TELEMETRY');
  setText(
    'statusDetail',
    `${error.message} — run "pnpm run export:telemetry" and reload (artifacts must exist under public/telemetry/).`,
  );
}

void boot();
