//! The few edits `POST /api/agent-config/{chat,job,persona,route}` makes to the
//! channel engine's files (`applyEdit` and `reload` of `routes/agent-config.ts`):
//! validate, back up, write atomically.

use std::path::{Path, PathBuf};
use std::time::Duration;

use regex::Regex;
use serde_json::{json, Map, Value};

use crate::env::Env;
use crate::{fsx, js};

const PERSONA_FILES: [&str; 2] = ["IDENTITY.md", "SOUL.md"];

pub struct Applied {
    pub file: PathBuf,
    pub backup: Option<PathBuf>,
    pub restart: bool,
}

fn read_json(path: &Path) -> Result<Value, String> {
    let text = fsx::text(path).map_err(|e| e.to_string())?;
    serde_json::from_str(&text).map_err(|e| format!("JSON Parse error: {e}"))
}

/// Backup then atomic write; the backup path when there was a file.
fn write(file: &Path, data: &str, home: &Path) -> Result<Option<PathBuf>, String> {
    let existed = file.exists();
    let name = file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let stamp = js::iso_time(js::now_ms()).replace([':', '.'], "-");
    let backups = home.join("backups");
    std::fs::create_dir_all(&backups).map_err(|e| e.to_string())?;
    let backup = existed.then(|| backups.join(format!("{name}.{stamp}")));
    if let Some(backup) = &backup {
        std::fs::copy(file, backup).map_err(|e| e.to_string())?;
    }
    let tmp = file.with_file_name(format!("{name}.tmp-{}", std::process::id()));
    std::fs::write(&tmp, data).and_then(|()| std::fs::rename(&tmp, file)).map_err(|e| e.to_string())?;
    Ok(backup)
}

fn pretty(value: &Value) -> String {
    format!("{}\n", js::stringify_pretty(value))
}

fn engine(home: &Path) -> Result<Value, String> {
    let path = home.join("engine.json");
    if path.exists() {
        read_json(&path)
    } else {
        Ok(json!({}))
    }
}

fn workspace(env: &Env, agent: Option<&Value>) -> Result<Option<String>, String> {
    let engine = engine(&env.channels_home)?;
    let id = agent.map(|a| js::string(Some(a))).unwrap_or_else(|| "undefined".into());
    Ok(engine.get("agents").and_then(|a| a.get(&id)).and_then(|a| a.get("workspace")).filter(|w| js::truthy(Some(w))).map(|w| env.expand(&js::string(Some(w)))))
}

/// `validateSchedule`: a 5-field cron, every N minutes, or one ISO time.
fn validate_schedule(s: &Value) -> Result<(), String> {
    if !s.is_object() && !s.is_array() {
        return Err("schedule missing".into());
    }
    match s.get("kind").and_then(Value::as_str) {
        Some("cron") => {
            let expr = s.get("expr").filter(|v| !v.is_null()).map(|v| js::string(Some(v))).unwrap_or_default();
            let fields: Vec<&str> = js::trim(&expr).split_whitespace().collect();
            let field = |f: &&str| f.chars().all(|c| c.is_ascii_digit() || "*,/-".contains(c));
            if fields.len() != 5 || !fields.iter().all(field) {
                return Err("cron must have 5 fields".into());
            }
            Ok(())
        }
        Some("every") => {
            let minutes = s.get("minutes").and_then(Value::as_f64).filter(|m| m.fract() == 0.0 && *m >= 1.0);
            minutes.map(|_| ()).ok_or_else(|| "minutes must be a whole number above 0".into())
        }
        Some("at") => {
            // `Date.parse`, for the ISO forms the panel sends.
            let at = s.get("at").map(|v| js::string(Some(v))).unwrap_or_else(|| "undefined".into());
            let iso = Regex::new(r"^\d{4}(-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?)?([T ]([01]\d|2[0-4]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$").map_err(|e| e.to_string())?;
            if iso.is_match(&at) {
                Ok(())
            } else {
                Err("at must be a date and time".into())
            }
        }
        _ => Err("unknown schedule kind".into()),
    }
}

fn flag(map: &mut Map<String, Value>, edit: &Value, key: &str) -> Result<(), String> {
    if let Some(value) = edit.get(key) {
        if !value.is_boolean() {
            return Err(format!("{key} must be true or false"));
        }
        map.insert(key.into(), value.clone());
    }
    Ok(())
}

/// Applies one edit of `kind`; `Err` is the message of the 400.
pub fn apply(env: &Env, kind: &str, edit: &Value) -> Result<Applied, String> {
    let home = &env.channels_home;
    let done = |file: PathBuf, text: String, restart: bool| -> Result<Applied, String> {
        let backup = write(&file, &text, home)?;
        Ok(Applied { file, backup, restart })
    };
    match kind {
        "job" => {
            let (paused, schedule) = (edit.get("paused"), edit.get("schedule"));
            if paused.is_none() && schedule.is_none() {
                return Err("nothing to change".into());
            }
            if paused.is_some_and(|p| !p.is_boolean()) {
                return Err("paused must be true or false".into());
            }
            if let Some(schedule) = schedule {
                validate_schedule(schedule)?;
            }
            let file = home.join("jobs.json");
            let mut jobs = read_json(&file)?;
            let id = edit.get("id");
            let job = jobs
                .as_array_mut()
                .and_then(|all| all.iter_mut().find(|j| j.get("id") == id))
                .and_then(Value::as_object_mut)
                .ok_or_else(|| format!("job {} not found", js::string(id)))?;
            if let Some(paused) = paused {
                job.insert("paused".into(), paused.clone());
            }
            if let Some(schedule) = schedule {
                job.insert("schedule".into(), schedule.clone());
            }
            done(file, pretty(&jobs), false)
        }
        "persona" => {
            let ws = workspace(env, edit.get("agent"))?.ok_or("unknown agent")?;
            let name = edit.get("file").and_then(Value::as_str).filter(|f| PERSONA_FILES.contains(f)).ok_or("file not editable from here")?;
            let text = edit.get("text").and_then(Value::as_str).filter(|t| js::length(js::trim(t)) >= 20).ok_or("text empty or too short")?;
            let file = fsx::join(Path::new(&ws), name);
            let text = if text.ends_with('\n') { text.to_string() } else { format!("{text}\n") };
            done(file, text, false)
        }
        "chat" => {
            let file = home.join("config.json");
            let mut cfg = read_json(&file)?;
            let account = edit.get("account").filter(|a| !a.is_null()).cloned().unwrap_or_else(|| "default".into());
            let found = cfg
                .get_mut("rules")
                .and_then(|r| r.get_mut("groups"))
                .and_then(Value::as_array_mut)
                .and_then(|groups| {
                    groups.iter_mut().find(|g| {
                        g.get("channel") == edit.get("channel")
                            && g.get("chat") == edit.get("chat")
                            && g.get("account").filter(|a| !a.is_null()).cloned().unwrap_or_else(|| "default".into()) == account
                    })
                })
                .and_then(Value::as_object_mut);
            let Some(group) = found else {
                return Err(format!("chat {}:{} not found for {}", js::string(edit.get("channel")), js::string(edit.get("chat")), js::string(Some(&account))));
            };
            flag(group, edit, "active")?;
            flag(group, edit, "mention")?;
            if let Some(system) = edit.get("system") {
                let system = system.as_str().ok_or("system must be text")?;
                if js::trim(system).is_empty() {
                    group.shift_remove("system");
                } else {
                    group.insert("system".into(), system.into());
                }
            }
            if let Some(senders) = edit.get("senders") {
                let bad = || "senders must be a list of ids".to_string();
                let valid = Regex::new(r"^[+A-Za-z0-9_@.:-]+$").map_err(|e| e.to_string())?;
                let mut list: Vec<String> = Vec::new();
                for sender in senders.as_array().ok_or_else(bad)? {
                    let sender = sender.as_str().map(js::trim).filter(|s| valid.is_match(s)).ok_or_else(bad)?;
                    if !list.iter().any(|s| s == sender) {
                        list.push(sender.to_string());
                    }
                }
                if list.is_empty() {
                    group.shift_remove("senders");
                } else {
                    group.insert("senders".into(), json!(list));
                }
            }
            done(file, pretty(&cfg), true)
        }
        "route" => {
            let agent = edit.get("agent");
            if !matches!(agent, Some(Value::Null | Value::String(_))) {
                return Err("agent must be an id or null".into());
            }
            for key in ["channel", "chat"] {
                if edit.get(key).and_then(Value::as_str).is_none_or(|v| js::trim(v).is_empty()) {
                    return Err(format!("{key} must be a non-empty string"));
                }
            }
            if let Some(id) = agent.and_then(Value::as_str) {
                if !engine(home)?.get("agents").and_then(|a| a.get(id)).is_some_and(|a| js::truthy(Some(a))) {
                    return Err("unknown agent".into());
                }
            }
            let file = home.join("config.json");
            let mut cfg = read_json(&file)?;
            let rules = cfg.as_object_mut().ok_or("config.json is not an object")?.entry("rules").or_insert(Value::Null);
            if rules.is_null() {
                *rules = json!({});
            }
            let list = rules.as_object_mut().ok_or("rules is not an object")?.entry("agents").or_insert(Value::Null);
            if list.is_null() {
                *list = json!([]);
            }
            let list = list.as_array_mut().ok_or("rules.agents is not a list")?;
            let at = list.iter().position(|r| r.get("channel") == edit.get("channel") && r.get("chat") == edit.get("chat"));
            match (agent.and_then(Value::as_str), at) {
                (None, Some(at)) => {
                    list.remove(at);
                }
                (None, None) => {}
                (Some(id), Some(at)) => {
                    list[at].as_object_mut().ok_or("rule is not an object")?.insert("agent".into(), id.into());
                }
                (Some(id), None) => list.push(json!({ "channel": edit.get("channel"), "chat": edit.get("chat"), "agent": id })),
            }
            done(file, pretty(&cfg), true)
        }
        _ => Err("unknown edit".into()),
    }
}

/// Restarts the channel service only when no turn is in flight.
pub fn reload(env: &Env) -> &'static str {
    let inflight = env.channels_home.join("inflight.json");
    if inflight.exists() {
        match read_json(&inflight) {
            Ok(value) => {
                let busy = value.as_object().is_some_and(|o| !o.is_empty()) || value.as_array().is_some_and(|a| !a.is_empty());
                if busy {
                    return "pending";
                }
            }
            Err(e) => {
                eprintln!("[agent-config] could not read inflight.json, deferring restart: {e}");
                return "pending";
            }
        }
    }
    if std::env::var_os("AGENT_CONFIG_NO_RESTART").is_some_and(|v| !v.is_empty()) {
        return "skipped";
    }
    #[cfg(unix)]
    // SAFETY: `getuid` reads one integer and cannot fail.
    let user = unsafe { libc::getuid() };
    #[cfg(not(unix))]
    let user = 501;
    let target = format!("gui/{user}/com.jarvis.channels");
    let (code, _) = crate::health::run("launchctl", &["kickstart", "-k", &target], Duration::from_secs(10));
    if code == 0 {
        "restarted"
    } else {
        "pending"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(name: &str) -> Env {
        let home = std::env::temp_dir().join(format!("agents-edit-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&home).unwrap();
        let mut env = Env::from_process(home.clone());
        env.channels_home = home;
        env
    }

    #[test]
    fn the_restart_is_skipped_when_the_variable_asks() {
        let env = env("no-restart");
        std::env::set_var("AGENT_CONFIG_NO_RESTART", "1");
        assert_eq!(reload(&env), "skipped");
        // A turn in flight still comes first.
        std::fs::write(env.channels_home.join("inflight.json"), "[1]").unwrap();
        assert_eq!(reload(&env), "pending");
        std::env::remove_var("AGENT_CONFIG_NO_RESTART");
    }

    #[test]
    fn a_job_is_paused_with_a_backup_and_a_bad_edit_writes_nothing() {
        let env = env("job");
        let file = env.channels_home.join("jobs.json");
        std::fs::write(&file, r#"[{"id":"a","paused":false}]"#).unwrap();
        assert_eq!(apply(&env, "job", &json!({ "id": "a" })).err().as_deref(), Some("nothing to change"));
        assert_eq!(apply(&env, "job", &json!({ "id": "a", "schedule": { "kind": "cron", "expr": "1 2" } })).err().as_deref(), Some("cron must have 5 fields"));
        let done = apply(&env, "job", &json!({ "id": "a", "paused": true })).unwrap();
        assert!(done.backup.is_some_and(|b| b.exists()) && !done.restart);
        assert!(std::fs::read_to_string(&file).unwrap().contains("\"paused\": true"));
        std::fs::remove_dir_all(&env.channels_home).unwrap();
    }

    #[test]
    fn a_persona_file_is_one_of_two_names_of_a_known_agent() {
        let env = env("persona");
        std::fs::write(env.channels_home.join("engine.json"), json!({ "agents": { "a": { "workspace": env.channels_home } } }).to_string()).unwrap();
        let text = "long enough text for the sheet";
        assert_eq!(apply(&env, "persona", &json!({ "agent": "a", "file": "../x", "text": text })).err().as_deref(), Some("file not editable from here"));
        assert_eq!(apply(&env, "persona", &json!({ "agent": "b", "file": "SOUL.md", "text": text })).err().as_deref(), Some("unknown agent"));
        assert!(apply(&env, "persona", &json!({ "agent": "a", "file": "SOUL.md", "text": text })).is_ok());
        std::fs::remove_dir_all(&env.channels_home).unwrap();
    }
}
