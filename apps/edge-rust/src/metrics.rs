use prometheus::{
    Encoder, Gauge, Histogram, HistogramOpts, IntCounter, IntCounterVec, IntGauge, Opts, Registry,
    TextEncoder,
};
use std::sync::Arc;

pub(crate) struct Metrics {
    registry: Registry,
    pub requests_total: IntCounterVec,
    pub request_duration: Histogram,
    pub rate_limited_total: IntCounter,
    pub signature_failures_total: IntCounterVec,
    pub dedup_hits_total: IntCounter,
    pub dedup_misses_total: IntCounter,
    /// Exact metric name required by the ingestion SLO dashboard.
    pub dedup_ratio: Gauge,
    pub dedup_entries: IntGauge,
    pub upstream_errors_total: IntCounter,
    pub events_forwarded_total: IntCounterVec,
    pub memory_shed_total: IntCounter,
    pub rss_cap_hits_total: IntCounter,
    /// Exact metric name required by the ingestion SLO dashboard.
    pub rss_bytes: IntGauge,
}

impl Metrics {
    pub fn new() -> Arc<Self> {
        let registry = Registry::new();

        let requests_total = IntCounterVec::new(
            Opts::new("edge_requests_total", "HTTP requests handled by the edge"),
            &["method", "status"],
        )
        .expect("valid metric");
        let request_duration = Histogram::with_opts(
            HistogramOpts::new("edge_request_duration_seconds", "Edge request duration").buckets(
                vec![
                    0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 3.0,
                ],
            ),
        )
        .expect("valid metric");
        let rate_limited_total = IntCounter::new(
            "rate_limited_total",
            "Requests rejected with 429 by the token bucket",
        )
        .expect("valid metric");
        let signature_failures_total = IntCounterVec::new(
            Opts::new(
                "signature_failures_total",
                "Rejected webhook signatures by reason",
            ),
            &["reason"],
        )
        .expect("valid metric");
        // Zero-initialize known reasons so the series is visible on /metrics
        // (and alertable) before the first signature failure occurs.
        for reason in [
            "missing_timestamp",
            "invalid_timestamp",
            "stale_timestamp",
            "missing_signature",
            "invalid_signature_format",
            "invalid_signature",
            "unknown_tenant",
        ] {
            signature_failures_total
                .with_label_values(&[reason])
                .inc_by(0);
        }
        let dedup_hits_total = IntCounter::new(
            "dedup_hits_total",
            "Requests with a duplicate or in-flight Idempotency-Key",
        )
        .expect("valid metric");
        let dedup_misses_total = IntCounter::new(
            "dedup_misses_total",
            "Requests with a fresh Idempotency-Key forwarded upstream",
        )
        .expect("valid metric");
        let dedup_ratio = Gauge::new("dedup_ratio", "dedup_hits / (dedup_hits + dedup_misses)")
            .expect("valid metric");
        let dedup_entries = IntGauge::new(
            "dedup_entries",
            "Idempotency-Key entries currently tracked in memory",
        )
        .expect("valid metric");
        let upstream_errors_total = IntCounter::new(
            "upstream_errors_total",
            "Failed upstream forwarding attempts",
        )
        .expect("valid metric");
        let events_forwarded_total = IntCounterVec::new(
            Opts::new(
                "events_forwarded_total",
                "Forwarded upstream outcomes by status",
            ),
            &["status"],
        )
        .expect("valid metric");
        let memory_shed_total = IntCounter::new(
            "memory_shed_total",
            "Requests shed with 503 because of cooperative memory pressure",
        )
        .expect("valid metric");
        let rss_cap_hits_total = IntCounter::new(
            "rss_cap_hits_total",
            "Times the cooperative RSS soft cap was crossed",
        )
        .expect("valid metric");
        let rss_bytes = IntGauge::new("rss_bytes", "Resident set size of the edge process")
            .expect("valid metric");

        for collector in [
            Box::new(requests_total.clone()) as Box<dyn prometheus::core::Collector>,
            Box::new(request_duration.clone()),
            Box::new(rate_limited_total.clone()),
            Box::new(signature_failures_total.clone()),
            Box::new(dedup_hits_total.clone()),
            Box::new(dedup_misses_total.clone()),
            Box::new(dedup_ratio.clone()),
            Box::new(dedup_entries.clone()),
            Box::new(upstream_errors_total.clone()),
            Box::new(events_forwarded_total.clone()),
            Box::new(memory_shed_total.clone()),
            Box::new(rss_cap_hits_total.clone()),
            Box::new(rss_bytes.clone()),
        ] {
            registry.register(collector).expect("metric registration");
        }

        Arc::new(Self {
            registry,
            requests_total,
            request_duration,
            rate_limited_total,
            signature_failures_total,
            dedup_hits_total,
            dedup_misses_total,
            dedup_ratio,
            dedup_entries,
            upstream_errors_total,
            events_forwarded_total,
            memory_shed_total,
            rss_cap_hits_total,
            rss_bytes,
        })
    }

    pub fn record_dedup_hit(&self) {
        self.dedup_hits_total.inc();
        self.refresh_dedup_ratio();
    }

    pub fn record_dedup_miss(&self) {
        self.dedup_misses_total.inc();
        self.refresh_dedup_ratio();
    }

    pub fn refresh_dedup_ratio(&self) {
        let hits = self.dedup_hits_total.get() as f64;
        let misses = self.dedup_misses_total.get() as f64;
        let total = hits + misses;
        self.dedup_ratio
            .set(if total > 0.0 { hits / total } else { 0.0 });
    }

    pub fn encode(&self) -> String {
        let mut buffer = Vec::new();
        let encoder = TextEncoder::new();
        let families = self.registry.gather();
        if encoder.encode(&families, &mut buffer).is_err() {
            return String::new();
        }
        String::from_utf8(buffer).unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exposes_required_metric_names_and_computes_dedup_ratio() {
        let metrics = Metrics::new();
        metrics.record_dedup_miss();
        metrics.record_dedup_miss();
        metrics.record_dedup_hit();
        metrics.rss_bytes.set(1024);
        let rendered = metrics.encode();
        assert!(rendered.contains("# TYPE dedup_ratio gauge"));
        assert!(rendered.contains("dedup_ratio 0.3333"));
        assert!(rendered.contains("rss_bytes 1024"));
        assert!(rendered.contains("dedup_hits_total 1"));
        assert!(rendered.contains("dedup_misses_total 2"));
    }
}
