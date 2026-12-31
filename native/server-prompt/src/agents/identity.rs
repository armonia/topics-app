//! The reading half of `shared/agent-identity.ts`: the one of `server-shared`.

/// `[\s]` of JavaScript, for a regex.
pub(crate) use topics_server_js::SPACE_CLASS as JS_SPACE;

/// `(name, job)`.
pub(crate) fn parse(text: &str) -> (String, String) {
    let identity = topics_server_shared::shared::agent_identity::parse_identity(text);
    (identity.name, identity.job)
}
