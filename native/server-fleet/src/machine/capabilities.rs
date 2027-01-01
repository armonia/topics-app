//! MACHINE-20: what a machine can do and what a piece of work needs
//! (`services/machine-capabilities.ts`).

use std::collections::{BTreeSet, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use topics_server_core::js;
use topics_server_core::playwright::{has_playwright_browsers, PLAYWRIGHT_BROWSERS_TOOL};

use super::{host, js_trim, re};
use crate::ports::machine::{BoundedRunner, SecretNames};

const REFRESH_MS: i64 = 10 * 60_000;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct MachineCapabilities {
    /// `macos`, `linux`, `windows`.
    pub os: Option<String>,
    pub tools: Vec<String>,
    pub secrets: Vec<String>,
}

pub fn is_capability_token(token: &str) -> bool {
    re!(r"^(os:(macos|linux|windows)|tool:[a-z0-9][a-z0-9._+-]{0,63}|secret:[A-Za-z0-9][A-Za-z0-9._/-]{0,127})$").is_match(token)
}

/// `None` stays undeclared; an array of valid tokens is deduplicated and sorted.
pub fn parse_requires(raw: &Value) -> Result<Option<Vec<String>>, String> {
    if raw.is_null() {
        return Ok(None);
    }
    let Some(items) = raw.as_array() else { return Err("requires must be an array of tokens like os:macos, tool:git, secret:NAME".into()) };
    let mut out = BTreeSet::new();
    for item in items {
        match item.as_str().map(js_trim).filter(|t| is_capability_token(t)) {
            Some(token) => out.insert(token.to_string()),
            None => return Err(format!("invalid requirement {}: use os:macos|os:linux|os:windows, tool:<name> or secret:<name>", js::stringify(item))),
        };
    }
    Ok(Some(out.into_iter().collect()))
}

pub fn requires_from_wire(raw: &Value) -> Option<Vec<String>> {
    parse_requires(raw).ok().flatten()
}

pub fn requires_from_column(raw: Option<&str>) -> Option<Vec<String>> {
    requires_from_wire(&serde_json::from_str(raw.filter(|r| !r.is_empty())?).ok()?)
}

/// From `process.platform` or the `platform` column of `machines`.
pub fn os_of_platform(platform: Option<&str>) -> Option<&'static str> {
    match platform? {
        "darwin" | "macos" => Some("macos"),
        "linux" => Some("linux"),
        "win32" | "windows" => Some("windows"),
        _ => None,
    }
}

/// The tokens a machine lacks: a tool or a secret nobody reported is missing.
pub fn missing_capabilities(caps: Option<&MachineCapabilities>, requires: &[String]) -> Vec<String> {
    let mut have = HashSet::new();
    if let Some(caps) = caps {
        have.extend(caps.os.iter().map(|os| format!("os:{os}")));
        have.extend(caps.tools.iter().map(|t| format!("tool:{t}")));
        have.extend(caps.secrets.iter().map(|s| format!("secret:{s}")));
    }
    requires.iter().filter(|r| !have.contains(*r)).cloned().collect()
}

/// The same, asked about the machine this server runs on. A report carries a closed list of tools, so a card that names any
/// other (`jc`, `swift`) was missing it everywhere and waited for good, on a machine that has it. Here the name can be looked
/// for. `ssh` stays out: the command says nothing about the keys, it counts only when declared.
pub fn missing_here(caps: Option<&MachineCapabilities>, requires: &[String], which: &dyn Fn(&str) -> bool) -> Vec<String> {
    let found = |token: &str| token.strip_prefix("tool:").is_some_and(|name| name != "ssh" && !KNOWN_TOOLS.contains(&name) && which(name));
    missing_capabilities(caps, requires).into_iter().filter(|token| !found(token)).collect()
}

/// `String.prototype.slice(n)` of a token prefix.
fn after(text: &str, n: usize) -> &str {
    text.get(n..).unwrap_or("")
}

pub fn describe_missing(missing: &[String]) -> String {
    missing
        .iter()
        .map(|m| match m.as_str() {
            "os:macos" => "macOS".into(),
            "os:linux" => "Linux".into(),
            "os:windows" => "Windows".into(),
            tool if tool.starts_with("tool:") => format!("lo strumento {}", after(tool, 5)), // allow-italian: text a person reads
            secret => format!("il segreto {}", after(secret, 7)), // allow-italian: text a person reads
        })
        .collect::<Vec<String>>()
        .join(", ")
}

pub fn capability_wait_reason(missing: &[String], holder: Option<&str>) -> String {
    let only_mac = missing.len() == 1 && missing[0] == "os:macos";
    let who = if only_mac { "il Mac" } else { holder.unwrap_or("una macchina che lo abbia") }; // allow-italian: text a person reads
    format!("serve {}: aspetta {who}", describe_missing(missing)) // allow-italian: text a person reads
}

/// A closed list, so a report never carries the whole PATH.
pub const KNOWN_TOOLS: [&str; 20] = [
    "git", "gh", "bun", "node", "npm", "cargo", "rustc", "python3", "docker", "chromium", "google-chrome", "playwright", "launchctl", "security", "osascript", "xcodebuild", "systemctl", "age", "litestream", "ffmpeg",
];

fn tool_name(t: &str) -> bool {
    re!(r"^[a-z0-9][a-z0-9._+-]{0,63}$").is_match(t)
}

/// `TOPICS_DECLARED_TOOLS`; `implicit` names count only when found on the PATH.
pub fn declared_tools(raw: Option<&str>, which: &dyn Fn(&str) -> bool, implicit: &[&str]) -> Vec<String> {
    let mut out: BTreeSet<String> = raw.unwrap_or("").split(',').map(js_trim).filter(|t| tool_name(t)).map(str::to_string).collect();
    out.extend(implicit.iter().filter(|t| tool_name(t) && which(t)).map(|t| t.to_string()));
    out.into_iter().collect()
}

#[cfg(unix)]
fn runnable(path: &std::path::Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

#[cfg(not(unix))]
fn runnable(path: &std::path::Path) -> bool {
    path.is_file()
}

/// `Bun.which`: is there a command of this name on the PATH?
pub fn on_path(name: &str, path: Option<&std::ffi::OsStr>) -> bool {
    let Some(path) = path else { return false };
    let extensions: &[&str] = if cfg!(windows) { &["", ".exe", ".cmd", ".bat", ".com"] } else { &[""] };
    std::env::split_paths(path).filter(|d| !d.as_os_str().is_empty()).any(|dir| extensions.iter().any(|ext| runnable(&dir.join(format!("{name}{ext}")))))
}

/// Is there a command of this name for an agent started here? Its login shell adds the owner's own folders, which the PATH of
/// a service does not have.
pub fn command_here(name: &str, home: &std::path::Path) -> bool {
    let own = std::env::join_paths([home.join("bin"), home.join(".local/bin")]).ok();
    on_path(name, std::env::var_os("PATH").as_deref()) || on_path(name, own.as_deref())
}

/// `browsers`: Playwright's own are downloaded here (`topics_server_core::playwright`).
pub fn local_capabilities(platform: &str, which: &dyn Fn(&str) -> bool, secret_names: &[String], declared: Option<&str>, browsers: bool) -> MachineCapabilities {
    let mut tools: Vec<String> = KNOWN_TOOLS.iter().filter(|t| which(t)).map(|t| t.to_string()).collect();
    let implicit: &[&str] = if platform == "darwin" { &["ssh"] } else { &[] };
    for tool in declared_tools(declared, which, implicit) {
        if !tools.contains(&tool) {
            tools.push(tool);
        }
    }
    if browsers {
        tools.push(PLAYWRIGHT_BROWSERS_TOOL.to_string());
    }
    let mut secrets = secret_names.to_vec();
    secrets.sort();
    MachineCapabilities { os: os_of_platform(Some(platform)).map(str::to_string), tools, secrets }
}

/// The names of the secrets this machine's store holds, never a value.
pub async fn present_secret_names(state_dir: &str, platform: &str, store: &dyn SecretNames, runner: &dyn BoundedRunner) -> Vec<String> {
    let Ok(allowed) = store.allowlist(state_dir) else { return Vec::new() };
    if platform == "darwin" {
        let mut present = Vec::new();
        for name in allowed {
            let argv = ["security", "find-generic-password", "-s", "topics-secrets", "-a", &name].iter().map(|s| s.to_string()).collect();
            if runner.run(argv, Duration::from_secs(5)).await.code == Some(0) {
                present.push(name);
            }
        }
        return present;
    }
    let Ok(names) = store.unpacked().await else { return Vec::new() };
    let names: HashSet<String> = names.into_iter().collect();
    allowed.into_iter().filter(|n| names.contains(n)).collect()
}

/// The capability report read from the wire: what is malformed is dropped.
pub fn capabilities_from_wire(raw: &Value) -> Option<MachineCapabilities> {
    if !(raw.is_object() || raw.is_array()) {
        return None;
    }
    let list = |key: &str, prefix: &str| -> Vec<String> {
        raw.get(key).and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).filter(|x| is_capability_token(&format!("{prefix}:{x}"))).map(str::to_string).collect()
    };
    Some(MachineCapabilities { os: os_of_platform(raw.get("os").and_then(Value::as_str)).map(str::to_string), tools: list("tools", "tool"), secrets: list("secrets", "secret") })
}

struct Cache {
    caps: MachineCapabilities,
    last_read: i64,
    reading: bool,
}

/// This machine's capabilities: the tools probed once, the secret names read in
/// the background every ten minutes. Never blocks a caller.
#[derive(Clone)]
pub struct LocalCapabilities {
    state_dir: PathBuf,
    store: Arc<dyn SecretNames>,
    runner: Arc<dyn BoundedRunner>,
    cache: Arc<Mutex<Cache>>,
}

fn probe(secret_names: &[String]) -> MachineCapabilities {
    let path = std::env::var_os("PATH");
    let declared = std::env::var("TOPICS_DECLARED_TOOLS").ok();
    local_capabilities(host::platform(), &|name| on_path(name, path.as_deref()), secret_names, declared.as_deref(), has_playwright_browsers())
}

impl LocalCapabilities {
    pub fn new(state_dir: PathBuf, store: Arc<dyn SecretNames>, runner: Arc<dyn BoundedRunner>) -> Self {
        Self { state_dir, store, runner, cache: Arc::new(Mutex::new(Cache { caps: probe(&[]), last_read: 0, reading: false })) }
    }

    /// The last answer; starts a refresh when it is due (needs a tokio runtime).
    pub fn get(&self) -> MachineCapabilities {
        let mut cache = self.cache.lock().unwrap_or_else(|p| p.into_inner());
        if !cache.reading && js::now_ms() - cache.last_read >= REFRESH_MS {
            cache.reading = true;
            cache.last_read = js::now_ms();
            let this = self.clone();
            tokio::spawn(async move {
                let names = present_secret_names(&this.state_dir.to_string_lossy(), host::platform(), this.store.as_ref(), this.runner.as_ref()).await;
                let mut cache = this.cache.lock().unwrap_or_else(|p| p.into_inner());
                cache.caps = probe(&names);
                cache.reading = false;
            });
        }
        cache.caps.clone()
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn tokens(of: &[&str]) -> Vec<String> {
        of.iter().map(|t| t.to_string()).collect()
    }

    #[test]
    fn a_tool_outside_the_closed_list_is_looked_for_on_this_machine() {
        let caps = local_capabilities("linux", &|name| name == "git", &[], None, false);
        let installed = |name: &str| ["jc", "ssh", "cargo"].contains(&name);
        let missing = |asked: &[&str]| missing_here(Some(&caps), &tokens(asked), &installed);

        assert_eq!(missing(&["os:linux", "tool:git", "tool:jc"]), tokens(&[]));
        assert_eq!(missing(&["tool:nobody-has-it", "os:macos", "secret:KEY"]), tokens(&["tool:nobody-has-it", "os:macos", "secret:KEY"]));
        // Judged by the report alone: the command on the PATH is not what a card needs.
        assert_eq!(missing(&["tool:ssh", "tool:cargo"]), tokens(&["tool:ssh", "tool:cargo"]));
    }

    #[test]
    fn the_owner_s_own_commands_count_too() {
        use std::os::unix::fs::PermissionsExt;
        let home = std::env::temp_dir().join(format!("commands-here-{}", std::process::id()));
        std::fs::create_dir_all(home.join("bin")).unwrap();
        for (name, mode) in [("a-house-tool", 0o755), ("a-note", 0o644)] {
            std::fs::write(home.join("bin").join(name), "").unwrap();
            std::fs::set_permissions(home.join("bin").join(name), std::fs::Permissions::from_mode(mode)).unwrap();
        }

        let found = ["sh", "a-house-tool", "a-note", "nobody-has-it"].map(|name| command_here(name, &home));
        std::fs::remove_dir_all(&home).unwrap();
        assert_eq!(found, [true, true, false, false]);
    }
}
