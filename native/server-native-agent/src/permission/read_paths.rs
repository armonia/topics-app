//! `server/lib/read-paths.ts`: which paths a read may open without the
//! reviewer's model.

use std::path::{Component, Path, PathBuf};
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Map, Value};

fn regex(pattern: &str) -> Option<Regex> {
    Regex::new(pattern).ok()
}

/// One component of a path that says it holds a secret. A false match costs a model call, nothing else.
static SECRET_NAME: LazyLock<Option<Regex>> = LazyLock::new(|| {
    regex(concat!(
        r"(?i)\.env|\.key|key.*\.json$|token|secret|credential|passw|keychain",
        r"|^\.(ssh|aws|gnupg|netrc|npmrc|pypirc|pgpass|docker|kube|dev\.vars|git|claude\.json)$",
        r"|^id_(rsa|dsa|ecdsa|ed25519)|\.(pem|p8|p12|pfx|jks|asc|keystore|ovpn)",
        r"|^auth\.json|^hosts\.yml$|^rclone\.conf$|_history$",
    ))
});
/// Files of the home that hold the server's or the shell's state, relative to it.
static HOME_STATE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    regex(r"^/(\.topics-server-env|\.topics/[^/]*\.json|\.(zshenv|zshrc|zprofile|zlogin|profile|bashrc|bash_profile)$|\.ssh|\.config/stripe/|\.claude/\.credentials)")
});
/// A `glob` of the Grep tool that can only match source files.
static SOURCE_GLOB: LazyLock<Option<Regex>> = LazyLock::new(|| {
    const EXT: &str = "(ts|tsx|js|jsx|mjs|cjs|rs|css|html|md|sql|sh|py|ps1)";
    regex(&format!(r"^([A-Za-z0-9_-][A-Za-z0-9_.-]*/|\*{{1,2}}/)*\*?[A-Za-z0-9_.-]*\.(\{{{EXT}(,{EXT})*\}}|{EXT})$"))
});

/// A pattern that does not compile answers on the safe side.
fn matches(re: &LazyLock<Option<Regex>>, text: &str, if_missing: bool) -> bool {
    re.as_ref().map_or(if_missing, |re| re.is_match(text))
}

pub fn names_secret(path: &str) -> bool {
    path.split(['\\', '/']).any(|name| matches(&SECRET_NAME, name, true))
}

pub fn real_path(path: &str) -> Option<String> {
    Some(std::fs::canonicalize(path).ok()?.to_string_lossy().into_owned())
}

/// `path.resolve(base, path)`: lexical, no link followed.
pub fn resolve(base: &str, path: &str) -> String {
    let mut out = PathBuf::from("/");
    for part in Path::new(base).join(path).components() {
        match part {
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(name) => out.push(name),
            _ => {}
        }
    }
    out.to_string_lossy().into_owned()
}

/// `path` below `root` (`""` for the root itself), or `None` when it lies elsewhere.
pub fn below<'a>(path: &'a str, root: &str) -> Option<&'a str> {
    let rest = path.strip_prefix(root)?;
    (rest.is_empty() || rest.starts_with('/')).then_some(rest)
}

fn is_dir(path: &str) -> bool {
    Path::new(path).is_dir()
}

/// Whether an existing path really lies in the agent's folder or in /tmp, with no
/// secret in its name, as written and as it is.
pub fn opens_own_path(path: &str, agent_folder: Option<&str>, only_files: bool) -> bool {
    let Some(real) = real_path(path) else { return false };
    let places: Vec<(&str, Option<String>)> =
        [agent_folder, Some("/tmp")].into_iter().flatten().filter(|p| !p.is_empty()).map(|p| (p, real_path(p))).collect();
    let Some(inside) = places.iter().find_map(|(_, r)| below(&real, r.as_deref()?)) else { return false };
    let written = places
        .iter()
        .find_map(|(w, r)| below(path, w).or_else(|| below(path, r.as_deref().unwrap_or(w))))
        .unwrap_or(path);
    !names_secret(inside) && !names_secret(written) && (!only_files || Path::new(&real).is_file())
}

fn home() -> String {
    topics_server_core::dirs::home().to_string_lossy().into_owned()
}

/// Whether a call of the CLI's own read tools opens, or may open, something the
/// reviewer has to see.
pub fn read_tool_needs_review(tool: &str, input: &Map<String, Value>, agent_folder: Option<&str>) -> bool {
    let text = |key: &str| input.get(key).and_then(Value::as_str).filter(|t| !t.is_empty());
    let agent_folder = agent_folder.filter(|f| !f.is_empty());
    if tool == "Glob" && names_secret(text("pattern").unwrap_or("")) {
        return true;
    }
    if let (true, Some(glob)) = (tool == "Grep", text("glob")) {
        if !matches(&SOURCE_GLOB, glob, false) || names_secret(glob) {
            return true;
        }
    }
    let user_home = home();
    let home = real_path(&user_home).unwrap_or_else(|| user_home.clone());
    let root = agent_folder.map(|f| real_path(f).unwrap_or_else(|| resolve("/", f)));
    let agent = agent_folder.map(|f| resolve("/", f));
    ["file_path", "notebook_path", "path"].into_iter().filter_map(text).any(|given| {
        let given = given.trim();
        let expanded = match given.strip_prefix('~') {
            Some(rest) if rest.is_empty() || rest.starts_with('/') => format!("{user_home}{rest}"),
            _ => given.to_string(),
        };
        let path = resolve(agent_folder.unwrap_or("/"), &expanded);
        let real = real_path(&path);
        let own = root.as_deref().and_then(|root| below(real.as_deref().unwrap_or(&path), root));
        // A search over a folder elsewhere opens files nobody named.
        if tool == "Grep" && own.is_none() && real.as_deref().is_none_or(is_dir) {
            return true;
        }
        let seen = [path.as_str(), real.as_deref().unwrap_or(&path)].into_iter().any(|p| {
            let in_own = root
                .as_deref()
                .and_then(|root| below(p, root))
                .or_else(|| below(p, agent.as_deref()?));
            let state = below(p, &home).or_else(|| below(p, &user_home)).unwrap_or("");
            names_secret(in_own.unwrap_or(p)) || matches(&HOME_STATE, state, true)
        });
        seen
    })
}
