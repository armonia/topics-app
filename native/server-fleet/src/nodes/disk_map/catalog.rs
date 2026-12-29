//! Where each use of a disk lives (`lib/disk-map-catalog.ts`). A person adds or
//! removes places in `disk-map.config.json`, in the data folder.

use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};

use serde_json::Value;

#[derive(Debug, Clone, PartialEq)]
pub struct CatalogRoot {
    pub usage: String,
    pub path: String,
}

impl CatalogRoot {
    pub fn new(usage: &str, path: impl Into<String>) -> Self {
        Self { usage: usage.into(), path: path.into() }
    }
}

/// `process.platform`.
pub fn platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

const UNIX_HOME: &[(&str, &str)] = &[
    ("agents", "~/.claude"), ("agents", "~/.codex"), ("agents", "~/.gemini"), ("agents", "~/.topics"),
    ("ai", "~/.ollama"), ("ai", "~/.lmstudio"), ("ai", "~/.cache/huggingface"),
    ("cache", "~/.cache"), ("cache", "~/.npm"), ("cache", "~/.bun/install/cache"), ("cache", "~/.cargo"), ("cache", "~/.rustup"),
    ("cache", "~/go/pkg"), ("cache", "~/.gradle"), ("cache", "~/.m2"),
    ("files", "~/Documents"), ("files", "~/Downloads"), ("files", "~/Desktop"), ("files", "~/Music"),
    ("cloud", "~/Pictures"), ("cloud", "~/Dropbox"),
];

const DARWIN: &[(&str, &str)] = &[
    ("files", "~/Movies"), ("files", "~/.Trash"),
    ("apps", "/Applications"), ("apps", "~/Applications"), ("apps", "~/Library"), ("apps", "/opt/homebrew"),
    ("games", "~/Library/Application Support/Steam"),
    ("ai", "~/Library/Application Support/LM Studio"),
    ("cache", "~/Library/Caches"), ("cache", "~/Library/Developer"), ("cache", "~/Library/pnpm"),
    ("cloud", "~/Library/Mobile Documents"), ("cloud", "~/Library/CloudStorage"),
    ("messages", "~/Library/Messages"), ("messages", "~/Library/Mail"), ("messages", "~/Library/Group Containers"),
    ("system", "/System"), ("system", "/Library"), ("system", "/private"), ("system", "/usr"),
];

const LINUX: &[(&str, &str)] = &[
    ("files", "~/Videos"), ("files", "~/.local/share/Trash"),
    ("apps", "~/.local/share"), ("apps", "~/.config"), ("apps", "/opt"), ("apps", "/var/lib/flatpak"), ("apps", "/snap"),
    ("games", "~/.steam"), ("games", "~/.local/share/Steam"),
    ("messages", "~/.thunderbird"),
    ("system", "/usr"), ("system", "/var"), ("system", "/boot"),
];

/// Windows shares nothing with the Unix home list: its own is whole.
const WIN32: &[(&str, &str)] = &[
    ("agents", "~/.claude"), ("agents", "~/.codex"), ("agents", "~/.gemini"), ("agents", "~/.topics"),
    ("ai", "~/.ollama"), ("ai", "~/.lmstudio"), ("ai", "~/.cache/huggingface"),
    ("cache", "%TEMP%"), ("cache", "~/.cache"), ("cache", "~/.cargo"), ("cache", "~/.rustup"), ("cache", "%LOCALAPPDATA%/npm-cache"),
    ("apps", "%ProgramFiles%"), ("apps", "%ProgramFiles(x86)%"), ("apps", "%ProgramData%"), ("apps", "%LOCALAPPDATA%"), ("apps", "%APPDATA%"),
    ("games", "%ProgramFiles(x86)%/Steam"), ("games", "%ProgramFiles%/Epic Games"), ("games", "%SystemDrive%/XboxGames"),
    ("files", "~/Documents"), ("files", "~/Downloads"), ("files", "~/Desktop"), ("files", "~/Music"), ("files", "~/Videos"),
    ("files", "%SystemDrive%/$Recycle.Bin"),
    ("cloud", "~/Pictures"), ("cloud", "~/OneDrive"), ("cloud", "~/Dropbox"),
    ("messages", "%APPDATA%/Telegram Desktop"), ("messages", "%LOCALAPPDATA%/Packages"),
    ("system", "%SystemRoot%"),
];

fn defaults(platform: &str) -> impl Iterator<Item = CatalogRoot> {
    let (home, own) = match platform {
        "darwin" => (UNIX_HOME, DARWIN),
        "win32" => (&[][..], WIN32),
        _ => (UNIX_HOME, LINUX),
    };
    home.iter().chain(own).map(|(usage, path)| CatalogRoot::new(usage, *path))
}

/// Never entered, and not said as unreadable either: on macOS `/System/Volumes`
/// is the whole disk seen a second time.
pub fn skipped(platform: &str) -> Vec<String> {
    if platform == "darwin" { vec!["/System/Volumes".into()] } else { Vec::new() }
}

pub struct CatalogEnv<'a> {
    pub platform: &'a str,
    pub home: String,
    pub env: &'a (dyn Fn(&str) -> Option<String> + Sync),
}

/// `resolve`: `.` and `..` taken away, no trailing separator.
fn normalized(path: &str) -> String {
    let mut out = PathBuf::new();
    for part in Path::new(path).components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out.to_string_lossy().into_owned()
}

/// `~` and `%NAME%` resolved; `None` when it names something this machine does not have.
fn expand(path: &str, at: &CatalogEnv) -> Option<String> {
    let mut named = String::new();
    let mut rest = path;
    while let Some(open) = rest.find('%') {
        let Some(length) = rest[open + 1..].find('%').filter(|n| *n > 0) else { break };
        let value = (at.env)(&rest[open + 1..open + 1 + length]).filter(|v| !v.is_empty())?;
        named.push_str(&rest[..open]);
        named.push_str(&value);
        rest = &rest[open + length + 2..];
    }
    named.push_str(rest);
    // A drive letter alone ("C:") means its current folder: it needs the separator.
    if named.len() == 2 && named.ends_with(':') && named.as_bytes()[0].is_ascii_alphabetic() {
        named.push('/');
    }
    let full = match named.strip_prefix('~') {
        Some("") => at.home.clone(),
        Some(under) if under.starts_with(['/', '\\']) => format!("{}{under}", at.home),
        _ => named,
    };
    Path::new(&full).is_absolute().then(|| normalized(&full))
}

fn read_config(data_dir: &Path) -> Value {
    match std::fs::read(data_dir.join("disk-map.config.json")) {
        Ok(text) => serde_json::from_slice(&text).unwrap_or_else(|error| {
            eprintln!("[disk-map] configuration not read: {error}");
            Value::Null
        }),
        Err(error) => {
            if error.kind() != std::io::ErrorKind::NotFound {
                eprintln!("[disk-map] configuration not read: {error}");
            }
            Value::Null
        }
    }
}

/// What no round enters (`protectedWalkClosures`). On macOS other apps' data and
/// the media libraries are closed until `"protected": true` in the configuration.
pub fn closed(data_dir: &Path, platform: &str, home: &str) -> Vec<String> {
    const SECRETS: &str = "*.topics-secrets";
    if platform != "darwin" || read_config(data_dir)["protected"] == true {
        return vec![SECRETS.into()];
    }
    let library = ["Containers", "Group Containers", "Mail", "Messages", "Safari", "Calendars"];
    let media = [".photoslibrary", ".photolibrary", ".migratedphotolibrary", ".aplibrary", ".musiclibrary", ".tvlibrary"];
    library
        .iter()
        .map(|d| Path::new(home).join("Library").join(d).to_string_lossy().into_owned())
        .chain(media.iter().map(|s| format!("*{s}")))
        .chain(["*photo booth library".into(), SECRETS.into()])
        .collect()
}

/// True when `inner` is `outer` or lives under it.
pub fn is_within(outer: &str, inner: &str) -> bool {
    if cfg!(windows) {
        return Path::new(&inner.to_lowercase()).starts_with(outer.to_lowercase());
    }
    Path::new(inner).starts_with(outer)
}

/// `realpathSync`: without the `\\?\` Windows puts in front.
fn real_path(path: &str) -> std::io::Result<String> {
    let real = std::fs::canonicalize(path)?.to_string_lossy().into_owned();
    Ok(match real.strip_prefix(r"\\?\") {
        Some(plain) if !plain.starts_with("UNC\\") => plain.to_string(),
        _ => real,
    })
}

/// The folders of this machine, resolved and each once. `known` are the ones only
/// the running app can name: they win over a catalog entry for the same folder. A
/// folder that does not exist is left out, and so is one that contains the home
/// folder, which would swallow every other use.
pub fn roots(data_dir: &Path, known: &[CatalogRoot], at: &CatalogEnv) -> Vec<CatalogRoot> {
    let config = read_config(data_dir);
    let list = |key: &str| config[key].as_array().cloned().unwrap_or_default();
    let added = list("add").into_iter().filter_map(|r| Some(CatalogRoot::new(r["use"].as_str()?, r["path"].as_str()?)));
    let removed: HashSet<String> = list("remove").iter().filter_map(|p| expand(p.as_str()?, at)).collect();
    let mut wanted: Vec<CatalogRoot> = added.collect();
    if config["defaults"] != false {
        wanted.extend(known.iter().cloned());
        wanted.extend(defaults(at.platform));
    }
    let home = real_path(&at.home).unwrap_or_else(|_| at.home.clone());
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for root in wanted {
        let Some(full) = expand(&root.path, at).filter(|f| !removed.contains(f)) else { continue };
        let real = match real_path(&full).and_then(|r| std::fs::metadata(&r).map(|m| (r, m))) {
            Ok((real, meta)) if meta.is_dir() => real,
            // Present and closed to us stays in the list, to be shown as not readable.
            Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => full,
            _ => continue,
        };
        if seen.contains(&real) || is_within(&real, &home) {
            continue;
        }
        seen.insert(real.clone());
        out.push(CatalogRoot { usage: root.usage, path: real });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_configuration_adds_and_removes_and_missing_or_swallowing_folders_are_left_out() {
        let base = std::env::temp_dir().join(format!("disk-catalog-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        for dir in ["home/.claude", "home/.npm", "games", "data"] {
            std::fs::create_dir_all(base.join(dir)).expect("folder");
        }
        let base = real_path(&base.to_string_lossy()).expect("real");
        let config = json_config(&base);
        std::fs::write(Path::new(&base).join("data/disk-map.config.json"), config).expect("config");
        let env = |name: &str| (name == "GAMES").then(|| format!("{base}/games"));
        let at = CatalogEnv { platform: "linux", home: format!("{base}/home"), env: &env };
        let found = roots(&Path::new(&base).join("data"), &[CatalogRoot::new("projects", base.clone())], &at);
        let under: Vec<(String, String)> = found.iter().filter(|r| is_within(&base, &r.path)).map(|r| (r.usage.clone(), r.path[base.len()..].replace(std::path::MAIN_SEPARATOR, "/"))).collect();
        assert_eq!(under, [("games".to_string(), "/games".to_string()), ("agents".to_string(), "/home/.claude".to_string())]);
        let _ = std::fs::remove_dir_all(&base);
    }

    fn json_config(base: &str) -> String {
        serde_json::json!({ "add": [{ "use": "games", "path": "%GAMES%" }, { "use": "games", "path": "%UNSET%/x" }, { "use": "files", "path": format!("{base}/nowhere") }], "remove": ["~/.npm"] }).to_string()
    }

    #[test]
    fn other_apps_data_is_closed_on_macos_until_the_person_says_so() {
        let dir = std::env::temp_dir().join(format!("disk-closed-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("folder");
        let _ = std::fs::remove_file(dir.join("disk-map.config.json"));
        assert!(closed(&dir, "darwin", "/h").iter().any(|c| c.ends_with("Containers")));
        assert_eq!(closed(&dir, "linux", "/h"), ["*.topics-secrets"]);
        std::fs::write(dir.join("disk-map.config.json"), r#"{"protected":true}"#).expect("config");
        assert_eq!(closed(&dir, "darwin", "/h"), ["*.topics-secrets"]);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
