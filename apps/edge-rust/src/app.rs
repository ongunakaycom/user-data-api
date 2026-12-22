use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::body::{to_bytes, Body, Bytes};
use axum::extract::{ConnectInfo, Request, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use serde_json::json;
use tracing::{debug, warn};

use crate::config::Config;
use crate::dedup::{wait_outcome, Acquire, DedupCache, ForwardOutcome};
use crate::memory::MemoryGuard;
use crate::metrics::Metrics;
use crate::ratelimit::RateLimiter;
use crate::signature;

#[derive(Clone)]
pub(crate) struct AppState {
    pub config: Arc<Config>,
    pub metrics: Arc<Metrics>,
    pub limiter: Arc<RateLimiter>,
    pub dedup: Arc<DedupCache>,
    pub memory: Arc<MemoryGuard>,
    pub client: reqwest::Client,
}

pub(crate) fn router(state: AppState) -> Router {
    Router::new()
        .route("/healthz", get(healthz))
        .route("/readyz", get(readyz))
        .route("/metrics", get(metrics_handler))
        .route("/v1/ingest", post(ingest))
        .layer(middleware::from_fn_with_state(state.clone(), track_metrics))
        .with_state(state)
}

pub(crate) fn now_epoch_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

async fn track_metrics(State(state): State<AppState>, req: Request, next: Next) -> Response {
    let method = req.method().clone();
    let started = Instant::now();
    let response = next.run(req).await;
    let status = response.status().as_u16().to_string();
    state
        .metrics
        .requests_total
        .with_label_values(&[method.as_str(), &status])
        .inc();
    state
        .metrics
        .request_duration
        .observe(started.elapsed().as_secs_f64());
    response
}

async fn healthz() -> &'static str {
    "ok"
}

async fn readyz(State(state): State<AppState>) -> Response {
    if state.memory.pressure() {
        error_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "memory_pressure",
            "Edge is shedding load due to memory pressure",
            Some(1),
        )
    } else {
        (StatusCode::OK, "ready").into_response()
    }
}

async fn metrics_handler(State(state): State<AppState>) -> Response {
    Response::builder()
        .status(StatusCode::OK)
        .header(
            header::CONTENT_TYPE,
            "text/plain; version=0.0.4; charset=utf-8",
        )
        .body(Body::from(state.metrics.encode()))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn header_str(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn is_token_like(value: &str, max_len: usize) -> bool {
    !value.is_empty()
        && value.len() <= max_len
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.' | b':'))
}

fn error_response(
    status: StatusCode,
    code: &str,
    message: &str,
    retry_after_secs: Option<u64>,
) -> Response {
    let body = json!({ "error": message, "code": code }).to_string();
    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(secs) = retry_after_secs {
        builder = builder.header(header::RETRY_AFTER, secs.max(1).to_string());
    }
    builder
        .body(Body::from(body))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn replay(outcome: ForwardOutcome, dedup_label: &str) -> Response {
    let stored = (200..300).contains(&outcome.status);
    let status = if stored && matches!(dedup_label, "duplicate" | "coalesced") {
        // Idempotent replay contract: fresh accepted work is 202, duplicates
        // and coalesced waiters receive 200 with x-edge-dedup set.
        StatusCode::OK
    } else {
        StatusCode::from_u16(outcome.status).unwrap_or(StatusCode::BAD_GATEWAY)
    };
    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, outcome.content_type)
        .header("x-edge-dedup", dedup_label);
    if let Some(retry_after) = outcome.retry_after {
        builder = builder.header(header::RETRY_AFTER, retry_after);
    }
    builder
        .body(Body::from(outcome.body))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn upstream_failure(state: &AppState) -> ForwardOutcome {
    state.metrics.upstream_errors_total.inc();
    ForwardOutcome {
        status: 503,
        content_type: "application/json".to_string(),
        body: Bytes::from_static(b"{\"error\":\"Upstream ingestion service unavailable\",\"code\":\"upstream_unavailable\"}"),
        retry_after: Some("1".to_string()),
    }
}

async fn forward(
    state: &AppState,
    tenant: &str,
    idempotency_key: &str,
    body: Bytes,
) -> ForwardOutcome {
    let url = format!("{}/v1/events", state.config.upstream_url);
    let mut builder = state
        .client
        .post(&url)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .header("x-tenant-id", tenant)
        .header("idempotency-key", idempotency_key)
        .header("x-edge-verified", "1")
        .body(body);
    if let Some(token) = &state.config.edge_auth_token {
        builder = builder.header("x-edge-auth-token", token);
    }

    match builder.send().await {
        Ok(response) => {
            let status = response.status().as_u16();
            state
                .metrics
                .events_forwarded_total
                .with_label_values(&[&status.to_string()])
                .inc();
            let content_type = response
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok())
                .unwrap_or("application/json")
                .to_string();
            let retry_after = response
                .headers()
                .get(reqwest::header::RETRY_AFTER)
                .and_then(|value| value.to_str().ok())
                .map(str::to_string);
            match response.bytes().await {
                Ok(bytes) => {
                    let retry_after = match retry_after {
                        Some(value) => Some(value),
                        None if status == 429 || status == 503 => Some("1".to_string()),
                        None => None,
                    };
                    ForwardOutcome {
                        status,
                        content_type,
                        body: bytes,
                        retry_after,
                    }
                }
                Err(error) => {
                    warn!(%error, "upstream response body read failed");
                    upstream_failure(state)
                }
            }
        }
        Err(error) => {
            debug!(%error, upstream = %state.config.upstream_url, "upstream forward failed");
            upstream_failure(state)
        }
    }
}

async fn ingest(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    req: Request,
) -> Response {
    // 1. Cooperative memory pressure: shed before the kernel OOM killer.
    if state.memory.pressure() {
        state.metrics.memory_shed_total.inc();
        return error_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "memory_pressure",
            "Edge is shedding load due to memory pressure",
            Some(1),
        );
    }

    // 2. Per-IP token bucket backpressure with Retry-After.
    let decision = state.limiter.check(&peer.ip().to_string());
    if !decision.allowed {
        state.metrics.rate_limited_total.inc();
        return error_response(
            StatusCode::TOO_MANY_REQUESTS,
            "rate_limited",
            "Too Many Requests",
            Some(decision.retry_after_secs),
        );
    }

    let (parts, body) = req.into_parts();
    let headers = &parts.headers;

    // 3. Required identity headers.
    let Some(tenant) = header_str(headers, "x-tenant-id") else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "missing_tenant",
            "Header \"x-tenant-id\" is required",
            None,
        );
    };
    if !is_token_like(&tenant, 64) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_tenant",
            "Header \"x-tenant-id\" is malformed",
            None,
        );
    }
    let Some(secret) = state.config.tenant_secrets.get(&tenant).cloned() else {
        state
            .metrics
            .signature_failures_total
            .with_label_values(&["unknown_tenant"])
            .inc();
        return error_response(
            StatusCode::UNAUTHORIZED,
            "unknown_tenant",
            "Unknown tenant",
            None,
        );
    };
    let Some(idempotency_key) = header_str(headers, "idempotency-key") else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "missing_idempotency_key",
            "Header \"Idempotency-Key\" is required",
            None,
        );
    };
    if !is_token_like(&idempotency_key, 128) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_idempotency_key",
            "Header \"Idempotency-Key\" is malformed",
            None,
        );
    }

    // 4. HMAC-SHA256 signature over "{timestamp}.{raw_body}" with replay window.
    let timestamp = header_str(headers, "x-webhook-timestamp");
    let signature_header = header_str(headers, "x-webhook-signature");
    let body_bytes = match to_bytes(body, state.config.body_limit_bytes).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return error_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                "payload_too_large",
                "Request body exceeds configured limit",
                None,
            );
        }
    };
    if let Err(error) = signature::verify(
        &secret,
        timestamp.as_deref(),
        signature_header.as_deref(),
        &body_bytes,
        state.config.signature_tolerance_secs,
        now_epoch_secs(),
    ) {
        state
            .metrics
            .signature_failures_total
            .with_label_values(&[error.code()])
            .inc();
        return error_response(
            StatusCode::UNAUTHORIZED,
            error.code(),
            "Webhook signature verification failed",
            None,
        );
    }

    // 5. Idempotency-Key dedup + in-flight coalescing.
    let key = format!("{tenant}:{idempotency_key}");
    match state.dedup.acquire(&key) {
        Acquire::Duplicate(outcome) => {
            state.metrics.record_dedup_hit();
            state.metrics.dedup_entries.set(state.dedup.len() as i64);
            replay(outcome, "duplicate")
        }
        Acquire::Wait(mut rx) => {
            state.metrics.record_dedup_hit();
            let timeout = Duration::from_millis(state.config.upstream_timeout_ms + 500);
            match wait_outcome(&mut rx, timeout).await {
                Some(outcome) => replay(outcome, "coalesced"),
                None => error_response(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "upstream_timeout",
                    "Timed out waiting for the in-flight request",
                    Some(1),
                ),
            }
        }
        Acquire::Leader { token, tx } => {
            state.metrics.record_dedup_miss();
            let task_state = state.clone();
            let key_owned = key;
            let tenant_owned = tenant;
            let idempotency_owned = idempotency_key;
            // Spawn so a client disconnect cannot cancel the shared forward and
            // leave waiters without an outcome.
            let handle = tokio::spawn(async move {
                let outcome =
                    forward(&task_state, &tenant_owned, &idempotency_owned, body_bytes).await;
                let store = (200..300).contains(&outcome.status);
                task_state
                    .dedup
                    .complete(&key_owned, token, &tx, outcome.clone(), store);
                task_state
                    .metrics
                    .dedup_entries
                    .set(task_state.dedup.len() as i64);
                outcome
            });
            match handle.await {
                Ok(outcome) => replay(outcome, "miss"),
                Err(error) => {
                    warn!(%error, "dedup leader task failed");
                    error_response(
                        StatusCode::BAD_GATEWAY,
                        "upstream_task_failed",
                        "Upstream forward task failed",
                        Some(1),
                    )
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::signature::sign;
    use axum::routing::post as mock_post;
    use axum::Json;
    use http_body_util::BodyExt;
    use parking_lot::Mutex;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use tower::ServiceExt;

    const BODY: &str = r#"{"id":"evt-1","type":"order.created","data":{"orderId":1}}"#;

    #[derive(Clone)]
    struct MockState {
        calls: Arc<AtomicUsize>,
        last_tenant: Arc<Mutex<Option<String>>>,
        last_auth: Arc<Mutex<Option<String>>>,
        respond_503: Arc<AtomicBool>,
    }

    async fn mock_events(
        State(mock): State<MockState>,
        headers: HeaderMap,
        body: Bytes,
    ) -> Response {
        mock.calls.fetch_add(1, Ordering::SeqCst);
        *mock.last_tenant.lock() = headers
            .get("x-tenant-id")
            .and_then(|value| value.to_str().ok())
            .map(str::to_string);
        *mock.last_auth.lock() = headers
            .get("x-edge-auth-token")
            .and_then(|value| value.to_str().ok())
            .map(str::to_string);
        if mock.respond_503.load(Ordering::SeqCst) {
            return Response::builder()
                .status(StatusCode::SERVICE_UNAVAILABLE)
                .header(header::RETRY_AFTER, "2")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"error":"queue full","code":"queue_full"}"#))
                .expect("response");
        }
        (
            StatusCode::ACCEPTED,
            Json(json!({ "accepted": true, "bytes": body.len() })),
        )
            .into_response()
    }

    struct MockUpstream {
        url: String,
        calls: Arc<AtomicUsize>,
        last_tenant: Arc<Mutex<Option<String>>>,
        last_auth: Arc<Mutex<Option<String>>>,
        respond_503: Arc<AtomicBool>,
        handle: tokio::task::JoinHandle<()>,
    }

    impl Drop for MockUpstream {
        fn drop(&mut self) {
            self.handle.abort();
        }
    }

    async fn spawn_mock_upstream() -> MockUpstream {
        let calls = Arc::new(AtomicUsize::new(0));
        let last_tenant = Arc::new(Mutex::new(None));
        let last_auth = Arc::new(Mutex::new(None));
        let respond_503 = Arc::new(AtomicBool::new(false));
        let mock = MockState {
            calls: calls.clone(),
            last_tenant: last_tenant.clone(),
            last_auth: last_auth.clone(),
            respond_503: respond_503.clone(),
        };
        let app = Router::new()
            .route("/v1/events", mock_post(mock_events))
            .with_state(mock);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock upstream");
        let addr = listener.local_addr().expect("mock addr");
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        MockUpstream {
            url: format!("http://{addr}"),
            calls,
            last_tenant,
            last_auth,
            respond_503,
            handle,
        }
    }

    fn test_config(upstream_url: String) -> Config {
        let mut tenant_secrets = HashMap::new();
        tenant_secrets.insert("acme".to_string(), "acme-secret".to_string());
        Config {
            port: 0,
            upstream_url,
            edge_auth_token: Some("internal-token".to_string()),
            tenant_secrets,
            tenant_secrets_from_env: true,
            signature_tolerance_secs: 300,
            dedup_max_entries: 64,
            dedup_ttl_secs: 60,
            dedup_inflight_timeout_ms: 5000,
            rate_bucket_capacity: 100.0,
            rate_refill_per_sec: 50.0,
            rate_max_buckets: 100,
            rate_bucket_idle_secs: 60,
            upstream_timeout_ms: 1000,
            body_limit_bytes: 64 * 1024,
            max_rss_mb: 256,
        }
    }

    fn test_state(config: Config) -> AppState {
        let config = Arc::new(config);
        let client = reqwest::Client::builder()
            .timeout(Duration::from_millis(config.upstream_timeout_ms))
            .build()
            .expect("client");
        AppState {
            metrics: Metrics::new(),
            limiter: Arc::new(RateLimiter::new(
                config.rate_bucket_capacity,
                config.rate_refill_per_sec,
                config.rate_max_buckets,
                Duration::from_secs(config.rate_bucket_idle_secs),
            )),
            dedup: Arc::new(DedupCache::new(
                config.dedup_max_entries,
                Duration::from_secs(config.dedup_ttl_secs),
                Duration::from_millis(config.dedup_inflight_timeout_ms),
            )),
            memory: MemoryGuard::new(config.max_rss_mb),
            client,
            config,
        }
    }

    fn signed_request(
        tenant: &str,
        key: &str,
        body: &str,
        timestamp: &str,
        secret: &str,
        peer: &str,
    ) -> Request<Body> {
        let sig = sign(secret, timestamp, body.as_bytes());
        Request::builder()
            .method("POST")
            .uri("/v1/ingest")
            .header(header::CONTENT_TYPE, "application/json")
            .header("x-tenant-id", tenant)
            .header("idempotency-key", key)
            .header("x-webhook-timestamp", timestamp)
            .header("x-webhook-signature", sig)
            .extension(ConnectInfo(peer.parse::<SocketAddr>().expect("peer addr")))
            .body(Body::from(body.to_string()))
            .expect("request")
    }

    async fn body_parts(response: Response) -> (StatusCode, HeaderMap, Bytes) {
        let status = response.status();
        let headers = response.headers().clone();
        let bytes = response
            .into_body()
            .collect()
            .await
            .expect("collect body")
            .to_bytes();
        (status, headers, bytes)
    }

    #[tokio::test]
    async fn forwards_once_and_dedups_retries_then_exposes_metrics() {
        let mock = spawn_mock_upstream().await;
        let state = test_state(test_config(mock.url.clone()));
        let app = router(state.clone());
        let timestamp = now_epoch_secs().to_string();

        let first = app
            .clone()
            .oneshot(signed_request(
                "acme",
                "key-1",
                BODY,
                &timestamp,
                "acme-secret",
                "203.0.113.10:40000",
            ))
            .await
            .expect("first response");
        let (status, headers, body) = body_parts(first).await;
        assert_eq!(status, StatusCode::ACCEPTED);
        assert_eq!(headers.get("x-edge-dedup").unwrap(), "miss");
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["accepted"], true);
        assert_eq!(mock.calls.load(Ordering::SeqCst), 1);
        assert_eq!(mock.last_tenant.lock().as_deref(), Some("acme"));
        assert_eq!(mock.last_auth.lock().as_deref(), Some("internal-token"));

        let retry = app
            .clone()
            .oneshot(signed_request(
                "acme",
                "key-1",
                BODY,
                &timestamp,
                "acme-secret",
                "203.0.113.10:40001",
            ))
            .await
            .expect("retry response");
        let (status, headers, _) = body_parts(retry).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(headers.get("x-edge-dedup").unwrap(), "duplicate");
        assert_eq!(
            mock.calls.load(Ordering::SeqCst),
            1,
            "duplicate must not reach api-ts"
        );

        let metrics_response = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/metrics")
                    .body(Body::empty())
                    .expect("metrics request"),
            )
            .await
            .expect("metrics response");
        let (_, _, metrics_body) = body_parts(metrics_response).await;
        let metrics = String::from_utf8(metrics_body.to_vec()).unwrap();
        assert!(metrics.contains("dedup_ratio 0.5"), "{metrics}");
        assert!(metrics.contains("# TYPE rss_bytes gauge"), "{metrics}");
        assert!(metrics.contains("rate_limited_total"));
        assert!(metrics.contains("signature_failures_total"));
    }

    #[tokio::test]
    async fn rejects_bad_signatures_and_stale_timestamps_before_upstream() {
        let mock = spawn_mock_upstream().await;
        let state = test_state(test_config(mock.url.clone()));
        let app = router(state.clone());
        let timestamp = now_epoch_secs().to_string();

        let bad_sig = app
            .clone()
            .oneshot(signed_request(
                "acme",
                "key-1",
                BODY,
                &timestamp,
                "wrong-secret",
                "203.0.113.11:40000",
            ))
            .await
            .expect("bad signature response");
        let (status, _, body) = body_parts(bad_sig).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["code"], "invalid_signature");

        let stale_timestamp = (now_epoch_secs() - 1000).to_string();
        let stale = app
            .clone()
            .oneshot(signed_request(
                "acme",
                "key-2",
                BODY,
                &stale_timestamp,
                "acme-secret",
                "203.0.113.11:40001",
            ))
            .await
            .expect("stale response");
        let (status, _, body) = body_parts(stale).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["code"], "stale_timestamp");
        assert_eq!(mock.calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn enforces_token_bucket_with_retry_after() {
        let mock = spawn_mock_upstream().await;
        let mut config = test_config(mock.url.clone());
        config.rate_bucket_capacity = 1.0;
        config.rate_refill_per_sec = 0.01;
        let app = router(test_state(config));
        let timestamp = now_epoch_secs().to_string();

        let allowed = app
            .clone()
            .oneshot(signed_request(
                "acme",
                "key-1",
                BODY,
                &timestamp,
                "acme-secret",
                "203.0.113.12:40000",
            ))
            .await
            .expect("allowed response");
        assert_eq!(body_parts(allowed).await.0, StatusCode::ACCEPTED);

        let limited = app
            .clone()
            .oneshot(signed_request(
                "acme",
                "key-2",
                BODY,
                &timestamp,
                "acme-secret",
                "203.0.113.12:40001",
            ))
            .await
            .expect("limited response");
        let (status, headers, body) = body_parts(limited).await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
        assert!(headers.get(header::RETRY_AFTER).is_some());
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["code"], "rate_limited");
        assert_eq!(mock.calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn propagates_upstream_backpressure_and_releases_failed_keys() {
        let mock = spawn_mock_upstream().await;
        mock.respond_503.store(true, Ordering::SeqCst);
        let state = test_state(test_config(mock.url.clone()));
        let app = router(state);
        let timestamp = now_epoch_secs().to_string();

        for attempt in 0..2 {
            let response = app
                .clone()
                .oneshot(signed_request(
                    "acme",
                    "key-1",
                    BODY,
                    &timestamp,
                    "acme-secret",
                    "203.0.113.13:40000",
                ))
                .await
                .expect("response");
            let (status, headers, _) = body_parts(response).await;
            assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
            assert_eq!(headers.get(header::RETRY_AFTER).unwrap(), "2");
            assert_eq!(
                mock.calls.load(Ordering::SeqCst),
                attempt + 1,
                "non-2xx outcomes must release the Idempotency-Key for retry"
            );
        }
    }
}
