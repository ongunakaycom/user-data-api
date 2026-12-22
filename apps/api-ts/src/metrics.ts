export interface CounterSeries {
  help: string;
  values: Map<string, number>;
}

export interface GaugeSeries {
  help: string;
  value: number;
}

export interface HistogramSeries {
  help: string;
  buckets: number[];
  counts: number[];
  sum: number;
  count: number;
}

function formatLabels(labels: Record<string, string>): string {
  const entries = Object.entries(labels);
  if (entries.length === 0) {
    return '';
  }
  const rendered = entries
    .map(([key, value]) => `${key}="${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`)
    .join(',');
  return `{${rendered}}`;
}

function sanitizeMetricName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_:]/g, '_');
}

/**
 * Tiny dependency-free Prometheus text exposition registry. Gauges can have a
 * live provider so request-time facts such as RSS are sampled at scrape time.
 */
export class MetricsRegistry {
  private counters = new Map<string, CounterSeries>();
  private gauges = new Map<string, GaugeSeries>();
  private gaugeProviders = new Map<string, { help: string; provider: () => number }>();
  private histograms = new Map<string, HistogramSeries>();

  inc(name: string, help: string, value = 1, labels: Record<string, string> = {}): void {
    let series = this.counters.get(name);
    if (!series) {
      series = { help, values: new Map() };
      this.counters.set(name, series);
    }
    const key = formatLabels(labels);
    series.values.set(key, (series.values.get(key) ?? 0) + value);
  }

  getCounter(name: string, labels: Record<string, string> = {}): number {
    const series = this.counters.get(name);
    if (!series) {
      return 0;
    }
    return series.values.get(formatLabels(labels)) ?? 0;
  }

  setGauge(name: string, help: string, value: number): void {
    this.gauges.set(name, { help, value });
  }

  registerGaugeProvider(name: string, help: string, provider: () => number): void {
    this.gaugeProviders.set(name, { help, provider });
  }

  observeHistogramMs(name: string, help: string, valueMs: number, bucketsMs: number[]): void {
    let series = this.histograms.get(name);
    if (!series) {
      series = {
        help,
        buckets: [...bucketsMs].sort((a, b) => a - b),
        counts: new Array<number>(bucketsMs.length).fill(0),
        sum: 0,
        count: 0,
      };
      this.histograms.set(name, series);
    }
    series.sum += valueMs;
    series.count += 1;
    for (let i = 0; i < series.buckets.length; i += 1) {
      if (valueMs <= series.buckets[i]) {
        series.counts[i] += 1;
      }
    }
  }

  render(): string {
    const lines: string[] = [];

    for (const [name, series] of this.counters) {
      lines.push(`# HELP ${sanitizeMetricName(name)} ${series.help}`);
      lines.push(`# TYPE ${sanitizeMetricName(name)} counter`);
      for (const [labels, value] of series.values) {
        lines.push(`${sanitizeMetricName(name)}${labels} ${value}`);
      }
    }

    for (const [name, series] of this.gauges) {
      lines.push(`# HELP ${sanitizeMetricName(name)} ${series.help}`);
      lines.push(`# TYPE ${sanitizeMetricName(name)} gauge`);
      lines.push(`${sanitizeMetricName(name)} ${series.value}`);
    }

    for (const [name, gauge] of this.gaugeProviders) {
      const metricName = sanitizeMetricName(name);
      lines.push(`# HELP ${metricName} ${gauge.help}`);
      lines.push(`# TYPE ${metricName} gauge`);
      lines.push(`${metricName} ${gauge.provider()}`);
    }

    for (const [name, series] of this.histograms) {
      const metricName = sanitizeMetricName(name);
      lines.push(`# HELP ${metricName} ${series.help}`);
      lines.push(`# TYPE ${metricName} histogram`);
      for (let i = 0; i < series.buckets.length; i += 1) {
        lines.push(`${metricName}_bucket{le="${series.buckets[i]}"} ${series.counts[i]}`);
      }
      lines.push(`${metricName}_bucket{le="+Inf"} ${series.count}`);
      lines.push(`${metricName}_sum ${series.sum}`);
      lines.push(`${metricName}_count ${series.count}`);
    }

    return lines.length > 0 ? `${lines.join('\n')}\n` : '';
  }
}

export function createMetrics(): MetricsRegistry {
  const metrics = new MetricsRegistry();
  metrics.registerGaugeProvider('rss_bytes', 'Resident set size of the api-ts process', () => process.memoryUsage().rss);
  return metrics;
}
