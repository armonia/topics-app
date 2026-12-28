//! `providers/machine-payment.ts`: how the board's work is paid for on this
//! machine. A person on a subscription must never read dollars, so what cannot
//! be read is «unknown», never «metered». Only the KIND of a login leaves this
//! file, never a credential.

use std::path::PathBuf;

use serde_json::Value;
use topics_server_native_agent::access::base_url::{base_url, DEFAULT_ANTHROPIC_BASE_URL};
use topics_server_native_agent::access::Access;
use topics_server_providers::api::Capability;

use super::Providers;
use crate::App;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Payment {
    Plan,
    Metered,
}

fn var(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

fn read_login(path: PathBuf) -> Option<Value> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

fn set(value: &Value) -> bool {
    !matches!(value, Value::Null | Value::Bool(false)) && value.as_str() != Some("")
}

fn codex() -> Option<Payment> {
    // `codex exec` takes this key before the stored login.
    if var("CODEX_API_KEY").is_some() {
        return Some(Payment::Metered);
    }
    let home = var("CODEX_HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(var("HOME").or_else(|| var("USERPROFILE")).unwrap_or_default()).join(".codex"));
    let login = read_login(home.join("auth.json")).unwrap_or(Value::Null);
    if login["auth_mode"] == "apikey" {
        return Some(Payment::Metered);
    }
    if set(&login["tokens"]) {
        return Some(Payment::Plan);
    }
    (set(&login["OPENAI_API_KEY"]) || var("OPENAI_API_KEY").is_some()).then_some(Payment::Metered)
}

fn claude_code(access: Option<&Access>) -> Option<Payment> {
    let access = access?;
    if var("ANTHROPIC_API_KEY").is_some() {
        // Printing mode takes the key before the login. Behind another address
        // whoever answers there decides with which login.
        return (base_url(&access.env) == DEFAULT_ANTHROPIC_BASE_URL).then_some(Payment::Metered);
    }
    access.auth.has_credentials().then_some(Payment::Plan)
}

fn muse() -> Option<Payment> {
    // The key wins over the login.
    if var("META_API_KEY").is_some() {
        return Some(Payment::Metered);
    }
    let path = var("MUSE_AUTH_PATH").map(PathBuf::from).unwrap_or_else(|| {
        let config = var("XDG_CONFIG_HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(var("HOME").unwrap_or_default()).join(".config"));
        config.join("muse").join("auth.json")
    });
    read_login(path).map(|_| Payment::Plan)
}

/// How one engine pays; `None` when its login cannot be read or tells nothing.
fn engine_payment(name: &str, access: Option<&Access>) -> Option<Payment> {
    match name {
        "codex" => codex(),
        "claude-code" => claude_code(access),
        "muse" => muse(),
        // The native engine only signs in with the Claude login.
        "topics" => access.filter(|a| a.auth.has_credentials()).map(|_| Payment::Plan),
        _ => None,
    }
}

/// `machinePayment()`: only an engine that can run a card counts.
pub(crate) fn machine_payment(app: &App) -> &'static str {
    let Some(providers) = app.services.find::<Providers>() else { return "unknown" };
    let access = app.services.find::<Access>();
    let kinds: Vec<Payment> = providers
        .registry
        .list()
        .into_iter()
        .filter(|p| p.connected && p.capabilities.contains(&Capability::CodingTasks))
        .filter_map(|p| engine_payment(&p.name, access.as_deref()))
        .collect();
    match (kinds.contains(&Payment::Metered), kinds.contains(&Payment::Plan)) {
        (true, true) => "mixed",
        (true, false) => "metered",
        (false, true) => "plan",
        (false, false) => "unknown",
    }
}

#[cfg(test)]
mod env_tests {
    use super::*;

    #[test]
    fn a_codex_key_in_the_variable_is_paid_by_use() {
        let empty = std::env::temp_dir().join(format!("codex-none-{}", std::process::id()));
        std::env::set_var("CODEX_HOME", &empty);
        let before = std::env::var_os("OPENAI_API_KEY");
        std::env::remove_var("OPENAI_API_KEY");
        std::env::set_var("CODEX_API_KEY", "k");
        let keyed = matches!(codex(), Some(Payment::Metered));
        std::env::remove_var("CODEX_API_KEY");
        let bare = codex().is_none();
        std::env::remove_var("CODEX_HOME");
        if let Some(key) = before {
            std::env::set_var("OPENAI_API_KEY", key);
        }
        assert!(keyed && bare);
    }
}
