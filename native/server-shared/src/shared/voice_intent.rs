//! `shared/voice-intent.ts`: what the voice loop decides a spoken reply means.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VoiceIntent {
    Approve,
    Feedback,
    Close,
}
