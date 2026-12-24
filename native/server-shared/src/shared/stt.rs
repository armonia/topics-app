//! `shared/stt.ts`: the shapes of `/api/stt`, `/api/stt/capabilities` and the
//! realtime token.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SttProviderId {
    Elevenlabs,
    Openai,
    Deepgram,
    Groq,
    Local,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SttProviderStatus {
    pub id: SttProviderId,
    pub available: bool,
    pub model: String,
    /// Why it is not available.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// An engine that fell over before another answered.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SttAttempt {
    pub provider: SttProviderId,
    pub error: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SttResult {
    pub transcript: String,
    pub provider: SttProviderId,
    pub model: String,
    pub language: Option<String>,
    pub duration_ms: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempts: Option<Vec<SttAttempt>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SttCapabilities {
    pub available: bool,
    pub provider: Option<SttProviderId>,
    pub model: Option<String>,
    pub providers: Vec<SttProviderStatus>,
    pub language: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub realtime: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SttRealtimeToken {
    pub token: String,
    pub model: String,
    pub sample_rate: f64,
    pub audio_format: String,
    pub language: Option<String>,
}
