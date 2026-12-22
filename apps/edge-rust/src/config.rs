use std::collections::HashMap;
use std::env;

const DEFAULT_TENANT_SECRETS: &str = "acme:dev-acme-secret,globex:dev-globex-secret";

#[derive(Debug, Clone)]
pub(crate) struct Config {
    pub port: u16,
    pub upstream_url: String,
    pub edge_auth_token: Option<String>,
    /// tenant id -> HMAC shared secret
    pub tenant_secrets: HashMap<String, String>,
    pub tenant_secrets_from_env: bool,
    /// Allowed clock skew / replay window for x-webhook-timestamp.
    pub signature_tolerance_secs: u64,
    pub dedup_max_entries: usize,
    pub dedup_ttl_secs: u64,
    /// Upper bound on how long an in-flight dedup entry blocks new leaders.
    pub dedup_inflight_timeout_ms: u64,
    pub rate_bucket_capacity: f64,
    pub rate_refill_per_sec: f64,
    pub rate_max_buckets: usize,
    pub rate_bucket_idle_secs: u64,
    pub upstream_timeout_ms: u64,
    pub body_limit_bytes: usize,
    pub max_rss_mb: u64,
}

fn env_or<T: std::str::FromStr>(key: &str, default: T) -> T {
    env::var(key)
        .ok()
        .and_then(|value| value.trim().parse::<T>().ok())
        .unwrap_or(default)
}

fn env_nonempty(key: &str) -> Option<String> {
    env::var(key)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

pub(crate) fn parse_tenant_secrets(raw: &str) -> HashMap<String, String> {
    let mut secrets = HashMap::new();
    for pair in raw.split(',') {
        let pair = pair.trim();
        if pair.is_empty() {
            continue;
        }
        if let Some((tenant, secret)) = pair.split_once(':') {
            let tenant = tenant.trim();
            let secret = secret.trim();
            if !tenant.is_empty() && !secret.is_empty() {
                secrets.insert(tenant.to_string(), secret.to_string());
            }
        }
    }
    secrets
}

impl Config {
    pub fn from_env() -> Self {
        let upstream =
            env_nonempty("UPSTREAM_URL").unwrap_or_else(|| "http://api-ts:3000".to_string());
        let (tenant_secrets, tenant_secrets_from_env) = match env_nonempty("TENANT_SECRETS") {
            Some(raw) => {
                let parsed = parse_tenant_secrets(&raw);
                if parsed.is_empty() {
                    (parse_tenant_secrets(DEFAULT_TENANT_SECRETS), false)
                } else {
                    (parsed, true)
                }
            }
            None => (parse_tenant_secrets(DEFAULT_TENANT_SECRETS), false),
        };
        Self {
            port: env_or("PORT", 8080u16),
            upstream_url: upstream.trim_end_matches('/').to_string(),
            edge_auth_token: env_nonempty("EDGE_AUTH_TOKEN"),
            tenant_secrets,
            tenant_secrets_from_env,
            signature_tolerance_secs: env_or("SIGNATURE_TOLERANCE_SECS", 300u64).max(1),
            dedup_max_entries: env_or("DEDUP_MAX_ENTRIES", 10_000usize).max(1),
            dedup_ttl_secs: env_or("DEDUP_TTL_SECS", 600u64).max(1),
            dedup_inflight_timeout_ms: env_or("DEDUP_INFLIGHT_TIMEOUT_MS", 10_000u64).max(100),
            rate_bucket_capacity: env_or("RATE_LIMIT_BUCKET_CAPACITY", 500f64).max(1.0),
            rate_refill_per_sec: env_or("RATE_LIMIT_REFILL_PER_SEC", 250f64).max(0.01),
            rate_max_buckets: env_or("RATE_LIMIT_MAX_BUCKETS", 10_000usize).max(1),
            rate_bucket_idle_secs: env_or("RATE_LIMIT_BUCKET_IDLE_SECS", 300u64).max(1),
            upstream_timeout_ms: env_or("UPSTREAM_TIMEOUT_MS", 3000u64).max(50),
            body_limit_bytes: env_or("BODY_LIMIT_BYTES", 1_048_576usize).max(1024),
            max_rss_mb: env_or("MAX_RSS_MB", 256u64).max(16),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_tenant_secrets_allowing_colons_in_secret() {
        let secrets =
            parse_tenant_secrets(" acme:sec:ret , globex:other , invalid, :empty, empty: ");
        assert_eq!(secrets.get("acme").map(String::as_str), Some("sec:ret"));
        assert_eq!(secrets.get("globex").map(String::as_str), Some("other"));
        assert_eq!(secrets.len(), 2);
    }
}
