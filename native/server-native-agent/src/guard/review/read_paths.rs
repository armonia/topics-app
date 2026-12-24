//! `read-paths.ts`: which paths a read may open without the reviewer's model.

use serde_json::{Map, Value};

use crate::guard::js::{self, re};

/// One component of a path that says it holds a secret. A false match costs a model call, nothing else.
fn secret_name(name: &str) -> bool {
    re!(concat!(
        r"(?i)",
        r"\.env|\.key|key.*\.json$|token|secret|credential|passw|keychain",
        r"|^\.(ssh|aws|gnupg|netrc|npmrc|pypirc|pgpass|docker|kube|dev\.vars|git|claude\.json)$",
        r"|^id_(rsa|dsa|ecdsa|ed25519)|\.(pem|p8|p12|pfx|jks|asc|keystore|ovpn)",
        r"|^auth\.json|^hosts\.yml$|^rclone\.conf$|_history$",
    ))
    .is_match(name)
}

/// Files of the home that hold the server's or the shell's state, relative to it.
fn home_state(rest: &str) -> bool {
    re!(r"^/(\.topics-server-env|\.topics/[^/]*\.json|\.(zshenv|zshrc|zprofile|zlogin|profile|bashrc|bash_profile)$|\.ssh|\.config/stripe/|\.claude/\.credentials)").is_match(rest)
}

pub fn names_secret(path: &str) -> bool {
    path.split(['\\', '/']).any(secret_name)
}

/// `path` below `root` (`""` for the root itself), or `None` when it lies elsewhere.
pub fn below<'a>(path: &'a str, root: &str) -> Option<&'a str> {
    let rest = path.strip_prefix(root)?;
    (rest.is_empty() || rest.starts_with('/')).then_some(rest)
}

/// Whether an existing path really lies in the agent's folder or in /tmp, with no
/// secret in its name, as written and as it is.
pub fn opens_own_path(path: &str, agent_folder: Option<&str>, only_files: bool) -> bool {
    let Some(real) = js::realpath(path) else { return false };
    let places: Vec<(&str, Option<String>)> = [agent_folder, Some("/tmp")].into_iter().flatten().map(|p| (p, js::realpath(p))).collect();
    let inside = places.iter().find_map(|(_, r)| r.as_deref().and_then(|r| below(&real, r)));
    let written = places.iter().find_map(|(w, r)| below(path, w).or_else(|| below(path, r.as_deref().unwrap_or(w)))).unwrap_or(path);
    inside.is_some_and(|inside| !names_secret(inside))
        && !names_secret(written)
        && (!only_files || std::fs::metadata(&real).is_ok_and(|m| m.is_file()))
}

/// A `glob` of the Grep tool that can only match source files.
fn source_glob(glob: &str) -> bool {
    re!(r"^([A-Za-z0-9_-][A-Za-z0-9_.-]*/|\*{1,2}/)*\*?[A-Za-z0-9_.-]*\.(\{(ts|tsx|js|jsx|mjs|cjs|rs|css|html|md|sql|sh|py|ps1)(,(ts|tsx|js|jsx|mjs|cjs|rs|css|html|md|sql|sh|py|ps1))*\}|ts|tsx|js|jsx|mjs|cjs|rs|css|html|md|sql|sh|py|ps1)$").is_match(glob)
}

/// Whether a call of the CLI's own read tools may open something the reviewer has to see.
pub fn read_tool_needs_review(tool: &str, input: &Map<String, Value>, agent_folder: Option<&str>) -> bool {
    let text = |key: &str| input.get(key).and_then(Value::as_str).filter(|v| !v.is_empty());
    if tool == "Glob" && names_secret(text("pattern").unwrap_or("")) {
        return true;
    }
    if tool == "Grep" && text("glob").is_some_and(|g| !source_glob(g) || names_secret(g)) {
        return true;
    }
    let agent_folder = agent_folder.filter(|f| !f.is_empty());
    let own_home = js::home();
    let home = js::realpath(&own_home).unwrap_or_else(|| own_home.clone());
    let root = agent_folder.map(|f| js::realpath(f).unwrap_or_else(|| js::resolve(&[f])));
    ["file_path", "notebook_path", "path"].iter().filter_map(|key| text(key)).any(|given| {
        let given = js::trim(given);
        let expanded = match given.strip_prefix('~').filter(|rest| rest.is_empty() || rest.starts_with('/')) {
            Some(rest) => format!("{own_home}{rest}"),
            None => given.to_string(),
        };
        let path = js::resolve(&[agent_folder.unwrap_or("/"), &expanded]);
        let real = js::realpath(&path);
        let own = root.as_deref().and_then(|r| below(real.as_deref().unwrap_or(&path), r));
        // A search over a folder elsewhere opens files nobody named.
        if tool == "Grep" && own.is_none() && real.as_deref().is_none_or(|r| std::fs::metadata(r).is_ok_and(|m| m.is_dir())) {
            return true;
        }
        let secret = [path.as_str(), real.as_deref().unwrap_or(&path)].into_iter().any(|p| {
            let written_root = agent_folder.map(|f| js::resolve(&[f]));
            let in_own = root.as_deref().and_then(|r| below(p, r)).or_else(|| written_root.as_deref().and_then(|r| below(p, r)));
            names_secret(in_own.unwrap_or(p)) || home_state(below(p, &home).or_else(|| below(p, &own_home)).unwrap_or(""))
        });
        secret
    })
}
