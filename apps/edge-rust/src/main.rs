mod app;
mod config;
mod dedup;
mod memory;
mod metrics;
mod ratelimit;
mod signature;

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use tracing::{info, warn};

use crate::app::AppState;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    let config = Arc::new(config::Config::from_env());
    if !config.tenant_secrets_from_env {
        warn!("TENANT_SECRETS is not set; using development default tenant secrets");
    }

    let metrics = metrics::Metrics::new();
    let limiter = Arc::new(ratelimit::RateLimiter::new(
        config.rate_bucket_capacity,
        config.rate_refill_per_sec,
        config.rate_max_buckets,
        Duration::from_secs(config.rate_bucket_idle_secs),
    ));
    let dedup = Arc::new(dedup::DedupCache::new(
        config.dedup_max_entries,
        Duration::from_secs(config.dedup_ttl_secs),
        Duration::from_millis(config.dedup_inflight_timeout_ms),
    ));
    let memory = memory::MemoryGuard::new(config.max_rss_mb);
    let client = reqwest::Client::builder()
        .pool_max_idle_per_host(64)
        .timeout(Duration::from_millis(config.upstream_timeout_ms))
        .build()?;

    let state = AppState {
        config: config.clone(),
        metrics: metrics.clone(),
        limiter,
        dedup: dedup.clone(),
        memory: memory.clone(),
        client,
    };

    // Memory watchdog: sample RSS, publish gauges, and flag pressure for shedding.
    let watchdog_metrics = metrics.clone();
    let watchdog_dedup = dedup.clone();
    let watchdog_guard = memory.clone();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_millis(250));
        loop {
            tick.tick().await;
            let (rss, newly_pressured) = watchdog_guard.sample_and_update();
            watchdog_metrics.rss_bytes.set(rss as i64);
            watchdog_metrics
                .dedup_entries
                .set(watchdog_dedup.len() as i64);
            if newly_pressured {
                watchdog_metrics.rss_cap_hits_total.inc();
                warn!(
                    rss_bytes = rss,
                    limit_bytes = watchdog_guard.limit_bytes(),
                    "soft RSS cap reached: shedding ingest traffic with 503 + Retry-After"
                );
            }
        }
    });

    let addr = SocketAddr::from(([0, 0, 0, 0], config.port));
    let listener = tokio::net::TcpListener::bind(addr).await?;
    info!(
        port = config.port,
        upstream = %config.upstream_url,
        tenants = config.tenant_secrets.len(),
        dedup_max_entries = config.dedup_max_entries,
        max_rss_mb = config.max_rss_mb,
        rate_bucket_capacity = config.rate_bucket_capacity,
        rate_refill_per_sec = config.rate_refill_per_sec,
        "edge-rust listening"
    );

    axum::serve(
        listener,
        app::router(state).into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await?;

    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut signal) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            signal.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
    info!("shutdown signal received");
}
