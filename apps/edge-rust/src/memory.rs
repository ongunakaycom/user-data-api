use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

/// Cooperative memory guard. The process samples its resident set size and
/// sheds load (503 + cache purge) when it crosses the configured soft cap.
///
/// This is a self-defense mechanism, not a kernel guarantee: a hard limit must
/// also be enforced by the container runtime (e.g. compose `mem_limit`, which
/// is set higher than MAX_RSS_MB so the edge can shed before the OOM killer).
pub(crate) struct MemoryGuard {
    limit_bytes: u64,
    rss_bytes: AtomicU64,
    pressure: AtomicBool,
}

pub(crate) fn read_rss_bytes() -> Option<u64> {
    let statm = std::fs::read_to_string("/proc/self/statm").ok()?;
    let resident_pages: u64 = statm.split_whitespace().nth(1)?.parse().ok()?;
    Some(resident_pages * 4096)
}

impl MemoryGuard {
    pub fn new(limit_mb: u64) -> Arc<Self> {
        Arc::new(Self {
            limit_bytes: limit_mb.saturating_mul(1024 * 1024),
            rss_bytes: AtomicU64::new(0),
            pressure: AtomicBool::new(false),
        })
    }

    pub fn pressure(&self) -> bool {
        self.pressure.load(Ordering::Relaxed)
    }

    pub fn limit_bytes(&self) -> u64 {
        self.limit_bytes
    }

    /// Samples RSS and updates the pressure flag with hysteresis
    /// (enter at 95% of the limit, leave below 85%).
    /// Returns `(rss_bytes, newly_pressured)`.
    pub fn sample_and_update(&self) -> (u64, bool) {
        let rss = read_rss_bytes().unwrap_or(0);
        self.rss_bytes.store(rss, Ordering::Relaxed);
        let ratio = if self.limit_bytes == 0 {
            1.0
        } else {
            rss as f64 / self.limit_bytes as f64
        };
        let was_pressured = self.pressure.load(Ordering::Relaxed);
        let pressured = if ratio >= 0.95 {
            true
        } else if ratio < 0.85 {
            false
        } else {
            was_pressured
        };
        self.pressure.store(pressured, Ordering::Relaxed);
        (rss, pressured && !was_pressured)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_rss_on_linux() {
        if cfg!(target_os = "linux") {
            let rss = read_rss_bytes().expect("statm readable on linux");
            assert!(rss > 0);
        }
    }

    #[test]
    fn limit_is_stored_in_bytes() {
        let guard = MemoryGuard::new(64);
        assert_eq!(guard.limit_bytes(), 64 * 1024 * 1024);
        assert!(!guard.pressure());
    }
}
