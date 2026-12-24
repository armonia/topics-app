//! Bounded cache with a time to live for retried POSTs (`server/lib/idempotency-cache.ts`).

use std::collections::HashMap;

pub const DEFAULT_TTL_MS: i64 = 60_000;
pub const DEFAULT_MAX_SIZE: usize = 128;

pub struct IdempotencyCache {
    ttl_ms: i64,
    max_size: usize,
    entries: HashMap<String, (String, i64)>,
}

impl Default for IdempotencyCache {
    fn default() -> Self {
        Self::new(DEFAULT_TTL_MS, DEFAULT_MAX_SIZE)
    }
}

impl IdempotencyCache {
    pub fn new(ttl_ms: i64, max_size: usize) -> Self {
        Self { ttl_ms, max_size, entries: HashMap::new() }
    }

    /// An expired entry is dropped on the way.
    pub fn lookup(&mut self, key: &str, now_ms: i64) -> Option<String> {
        let (value, expires_at) = self.entries.get(key)?;
        if *expires_at < now_ms {
            self.entries.remove(key);
            return None;
        }
        Some(value.clone())
    }

    pub fn remember(&mut self, key: &str, value: &str, now_ms: i64) {
        self.entries.insert(key.to_string(), (value.to_string(), now_ms.saturating_add(self.ttl_ms)));
        if self.entries.len() > self.max_size {
            self.entries.retain(|_, (_, expires_at)| *expires_at >= now_ms);
        }
    }

    /// Expired entries not yet swept included.
    pub fn size(&self) -> usize {
        self.entries.len()
    }
}
