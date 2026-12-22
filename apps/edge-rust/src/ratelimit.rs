use parking_lot::Mutex;
use std::collections::HashMap;
use std::time::{Duration, Instant};

struct Bucket {
    tokens: f64,
    last_refill: Instant,
    last_seen: Instant,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct RateDecision {
    pub allowed: bool,
    pub retry_after_secs: u64,
    pub remaining: u64,
}

/// Per-key token bucket limiter with a hard bound on the number of tracked
/// keys. Overflow triggers idle-bucket cleanup and then oldest-bucket eviction
/// so memory cannot grow with the number of spoofed source addresses.
pub(crate) struct RateLimiter {
    buckets: Mutex<HashMap<String, Bucket>>,
    capacity: f64,
    refill_per_sec: f64,
    max_buckets: usize,
    idle: Duration,
}

impl RateLimiter {
    pub fn new(capacity: f64, refill_per_sec: f64, max_buckets: usize, idle: Duration) -> Self {
        Self {
            buckets: Mutex::new(HashMap::new()),
            capacity: capacity.max(1.0),
            refill_per_sec: refill_per_sec.max(0.001),
            max_buckets: max_buckets.max(1),
            idle,
        }
    }

    pub fn check(&self, key: &str) -> RateDecision {
        let now = Instant::now();
        let mut map = self.buckets.lock();

        if !map.contains_key(key) && map.len() >= self.max_buckets {
            map.retain(|_, bucket| now.saturating_duration_since(bucket.last_seen) < self.idle);
            if map.len() >= self.max_buckets {
                if let Some(oldest_key) = map
                    .iter()
                    .min_by_key(|(_, bucket)| bucket.last_seen)
                    .map(|(k, _)| k.clone())
                {
                    map.remove(&oldest_key);
                }
            }
        }

        let capacity = self.capacity;
        let refill = self.refill_per_sec;
        let bucket = map.entry(key.to_string()).or_insert_with(|| Bucket {
            tokens: capacity,
            last_refill: now,
            last_seen: now,
        });

        let elapsed = now
            .saturating_duration_since(bucket.last_refill)
            .as_secs_f64();
        if elapsed > 0.0 {
            bucket.tokens = (bucket.tokens + elapsed * refill).min(capacity);
            bucket.last_refill = now;
        }
        bucket.last_seen = now;

        if bucket.tokens >= 1.0 {
            bucket.tokens -= 1.0;
            RateDecision {
                allowed: true,
                retry_after_secs: 0,
                remaining: bucket.tokens.floor() as u64,
            }
        } else {
            let deficit = 1.0 - bucket.tokens;
            let retry_after_secs = (deficit / refill).ceil().max(1.0) as u64;
            RateDecision {
                allowed: false,
                retry_after_secs,
                remaining: 0,
            }
        }
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.buckets.lock().len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_burst_up_to_capacity_then_denies_with_retry_after() {
        let limiter = RateLimiter::new(3.0, 1.0, 100, Duration::from_secs(60));
        for i in 0..3 {
            let decision = limiter.check("10.0.0.1");
            assert!(decision.allowed, "request {i} should be allowed");
        }
        let denied = limiter.check("10.0.0.1");
        assert!(!denied.allowed);
        assert!(denied.retry_after_secs >= 1);
    }

    #[test]
    fn refills_over_time() {
        let limiter = RateLimiter::new(1.0, 50.0, 100, Duration::from_secs(60));
        assert!(limiter.check("10.0.0.2").allowed);
        assert!(!limiter.check("10.0.0.2").allowed);
        std::thread::sleep(Duration::from_millis(40));
        assert!(limiter.check("10.0.0.2").allowed);
    }

    #[test]
    fn tracks_keys_independently() {
        let limiter = RateLimiter::new(1.0, 0.01, 100, Duration::from_secs(60));
        assert!(limiter.check("a").allowed);
        assert!(!limiter.check("a").allowed);
        assert!(limiter.check("b").allowed);
    }

    #[test]
    fn bucket_map_is_bounded() {
        let limiter = RateLimiter::new(5.0, 1.0, 4, Duration::from_secs(60));
        for i in 0..50 {
            limiter.check(&format!("ip-{i}"));
        }
        assert!(
            limiter.len() <= 4,
            "bucket map must stay bounded, got {}",
            limiter.len()
        );
    }
}
