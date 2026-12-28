//! The columns of `app_settings` the providers read and write
//! (`services/app-settings.ts`): the value set in Settings, else the
//! environment, else the default of the caller.

use topics_server_core::rusqlite::{self, types::Value as Sql, OptionalExtension};
use topics_server_core::{js, Db, DbError};

use super::{env, filled_env};

/// The row; every `None` is "never touched".
#[derive(Debug, Clone, Default)]
pub struct Settings {
    pub ai_provider: Option<String>,
    pub agent_runtime: Option<String>,
    pub claude_model: Option<String>,
    pub openai_model: Option<String>,
    pub openai_max_tokens: Option<f64>,
    pub codex_model: Option<String>,
    pub codex_reasoning_effort: Option<String>,
    pub muse_model: Option<String>,
    pub claude_code_permission_mode: Option<String>,
    pub codex_approval_mode: Option<String>,
    pub claude_code_enabled: Option<bool>,
    pub agent_bin_paths: Option<String>,
}

fn read_row(db: &rusqlite::Connection) -> rusqlite::Result<Option<Settings>> {
    db.query_row(
        "SELECT ai_provider, agent_runtime, claude_model, openai_model, openai_max_tokens, codex_model,
                codex_reasoning_effort, muse_model, claude_code_permission_mode, codex_approval_mode,
                claude_code_enabled, agent_bin_paths
           FROM app_settings WHERE id = 1",
        [],
        |r| {
            Ok(Settings {
                ai_provider: r.get(0)?,
                agent_runtime: r.get(1)?,
                claude_model: r.get(2)?,
                openai_model: r.get(3)?,
                openai_max_tokens: r.get(4)?,
                codex_model: r.get(5)?,
                codex_reasoning_effort: r.get(6)?,
                muse_model: r.get(7)?,
                claude_code_permission_mode: r.get(8)?,
                codex_approval_mode: r.get(9)?,
                claude_code_enabled: r.get::<_, Option<i64>>(10)?.map(|v| v == 1),
                agent_bin_paths: r.get(11)?,
            })
        },
    )
    .optional()
}

/// `getAppSettings`: a row that cannot be read is an untouched one.
pub fn settings(db: &Db) -> Settings {
    db.read_blocking(read_row).ok().flatten().unwrap_or_default()
}

fn first(values: [Option<String>; 2]) -> Option<String> {
    values.into_iter().flatten().find(|v| !v.is_empty())
}

/// The names of the columns `update` may write.
const WRITABLE: [&str; 6] = ["ai_provider", "claude_model", "claude_max_tokens", "openai_model", "openai_max_tokens", "agent_bin_paths"];

/// `updateAppSettings` for the columns this area writes.
pub async fn update(db: &Db, patch: Vec<(&'static str, Sql)>) -> Result<(), DbError> {
    let patch: Vec<_> = patch.into_iter().filter(|(c, _)| WRITABLE.contains(c)).collect();
    if patch.is_empty() {
        return Ok(());
    }
    db.write(move |db| {
        let sets: Vec<String> = patch.iter().enumerate().map(|(i, (column, _))| format!("{column} = ?{}", i + 1)).collect();
        let mut values: Vec<Sql> = patch.into_iter().map(|(_, v)| v).collect();
        values.push(Sql::Text(js::iso_time(js::now_ms())));
        db.execute(
            &format!("UPDATE app_settings SET {}, updated_at = ?{} WHERE id = 1", sets.join(", "), values.len()),
            rusqlite::params_from_iter(values),
        )
    })
    .await
    .map(|_| ())
}

pub fn ai_provider(s: &Settings) -> Option<String> {
    first([s.ai_provider.clone(), env("AI_PROVIDER")])
}

pub fn claude_model(s: &Settings) -> Option<String> {
    first([s.claude_model.clone(), env("CLAUDE_MODEL")])
}

pub fn claude_code_model(s: &Settings) -> Option<String> {
    s.claude_model.clone().filter(|m| !m.is_empty()).or_else(|| filled_env("CLAUDE_CODE_MODEL")).or_else(|| filled_env("CLAUDE_MODEL"))
}

pub fn openai_model(s: &Settings) -> Option<String> {
    first([s.openai_model.clone(), env("OPENAI_MODEL")])
}

/// `parseInt` of the variable when the setting is empty.
pub fn openai_max_tokens(s: &Settings) -> Option<f64> {
    s.openai_max_tokens.or_else(|| {
        let raw = filled_env("OPENAI_MAX_TOKENS")?;
        let digits: String = raw.trim_start().chars().take_while(char::is_ascii_digit).collect();
        digits.parse().ok()
    })
}

pub fn codex_model(s: &Settings) -> Option<String> {
    first([s.codex_model.clone(), env("CODEX_MODEL")])
}

pub fn muse_model(s: &Settings) -> Option<String> {
    first([s.muse_model.clone(), env("MUSE_MODEL")])
}

pub fn claude_code_permission_mode(s: &Settings) -> Option<String> {
    first([s.claude_code_permission_mode.clone(), env("CLAUDE_CODE_PERMISSION_MODE")])
}

fn approval(raw: Option<String>, who: &str) -> Option<String> {
    let raw = raw.filter(|r| !r.is_empty())?;
    if raw == "auto" || raw == "full-access" {
        return Some(raw);
    }
    eprintln!("[app-settings] Ignoring invalid {who} approval mode '{raw}' (expected 'auto' | 'full-access')");
    None
}

pub fn codex_approval_mode(s: &Settings) -> Option<String> {
    approval(first([s.codex_approval_mode.clone(), env("CODEX_APPROVAL_MODE")]), "Codex")
}

pub fn muse_approval_mode() -> Option<String> {
    approval(env("MUSE_APPROVAL_MODE"), "Muse")
}

pub fn claude_code_enabled(s: &Settings) -> bool {
    s.claude_code_enabled.unwrap_or_else(|| env("CLAUDE_CODE_ENABLED").as_deref() == Some("true"))
}

/// `resolveAgentRuntime`: `cli`, `jcode` or `topics`.
pub fn agent_runtime(s: &Settings) -> String {
    let written = s.agent_runtime.clone().or_else(|| env("TOPICS_AGENT_RUNTIME"));
    let Some(written) = written.filter(|w| !w.trim().is_empty()) else { return "topics".into() };
    let raw = written.trim().to_lowercase();
    if ["cli", "jcode", "topics"].contains(&raw.as_str()) { raw } else { "cli".into() }
}

#[cfg(test)]
mod column_tests {
    use super::*;

    #[test]
    fn the_muse_model_is_the_one_of_the_settings_column() {
        let path = std::env::temp_dir().join(format!("muse-settings-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let raw = topics_server_core::rusqlite::Connection::open(&path).unwrap();
        raw.execute_batch(
            "CREATE TABLE app_settings (id INTEGER PRIMARY KEY, ai_provider TEXT, agent_runtime TEXT, claude_model TEXT, openai_model TEXT, openai_max_tokens TEXT, codex_model TEXT, \
             codex_reasoning_effort TEXT, muse_model TEXT, claude_code_permission_mode TEXT, codex_approval_mode TEXT, claude_code_enabled INTEGER, agent_bin_paths TEXT); \
             INSERT INTO app_settings (id, muse_model) VALUES (1, 'muse-named');",
        )
        .unwrap();
        let db = Db::new(Some(path.clone()), []);
        assert_eq!(muse_model(&settings(&db)).as_deref(), Some("muse-named"));
        let _ = std::fs::remove_file(path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `getOpenAIModel`: the setting, then the variable, then nothing.
    #[test]
    fn the_openai_model_is_the_setting_and_else_the_variable() {
        let chosen = |model: &str| Settings { openai_model: Some(model.into()), ..Settings::default() };
        std::env::remove_var("OPENAI_MODEL");
        assert_eq!(openai_model(&Settings::default()), None);
        std::env::set_var("OPENAI_MODEL", "gpt-env");
        assert_eq!(openai_model(&Settings::default()).as_deref(), Some("gpt-env"));
        assert_eq!(openai_model(&chosen("")).as_deref(), Some("gpt-env"), "an empty setting is none");
        assert_eq!(openai_model(&chosen("gpt-set")).as_deref(), Some("gpt-set"));
        std::env::remove_var("OPENAI_MODEL");
    }
}
