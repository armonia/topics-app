//! Credentials, the API's address, the model catalog and the plan's windows.

pub async fn get_access_token() -> Option<String> {
    None
}

pub async fn recover_after_401(_stale: &str) -> Option<String> {
    None
}

pub fn anthropic_messages_url() -> String {
    "https://api.anthropic.com/v1/messages".into()
}

pub fn newest_claude_id(family: &str) -> String {
    family.to_string()
}
