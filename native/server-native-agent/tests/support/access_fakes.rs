//! Fake host ports for the access and MCP group, shared by its driver and tests.
#![allow(dead_code)]

use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use serde_json::{json, Value};
use topics_server_native_agent::ports::*;

/// As `writeFileAtomic` does it.
pub struct Files;

impl AtomicFiles for Files {
    fn write(&self, path: &Path, data: &[u8], mode: u32) -> std::io::Result<()> {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let tmp = std::path::PathBuf::from(format!(
            "{}.tmp.{}.{}",
            path.display(),
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let result = (|| {
            std::fs::OpenOptions::new().write(true).create_new(true).open(&tmp)?.write_all(data)?;
            #[cfg(unix)]
            std::fs::set_permissions(&tmp, std::os::unix::fs::PermissionsExt::from_mode(mode))?;
            std::fs::rename(&tmp, path)
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        result
    }
}

/// Runs a fake `security` script; never the real Keychain.
pub struct Security(pub Option<std::path::PathBuf>);

impl Security {
    fn call(&self, args: &[String], input: Option<&str>) -> SecurityOutput {
        let Some(bin) = &self.0 else {
            return SecurityOutput { status: Some(44), ..SecurityOutput::default() };
        };
        let mut command = std::process::Command::new(bin);
        command.args(args).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
        command.stdin(if input.is_some() { std::process::Stdio::piped() } else { std::process::Stdio::null() });
        let ran = command.spawn().and_then(|mut child| {
            if let (Some(input), Some(mut pipe)) = (input, child.stdin.take()) {
                pipe.write_all(input.as_bytes())?;
            }
            child.wait_with_output()
        });
        match ran {
            Ok(out) => SecurityOutput {
                status: out.status.code(),
                stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
                stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
            },
            Err(_) => SecurityOutput::default(),
        }
    }
}

#[async_trait::async_trait]
impl SecurityCli for Security {
    fn run_sync(&self, args: &[String]) -> SecurityOutput {
        self.call(args, None)
    }

    fn run_sync_with_input(&self, args: &[String], input: &str) -> SecurityOutput {
        self.call(args, Some(input))
    }

    async fn run(&self, args: &[String]) -> SecurityOutput {
        self.call(args, None)
    }
}

#[derive(Default)]
pub struct Holds {
    pub hold: Mutex<Option<(HoldView, String)>>,
    pub usage: Mutex<Option<Value>>,
}

impl Holds {
    pub fn view(&self) -> Value {
        match self.hold.lock().unwrap().as_ref() {
            Some((h, reason)) => json!({ "window": h.window, "untilMs": h.until_ms, "reason": reason }),
            None => Value::Null,
        }
    }
}

impl ProviderHolds for Holds {
    fn provider_hold(&self, now_ms: i64) -> Option<HoldView> {
        self.hold.lock().unwrap().as_ref().map(|h| h.0.clone()).filter(|h| h.until_ms > now_ms as f64)
    }

    fn set_provider_hold(&self, until_ms: f64, window: &str, reason: &str, now_ms: i64) {
        // A shorter hold does not shorten one in force, as `setProviderHold`.
        if self.provider_hold(now_ms).is_some_and(|h| h.until_ms >= until_ms) {
            return;
        }
        let view = HoldView { window: window.into(), until_ms, since_ms: now_ms as f64 };
        *self.hold.lock().unwrap() = Some((view, reason.into()));
    }

    fn clear_provider_hold(&self) {
        *self.hold.lock().unwrap() = None;
    }

    fn record_plan_usage(&self, usage: &Value, _now_ms: i64) {
        *self.usage.lock().unwrap() = Some(usage.clone());
    }
}

/// `parseClaudeModelId` and `CLAUDE_NEWEST`, enough of them for the catalog.
pub struct Models;

impl ClaudeModels for Models {
    fn parse(&self, id: &str) -> Option<(String, u32)> {
        let pattern = regex::Regex::new(r"^claude-(opus|sonnet|haiku|fable|mythos)-([0-9]{1,2})(?:-([0-9]{1,2}))?(?:-[0-9]{8})?$").unwrap();
        let suffix = regex::Regex::new(r"\[[^\]]*\]\s*$").unwrap();
        let lower = id.trim().to_lowercase();
        let bare = suffix.replace(&lower, "");
        let m = pattern.captures(&bare)?;
        let minor: u32 = m.get(3).map_or(Some(0), |x| x.as_str().parse().ok())?;
        Some((m[1].to_string(), m[2].parse::<u32>().ok()? * 100 + minor))
    }

    fn newest_tested(&self, family: &str) -> Option<String> {
        let id = match family {
            "opus" => "claude-opus-5-6",
            "sonnet" => "claude-sonnet-5-6",
            "haiku" => "claude-haiku-5-5",
            "fable" => "claude-fable-5-2",
            _ => return None,
        };
        Some(id.into())
    }
}

pub struct ChildEnv;

impl McpChildEnv for ChildEnv {
    fn vars(&self) -> Vec<(std::ffi::OsString, std::ffi::OsString)> {
        std::env::vars_os()
            .filter(|(k, _)| k != "GATEWAY_TOKEN" && k != "TOPICS_SECRET_AGE_IDENTITY")
            .collect()
    }
}

#[derive(Default)]
pub struct Inheritance(pub Mutex<ResolvedMcpFleet>);

impl Inheritance {
    pub fn set(&self, resolved: &Value) {
        let excluded = resolved["excluded"].as_array().cloned().unwrap_or_default();
        let text = |v: &Value| v.as_str().unwrap_or_default().to_string();
        *self.0.lock().unwrap() = ResolvedMcpFleet {
            servers: resolved["servers"].as_object().cloned(),
            excluded: excluded.iter().map(|e| (text(&e["name"]), text(&e["detail"]))).collect(),
            source: resolved["source"].as_str().map(str::to_string),
        };
    }
}

impl McpInheritance for Inheritance {
    fn resolve(&self) -> ResolvedMcpFleet {
        self.0.lock().unwrap().clone()
    }
}
