//! Which `thinking` parameter a Claude model id accepts
//! (`server/lib/thinking-generation.ts`).

use super::js;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum ThinkingGeneration {
    Adaptive,
    Adaptive46,
    Legacy,
}

impl ThinkingGeneration {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Adaptive => "adaptive",
            Self::Adaptive46 => "adaptive-4-6",
            Self::Legacy => "legacy",
        }
    }
}

fn digits(s: &str) -> usize {
    s.bytes().take_while(u8::is_ascii_digit).count()
}

pub fn thinking_generation_of(model: &str) -> ThinkingGeneration {
    use ThinkingGeneration::{Adaptive, Adaptive46, Legacy};
    let lower = js::trim(model).to_lowercase();
    let bare = lower.strip_suffix("[1m]").unwrap_or(&lower);
    let Some(rest) = bare.strip_prefix("claude-") else { return Legacy };
    if digits(rest) > 0 {
        return Legacy;
    }
    let letters = rest.bytes().take_while(u8::is_ascii_lowercase).count();
    let (family, tail) = rest.split_at(letters);
    let Some(tail) = tail.strip_prefix('-').filter(|t| letters > 0 && digits(t) > 0) else { return Adaptive };
    let (major, tail) = tail.split_at(digits(tail).min(2));
    // One or two digits; a longer run is a date, not a minor version.
    let minor = tail
        .strip_prefix('-')
        .filter(|t| (1..=2).contains(&digits(t)))
        .and_then(|t| t[..digits(t)].parse::<u32>().ok())
        .unwrap_or(0);
    let major: u32 = major.parse().unwrap_or(0);
    if !matches!(family, "opus" | "sonnet" | "haiku") {
        return Adaptive;
    }
    match (major, minor) {
        (0..=3, _) | (4, 0..=5) => Legacy,
        (4, 6) if family != "haiku" => Adaptive46,
        _ => Adaptive,
    }
}
