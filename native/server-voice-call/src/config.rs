//! The configuration of the voice calls (`config.ts`): every value has a generic
//! default. The environment and the device's time zone come from the host.

use crate::js;
use chrono::{DateTime, Datelike, FixedOffset, NaiveDateTime, Offset, TimeZone, Timelike, Utc};
use chrono_tz::Tz;

pub const VOICE_BRIDGE_PATH: &str = "/ws/voice/bridge";
pub const DEFAULT_VOICE_MODEL: &str = "gemini-3.8-live";
/// An explicit male voice: without it Gemini uses its default.
pub const DEFAULT_VOICE_NAME: &str = "Algenib";
pub const DEFAULT_QUICK_MODEL: &str = "qwen/qwen3.8-27b";
pub const DEFAULT_ASSISTANT: &str = "Jarvis";
/// Words the input transcription is told to expect, before the names of the call.
pub const DEFAULT_VOCABULARY: [&str; 5] = ["Dimmi tutto", "Topics", "sottoagenti", "preventivo", "chiudi la chiamata"];

#[derive(Debug, Clone, Default)]
pub struct VoiceSettings {
    pub model: String,
    pub voice: String,
    /// the brain's model; empty = Gemini thinks alone
    pub brain_model: String,
    pub brain_provider: String,
    pub brain_effort: String,
    pub quick_model: String,
    pub assistant: String,
    pub org: String,
    pub agent_label: String,
    pub vocabulary: Vec<String>,
    /// IANA time zone of "now" in the prompts; empty = the device's
    pub time_zone: String,
    pub thinking_level: String,
    pub speak_while_thinking: bool,
    pub debug: bool,
    /// minutes within which a call back resumes the thread; 0 = never
    pub resume_min: f64,
    pub scenarios: String,
    pub gemini_key: String,
    pub groq_key: String,
}

pub fn voice_settings(env: impl Fn(&str) -> Option<String>) -> VoiceSettings {
    let get = |k: &str, default: &str| {
        let v = env(k).map(|v| js::trim(&v).to_string()).unwrap_or_default();
        if v.is_empty() { default.to_string() } else { v }
    };
    let brain = get("TOPICS_VOICE_BRAIN_MODEL", "");
    let resume = js::parse_number(&get("TOPICS_VOICE_RESUME_MIN", "10"));
    VoiceSettings {
        model: get("TOPICS_VOICE_MODEL", DEFAULT_VOICE_MODEL),
        voice: get("TOPICS_VOICE_NAME", DEFAULT_VOICE_NAME),
        brain_model: if brain == "0" { String::new() } else { brain },
        brain_provider: get("TOPICS_VOICE_BRAIN_PROVIDER", ""),
        brain_effort: get("TOPICS_VOICE_BRAIN_EFFORT", ""),
        quick_model: get("TOPICS_VOICE_QUICK_MODEL", DEFAULT_QUICK_MODEL),
        assistant: get("TOPICS_VOICE_ASSISTANT", DEFAULT_ASSISTANT),
        org: get("TOPICS_VOICE_ORG", ""),
        agent_label: get("TOPICS_VOICE_AGENT_LABEL", ""),
        vocabulary: get("TOPICS_VOICE_VOCABULARY", "").split(',').map(|w| js::trim(w).to_string()).filter(|w| !w.is_empty()).collect(),
        time_zone: get("TOPICS_VOICE_TZ", ""),
        thinking_level: get("TOPICS_VOICE_THINKING_LEVEL", "low"),
        speak_while_thinking: get("TOPICS_VOICE_SPEAK_WHILE_THINKING", "") == "1",
        debug: get("TOPICS_VOICE_DEBUG", "") == "1",
        resume_min: if resume.is_nan() { 0.0 } else { resume.max(0.0) },
        scenarios: get("TOPICS_VOICE_SCENARIOS", ""),
        gemini_key: get("GEMINI_API_KEY", ""),
        groq_key: get("GROQ_API_KEY", ""),
    }
}

/// `+01`, `+0130`, `+01:30`
fn offset_zone(name: &str) -> Option<FixedOffset> {
    let sign = match name.as_bytes().first()? {
        b'+' => 1,
        b'-' => -1,
        _ => return None,
    };
    let rest = &name[1..];
    let digits: String = match rest.len() {
        2 => format!("{rest}00"),
        4 => rest.to_string(),
        5 if rest.as_bytes()[2] == b':' => rest.replacen(':', "", 1),
        _ => return None,
    };
    if !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let (h, m): (i32, i32) = (digits[..2].parse().ok()?, digits[2..].parse().ok()?);
    if h > 23 || m > 59 {
        return None;
    }
    FixedOffset::east_opt(sign * (h * 3600 + m * 60))
}

fn wall_clock(at_ms: f64, zone: &str) -> Option<NaiveDateTime> {
    let utc: DateTime<Utc> = DateTime::from_timestamp_millis(at_ms.floor() as i64)?;
    if let Some(offset) = offset_zone(zone) {
        return Some(utc.with_timezone(&offset).naive_local());
    }
    let tz = Tz::from_str_insensitive(zone).ok()?;
    let offset = tz.offset_from_utc_datetime(&utc.naive_utc()).fix();
    Some(utc.with_timezone(&offset).naive_local())
}

/// The wall clock in the configured zone, else the device's, else UTC.
fn zoned(at_ms: f64, time_zone: &str, device_zone: &str) -> NaiveDateTime {
    [time_zone, device_zone, "UTC"].iter().find_map(|z| wall_clock(at_ms, z)).unwrap_or_default()
}

/// "sabato 14/11/2026, 18:05": what the prompts call now.
pub fn spoken_now(at_ms: f64, time_zone: &str, device_zone: &str) -> String {
    const DAYS: [&str; 7] = ["lunedì", "martedì", "mercoledì", "giovedì", "venerdì", "sabato", "domenica"];
    let t = zoned(at_ms, time_zone, device_zone);
    format!(
        "{} {:02}/{:02}/{}, {:02}:{:02}",
        DAYS[t.weekday().num_days_from_monday() as usize],
        t.day(),
        t.month(),
        t.year(),
        t.hour(),
        t.minute()
    )
}

/// `20261114-180501`, the start of a recording's file name.
pub fn stamp(at_ms: f64, time_zone: &str, device_zone: &str) -> String {
    let t = zoned(at_ms, time_zone, device_zone);
    format!("{}{:02}{:02}-{:02}{:02}{:02}", t.year(), t.month(), t.day(), t.hour(), t.minute(), t.second())
}

#[cfg(test)]
mod env_tests {
    use super::*;

    #[test]
    fn the_brain_provider_is_the_one_named() {
        std::env::set_var("TOPICS_VOICE_BRAIN_PROVIDER", "codex");
        assert_eq!(voice_settings(|k| std::env::var(k).ok()).brain_provider, "codex");
        std::env::remove_var("TOPICS_VOICE_BRAIN_PROVIDER");
        assert_eq!(voice_settings(|k| std::env::var(k).ok()).brain_provider, "");
    }
}
