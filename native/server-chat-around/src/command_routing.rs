//! Which provider a slash command is routed by (`server/routes/commandRouting.ts`),
//! and the small JavaScript text rules the routes of this crate share.

/// Is `c` white space or a line terminator for JavaScript (`\s`, `trim`)?
pub(crate) fn is_js_space(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

/// `String.prototype.trim`.
pub(crate) fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_space)
}

/// `text.slice(0, units)`, counted in UTF-16 units. A character cut in half is left out.
pub(crate) fn utf16_head(text: &str, units: usize) -> &str {
    let mut used = 0;
    for (at, c) in text.char_indices() {
        used += c.len_utf16();
        if used > units {
            return &text[..at];
        }
    }
    text
}

/// The provider a topic declares, without falling back on the registry.
pub fn declared_provider_name(topic_provider: Option<&str>, default_provider: Option<&str>) -> Option<String> {
    let filled = |v: Option<&str>| v.map(js_trim).filter(|v| !v.is_empty()).map(str::to_string);
    match filled(topic_provider) {
        // Legacy coercion: "claude-code-team" was never a registered chat provider.
        Some(declared) if declared == "claude-code-team" => Some("claude-code".into()),
        Some(declared) => Some(declared),
        None => filled(default_provider),
    }
}

/// The answer to `/reasoning` on a provider without an on/off switch (shown to the person).
pub fn reasoning_elsewhere_message(declared: Option<&str>) -> String {
    let who = declared.map(js_trim).filter(|v| !v.is_empty()).unwrap_or("questo provider");
    format!("Su {who} il ragionamento non si accende e non si spegne: se il provider ha livelli di sforzo, si regolano con /effort <low|medium|high|xhigh|max>.")
}

/// The default model of the DECLARED provider; `lookup` answers `None` for one not registered here.
pub fn fallback_model_for(topic_provider: Option<&str>, default_provider: Option<&str>, lookup: impl FnOnce(&str) -> Option<String>) -> Option<String> {
    lookup(&declared_provider_name(topic_provider, default_provider)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_is_cut_and_trimmed_as_javascript_does() {
        assert_eq!(utf16_head("a😀b", 2), "a");
        assert_eq!(utf16_head("a😀b", 3), "a😀");
        assert_eq!(js_trim("\u{feff} x \u{a0}"), "x");
        assert_eq!(declared_provider_name(Some(" claude-code-team "), None).as_deref(), Some("claude-code"));
    }
}
