//! `shared/provider-labels.ts`: the name a provider is shown by.

const PROVIDER_LABELS: &[(&str, &str)] = &[
    ("claude", "Claude API"),
    ("claude-code", "Claude Code"),
    ("codex", "Codex"),
    ("openai", "OpenAI API"),
    ("gemini", "Gemini CLI"),
    ("jcode", "jcode"),
    ("muse", "Muse"),
    ("topics", "Topics"),
];

/// `s.charAt(0).toUpperCase() + s.slice(1)`.
pub(crate) fn capitalize(text: &str) -> String {
    let mut chars = text.chars();
    match chars.next() {
        // `charAt` takes one UTF-16 unit: half a surrogate pair has no capital.
        Some(first) if first.len_utf16() == 1 => first.to_uppercase().chain(chars).collect(),
        _ => text.to_string(),
    }
}

pub fn provider_label(name: &str) -> String {
    PROVIDER_LABELS.iter().find(|(n, _)| *n == name).map_or_else(|| capitalize(name), |(_, label)| label.to_string())
}
