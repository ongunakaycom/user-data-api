use axum::body::Bytes;
use lru::LruCache;
use parking_lot::Mutex;
use std::num::NonZeroUsize;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tokio::sync::watch;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ForwardOutcome {
    pub status: u16,
    pub content_type: String,
    pub body: Bytes,
    pub retry_after: Option<String>,
}

enum State {
    InFlight {
        token: u64,
        tx: watch::Sender<Option<ForwardOutcome>>,
    },
    Completed(ForwardOutcome),
}

struct Entry {
    state: State,
    expires_at: Instant,
}

pub(crate) enum Acquire {
    /// This caller owns the upstream forward for the key.
    Leader {
        token: u64,
        tx: watch::Sender<Option<ForwardOutcome>>,
    },
    /// The key completed recently with a stored outcome; replay it.
    Duplicate(ForwardOutcome),
    /// Another request for the same key is currently in flight.
    Wait(watch::Receiver<Option<ForwardOutcome>>),
}

/// Bounded, TTL-based Idempotency-Key dedup with in-flight coalescing.
///
/// - The first request for `(tenant, Idempotency-Key)` becomes the leader.
/// - Concurrent duplicates wait on the leader's outcome and replay it.
/// - Completed outcomes are retained for `ttl` (bounded LRU) so retries after
///   a response are answered locally without touching api-ts.
/// - Only outcomes the caller marks as storable (2xx) are retained; failures
///   release the key so the client can retry.
/// - State is per edge replica. Cross-replica dedup is still enforced at the
///   batch writer via `ON CONFLICT (tenant_id, event_id) DO NOTHING`.
pub(crate) struct DedupCache {
    entries: Mutex<LruCache<String, Entry>>,
    ttl: Duration,
    inflight_timeout: Duration,
    next_token: AtomicU64,
}

impl DedupCache {
    pub fn new(max_entries: usize, ttl: Duration, inflight_timeout: Duration) -> Self {
        let capacity = NonZeroUsize::new(max_entries.max(1)).expect("capacity > 0");
        Self {
            entries: Mutex::new(LruCache::new(capacity)),
            ttl,
            inflight_timeout,
            next_token: AtomicU64::new(1),
        }
    }

    pub fn acquire(&self, key: &str) -> Acquire {
        let now = Instant::now();
        let mut entries = self.entries.lock();

        if let Some(entry) = entries.get(key) {
            if entry.expires_at > now {
                match &entry.state {
                    State::Completed(outcome) => return Acquire::Duplicate(outcome.clone()),
                    State::InFlight { tx, .. } => return Acquire::Wait(tx.subscribe()),
                }
            }
        }
        // Missing or expired: drop the stale entry (if any) and become leader.
        entries.pop(key);
        let token = self.next_token.fetch_add(1, Ordering::Relaxed);
        let (tx, _rx) = watch::channel(None);
        entries.put(
            key.to_string(),
            Entry {
                state: State::InFlight {
                    token,
                    tx: tx.clone(),
                },
                expires_at: now + self.inflight_timeout,
            },
        );
        Acquire::Leader { token, tx }
    }

    /// Publishes the outcome to waiters and updates the cache. When `store` is
    /// false the key is released so a later request retries upstream.
    pub fn complete(
        &self,
        key: &str,
        token: u64,
        tx: &watch::Sender<Option<ForwardOutcome>>,
        outcome: ForwardOutcome,
        store: bool,
    ) {
        let _ = tx.send(Some(outcome.clone()));
        let now = Instant::now();
        let mut entries = self.entries.lock();

        // Expired entries never block a new leader's completion.
        if matches!(entries.peek(key), Some(entry) if entry.expires_at <= now) {
            entries.pop(key);
        }
        let owns_entry = match entries.peek(key) {
            None => true,
            Some(Entry {
                state: State::InFlight { token: current, .. },
                ..
            }) => *current == token,
            Some(Entry {
                state: State::Completed(_),
                ..
            }) => false,
        };
        if owns_entry {
            if store {
                entries.put(
                    key.to_string(),
                    Entry {
                        state: State::Completed(outcome),
                        expires_at: now + self.ttl,
                    },
                );
            } else {
                entries.pop(key);
            }
        }
    }

    pub fn len(&self) -> usize {
        self.entries.lock().len()
    }
}

pub(crate) async fn wait_outcome(
    rx: &mut watch::Receiver<Option<ForwardOutcome>>,
    timeout: Duration,
) -> Option<ForwardOutcome> {
    match tokio::time::timeout(timeout, rx.wait_for(|value| value.is_some())).await {
        Ok(Ok(value)) => value.clone(),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn outcome(status: u16, body: &'static str) -> ForwardOutcome {
        ForwardOutcome {
            status,
            content_type: "application/json".to_string(),
            body: Bytes::from_static(body.as_bytes()),
            retry_after: None,
        }
    }

    #[tokio::test]
    async fn coalesces_concurrent_duplicates_and_replays_completed_outcome() {
        let cache = DedupCache::new(8, Duration::from_secs(60), Duration::from_secs(5));
        let (token, tx) = match cache.acquire("acme:k1") {
            Acquire::Leader { token, tx } => (token, tx),
            _ => panic!("first request must be leader"),
        };
        let mut rx = match cache.acquire("acme:k1") {
            Acquire::Wait(rx) => rx,
            _ => panic!("concurrent duplicate must wait"),
        };
        let stored = outcome(202, r#"{"accepted":true}"#);
        cache.complete("acme:k1", token, &tx, stored.clone(), true);

        let received = wait_outcome(&mut rx, Duration::from_millis(100))
            .await
            .expect("waiter receives leader outcome");
        assert_eq!(received, stored);

        match cache.acquire("acme:k1") {
            Acquire::Duplicate(outcome) => assert_eq!(outcome, stored),
            _ => panic!("completed key must replay without forwarding"),
        }
        assert_eq!(cache.len(), 1);
    }

    #[test]
    fn releases_key_when_outcome_is_not_storable() {
        let cache = DedupCache::new(8, Duration::from_secs(60), Duration::from_secs(5));
        let (token, tx) = match cache.acquire("acme:k1") {
            Acquire::Leader { token, tx } => (token, tx),
            _ => panic!("expected leader"),
        };
        cache.complete("acme:k1", token, &tx, outcome(503, "{}"), false);
        assert_eq!(cache.len(), 0);
        assert!(matches!(cache.acquire("acme:k1"), Acquire::Leader { .. }));
    }

    #[test]
    fn expires_completed_entries_after_ttl() {
        let cache = DedupCache::new(8, Duration::from_millis(25), Duration::from_secs(5));
        let (token, tx) = match cache.acquire("acme:k1") {
            Acquire::Leader { token, tx } => (token, tx),
            _ => panic!("expected leader"),
        };
        cache.complete("acme:k1", token, &tx, outcome(202, "{}"), true);
        assert!(matches!(cache.acquire("acme:k1"), Acquire::Duplicate(_)));
        std::thread::sleep(Duration::from_millis(40));
        assert!(matches!(cache.acquire("acme:k1"), Acquire::Leader { .. }));
    }

    #[test]
    fn evicts_least_recently_used_entries_at_capacity() {
        let cache = DedupCache::new(2, Duration::from_secs(60), Duration::from_secs(5));
        for index in 0..3 {
            let key = format!("acme:k{index}");
            let (token, tx) = match cache.acquire(&key) {
                Acquire::Leader { token, tx } => (token, tx),
                _ => panic!("expected leader"),
            };
            cache.complete(&key, token, &tx, outcome(202, "{}"), true);
        }
        assert_eq!(cache.len(), 2);
        // Oldest key was evicted and becomes a fresh leader.
        assert!(matches!(cache.acquire("acme:k0"), Acquire::Leader { .. }));
    }

    #[tokio::test]
    async fn wait_outcome_returns_none_on_timeout() {
        let (_tx, mut rx) = watch::channel::<Option<ForwardOutcome>>(None);
        assert!(wait_outcome(&mut rx, Duration::from_millis(20))
            .await
            .is_none());
    }
}
