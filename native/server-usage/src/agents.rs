//! `GET /api/system/agents`: `server/lib/detect-agents.ts`, the resolvers of
//! `cli-bin.ts` and the hand-typed paths of `agent-bin-paths.ts`. Bun remembers
//! a found path until the settings change; here every request looks again.

use std::path::{Path, PathBuf};

use rusqlite::Connection;
use serde_json::{json, Value};

use crate::js;

/// What the machine says: the environment and the home of `homedir()`.
pub struct Machine<'a> {
    pub home: &'a Path,
    pub windows: bool,
    pub var: &'a dyn Fn(&str) -> Option<String>,
}

/// `expandHome` of `server/lib/expand-home.ts`.
pub fn expand_home(input: &str, home: &Path) -> String {
    let trimmed = js::trim(input);
    let home = home.to_string_lossy();
    if trimmed == "~" {
        return home.into_owned();
    }
    match trimmed.strip_prefix('~').filter(|rest| rest.starts_with(['/', '\\'])) {
        Some(rest) => format!("{home}{rest}"),
        None => trimmed.to_string(),
    }
}

/// The `agentBinPaths` setting: only the text values of known agents.
fn manual_paths(db: &Connection) -> Value {
    let raw: Option<String> = db.query_row("SELECT agent_bin_paths FROM app_settings WHERE id = 1", [], |r| r.get(0)).unwrap_or(None);
    raw.and_then(|raw| serde_json::from_str(&raw).ok()).unwrap_or(Value::Null)
}

fn manual<'a>(stored: &'a Value, id: &str) -> Option<&'a str> {
    stored.get(id)?.as_str().map(js::trim).filter(|v| !v.is_empty())
}

fn executable(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else { return false };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.is_file() && meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        meta.is_file()
    }
}

/// `Bun.which` of a bare name.
fn which(machine: &Machine<'_>, name: &str) -> Option<String> {
    let path = (machine.var)("PATH")?;
    std::env::split_paths(&path)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(name))
        .find(|p| executable(p))
        .map(|p| p.to_string_lossy().into_owned())
}

struct Agent {
    id: &'static str,
    name: &'static str,
    bin: &'static str,
    install: &'static str,
    url: &'static str,
    /// The variable that names the binary; `None` has no resolver of its own, only PATH.
    env: Option<&'static str>,
    posix: &'static [&'static str],
    windows: &'static [&'static str],
}

/// In the order Bun presents them. Paths are under the home unless absolute; `%NPM%` is the npm global folder.
const AGENTS: [Agent; 6] = [
    Agent {
        id: "claude-code",
        name: "Claude Code",
        bin: "claude",
        install: "https://claude.com/product/claude-code",
        url: "https://claude.com/product/claude-code",
        env: Some("CLAUDE_BIN"),
        posix: &[".local/bin/claude", ".claude/local/claude", "/opt/homebrew/bin/claude", "/usr/local/bin/claude", ".bun/bin/claude", ".npm-global/bin/claude", ".local/share/claude/bin/claude"],
        windows: &[".local/bin", ".bun/bin", "%NPM%", "AppData/Local/Microsoft/WinGet/Links"],
    },
    Agent {
        id: "codex",
        name: "Codex",
        bin: "codex",
        install: "npm i -g @openai/codex",
        url: "https://developers.openai.com/codex/cli",
        env: Some("CODEX_BIN"),
        posix: &["/opt/homebrew/bin/codex", "/usr/local/bin/codex", "/Applications/Codex.app/Contents/Resources/codex", "Applications/Codex.app/Contents/Resources/codex", ".bun/bin/codex", ".local/bin/codex", ".npm-global/bin/codex"],
        windows: &[".local/bin", ".bun/bin", "%NPM%", "AppData/Local/Microsoft/WinGet/Links", "AppData/Local/Programs/codex"],
    },
    Agent { id: "opencode", name: "opencode", bin: "opencode", install: "npm i -g opencode-ai", url: "https://opencode.ai", env: None, posix: &[], windows: &[] },
    Agent {
        id: "kimi-code",
        name: "Kimi Code",
        bin: "kimi",
        install: "curl https://code.kimi.com/kimi-code/install.sh | bash",
        url: "https://code.kimi.com",
        env: Some("KIMI_BIN"),
        posix: &[".kimi-code/bin/kimi", "/opt/homebrew/bin/kimi", "/usr/local/bin/kimi", ".local/bin/kimi", ".bun/bin/kimi"],
        windows: &[".kimi-code/bin", ".local/bin", ".bun/bin", "%NPM%"],
    },
    Agent { id: "gemini", name: "Gemini CLI", bin: "gemini", install: "npm i -g @google/gemini-cli", url: "https://github.com/google-gemini/gemini-cli", env: None, posix: &[], windows: &[] },
    Agent {
        id: "muse",
        name: "Muse",
        bin: "muse",
        install: "https://www.meta.ai/code",
        url: "https://www.meta.ai/code",
        env: Some("MUSE_BIN"),
        posix: &[".local/bin/muse", ".bun/bin/muse", "/opt/homebrew/bin/muse", "/usr/local/bin/muse", ".npm-global/bin/muse"],
        windows: &[".local/bin", ".bun/bin", "%NPM%", "AppData/Local/Microsoft/WinGet/Links", "AppData/Local/Programs/muse"],
    },
];

fn resolve(machine: &Machine<'_>, agent: &Agent, stored: &Value) -> Option<String> {
    if let Some(chosen) = manual(stored, agent.id).map(|p| expand_home(p, machine.home)).filter(|p| Path::new(p).exists()) {
        return Some(chosen);
    }
    let names: Vec<String> = if machine.windows {
        ["exe", "cmd", "bat"].iter().map(|ext| format!("{}.{ext}", agent.bin)).chain([agent.bin.to_string()]).collect()
    } else {
        vec![agent.bin.to_string()]
    };
    let Some(variable) = agent.env else { return names.iter().find_map(|n| which(machine, n)) };
    if let Some(path) = (machine.var)(variable).filter(|p| !p.is_empty() && Path::new(p).exists()) {
        return Some(path);
    }
    if let Some(found) = which(machine, agent.bin) {
        return Some(found);
    }
    let home = (machine.var)("HOME").or_else(|| (machine.var)("USERPROFILE")).map(PathBuf::from).unwrap_or_else(|| machine.home.to_path_buf());
    let under = |p: &str| {
        if p == "%NPM%" {
            (machine.var)("APPDATA").map(PathBuf::from).unwrap_or_else(|| home.join("AppData/Roaming")).join("npm")
        } else {
            home.join(p)
        }
    };
    let candidates: Vec<PathBuf> = if machine.windows {
        agent.windows.iter().flat_map(|dir| names.iter().map(move |n| under(dir).join(n))).collect()
    } else {
        agent.posix.iter().map(|p| under(p)).collect()
    };
    candidates.into_iter().find(|p| p.exists()).map(|p| p.to_string_lossy().into_owned())
}

pub fn detect(db: &Connection, machine: &Machine<'_>) -> Value {
    let stored = manual_paths(db);
    let agents: Vec<Value> = AGENTS
        .iter()
        .map(|agent| {
            let path = resolve(machine, agent, &stored);
            let typed = manual(&stored, agent.id);
            json!({
                "id": agent.id, "name": agent.name, "path": path, "install": agent.install, "url": agent.url,
                "installed": path.is_some(), "manualPath": typed,
                "manualPathBroken": typed.is_some_and(|p| !Path::new(&expand_home(p, machine.home)).exists()),
                "bin": agent.bin,
            })
        })
        .collect();
    json!({ "agents": agents })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_typed_path_wins_and_a_broken_one_is_said() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE app_settings (id INT, agent_bin_paths TEXT)").unwrap();
        let here = std::env::current_exe().unwrap();
        let stored = json!({ "codex": here.to_string_lossy(), "gemini": "~/nowhere-at-all" }).to_string();
        db.execute("INSERT INTO app_settings VALUES (1, ?)", [stored]).unwrap();
        let none = |_: &str| None;
        let out = detect(&db, &Machine { home: Path::new("/no-home"), windows: false, var: &none });
        assert_eq!(out["agents"][1]["path"], here.to_string_lossy().as_ref());
        assert_eq!(out["agents"][4]["installed"], false);
        assert_eq!(out["agents"][4]["manualPathBroken"], true);
        assert_eq!(out["agents"][4]["manualPath"], "~/nowhere-at-all");
    }
}
