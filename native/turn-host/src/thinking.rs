//! Port of `server/lib/thinking-generation.ts` and `thinkingConfigFor`
//! (`server/lib/native-parity.ts`): which thinking parameter a model takes.

use serde_json::{json, Value};

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum Generation {
    Adaptive,
    Adaptive46,
    Legacy,
}

/// The digits at the start of `s` when the run is one or two long; `None` otherwise.
fn short_number(s: &str) -> Option<(u32, &str)> {
    let end = s.find(|c: char| !c.is_ascii_digit()).unwrap_or(s.len());
    if end == 0 || end > 2 {
        return None;
    }
    Some((s[..end].parse().ok()?, &s[end..]))
}

pub fn generation_of(model: &str) -> Generation {
    let lower = model.trim().to_lowercase();
    let bare = lower.strip_suffix("[1m]").unwrap_or(&lower);
    let Some(rest) = bare.strip_prefix("claude-") else { return Generation::Legacy };
    if rest.starts_with(|c: char| c.is_ascii_digit()) {
        return Generation::Legacy;
    }
    let family_len = rest.find(|c: char| !c.is_ascii_lowercase()).unwrap_or(rest.len());
    let (family, after) = rest.split_at(family_len);
    let Some((major, after_major)) = after.strip_prefix('-').and_then(short_number) else {
        return Generation::Adaptive;
    };
    // `(?:-(\d{1,2})(?!\d))?`: a digit run longer than two (a date) is no minor.
    let minor = after_major.strip_prefix('-').and_then(short_number).map(|(n, _)| n).unwrap_or(0);
    if !matches!(family, "opus" | "sonnet" | "haiku") || family.is_empty() {
        return Generation::Adaptive;
    }
    match (major, minor) {
        (m, _) if m < 4 => Generation::Legacy,
        (4, n) if n <= 5 => Generation::Legacy,
        (4, 6) if family == "opus" || family == "sonnet" => Generation::Adaptive46,
        _ => Generation::Adaptive,
    }
}

fn budget_for(tier: &str) -> u32 {
    match tier {
        "medium" => 4_000,
        "high" => 10_000,
        "xhigh" => 24_000,
        "max" => 32_000,
        _ => 0,
    }
}

pub struct Thinking {
    pub thinking: Option<Value>,
    pub output_config: Option<Value>,
    pub min_max_tokens: u32,
}

pub fn config_for(model: &str, effort: Option<&str>) -> Thinking {
    let tier = effort.unwrap_or("").trim().to_lowercase();
    let generation = generation_of(model);
    if generation == Generation::Legacy {
        let budget = budget_for(&tier);
        return if budget > 0 {
            Thinking { thinking: Some(json!({"type":"enabled","budget_tokens":budget})), output_config: None, min_max_tokens: budget + 4096 }
        } else {
            Thinking { thinking: None, output_config: None, min_max_tokens: 0 }
        };
    }
    let known = matches!(tier.as_str(), "low" | "medium" | "high" | "xhigh" | "max");
    let sent = if generation == Generation::Adaptive46 && tier == "xhigh" { "high" } else { tier.as_str() };
    Thinking {
        thinking: Some(json!({"type":"adaptive","display":"summarized"})),
        output_config: known.then(|| json!({"effort": sent})),
        min_max_tokens: 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generations_match_the_ts_table() {
        assert_eq!(generation_of("gpt-4"), Generation::Legacy);
        assert_eq!(generation_of("claude-3-5-sonnet"), Generation::Legacy);
        assert_eq!(generation_of("claude-sonnet-4-5-20250929"), Generation::Legacy);
        assert_eq!(generation_of("claude-opus-4-20250514"), Generation::Legacy);
        assert_eq!(generation_of("claude-opus-4-6"), Generation::Adaptive46);
        assert_eq!(generation_of("claude-haiku-4-6"), Generation::Adaptive);
        assert_eq!(generation_of("claude-sonnet-5-5[1m]"), Generation::Adaptive);
        assert_eq!(generation_of("claude-fable-5-2"), Generation::Adaptive);
        assert_eq!(generation_of("claude-weird"), Generation::Adaptive);
    }

    #[test]
    fn legacy_budget_raises_the_cap() {
        let t = config_for("claude-sonnet-4-5", Some("high"));
        assert_eq!(t.min_max_tokens, 14_096);
        assert!(config_for("claude-sonnet-4-5", Some("low")).thinking.is_none());
    }

    #[test]
    fn xhigh_clamps_on_46() {
        let t = config_for("claude-opus-4-6", Some("xhigh"));
        assert_eq!(t.output_config.unwrap()["effort"], "high");
    }
}
