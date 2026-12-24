//! Claude Code's login, found without reading its secret (`login-source.ts`).

use super::auth::Auth;

/// `"keychain"`, `"file"` or nothing.
pub fn claude_login_source(auth: &Auth) -> Option<&'static str> {
    if auth.keychain_enabled() {
        let found = auth
            .keychain_accounts()
            .iter()
            .any(|a| auth.find_keychain_item(a.as_deref(), false).status == Some(0));
        if found {
            return Some("keychain");
        }
    }
    auth.env().home().join(".claude").join(".credentials.json").exists().then_some("file")
}
