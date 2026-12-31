//! Which provider a slash command is routed by (`server/routes/commandRouting.ts`),
//! and the small JavaScript text rules the routes of this crate share.


pub(crate) use topics_server_js::js_trim;

pub(crate) use topics_server_js::utf16_head;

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
