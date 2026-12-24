//! Which Claude plan this machine is signed in with: two labels, nothing else
//! (`providers/claude/subscription.ts`).

use std::sync::{Mutex, MutexGuard};

use serde::Serialize;
use serde_json::Value;

use crate::ports::provider::Credentials;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ClaudeSubscription {
    #[serde(rename = "type")]
    pub kind: Option<String>,
    pub tier: Option<String>,
}

/// An allow list, and each value must look like a label: the document it sits
/// in is the credential.
fn label(value: &Value) -> Option<String> {
    let text = value.as_str()?;
    let plain = (1..=48).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_');
    plain.then(|| text.to_owned())
}

fn subscription_from(credentials: Option<&Value>) -> Option<ClaudeSubscription> {
    let found = credentials?;
    let kind = label(&found["subscriptionType"]);
    let tier = label(&found["rateLimitTier"]);
    (kind.is_some() || tier.is_some()).then_some(ClaudeSubscription { kind, tier })
}

/// The cache Bun keeps at module level; the server holds one.
#[derive(Default)]
pub struct SubscriptionReader {
    cached: Mutex<Option<Option<ClaudeSubscription>>>,
    /// Single flight: how many reads ended.
    reads: Mutex<u64>,
    reading: tokio::sync::Mutex<()>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl SubscriptionReader {
    /// The plan as the last read left it; before any read, the files only.
    pub fn read(&self, store: &dyn Credentials) -> Option<ClaudeSubscription> {
        if let Some(value) = lock(&self.cached).as_ref() {
            return value.clone();
        }
        subscription_from(store.read_files().ok().flatten().as_ref())
    }

    /// Reads the store again; a failed read keeps the previous value.
    pub async fn refresh(&self, store: &dyn Credentials) {
        let seen = *lock(&self.reads);
        let _turn = self.reading.lock().await;
        if *lock(&self.reads) != seen {
            return;
        }
        match store.read().await {
            Ok(found) => *lock(&self.cached) = Some(subscription_from(found.as_ref())),
            Err(error) => eprintln!("[subscription] read skipped: {error}"),
        }
        *lock(&self.reads) += 1;
    }
}
