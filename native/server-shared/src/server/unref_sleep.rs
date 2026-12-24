//! `server/lib/unref-sleep.ts`: a pending wait that does not block shutdown,
//! which is what a tokio timer already is.

use std::time::Duration;

pub async fn sleep(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}
