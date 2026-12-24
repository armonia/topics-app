//! `server/lib/project-scripts.ts`: the scripts of a project, from any manifest.
//! The parsers are pure; each detected script carries its own `argv`.

use std::path::Path;

use regex::Regex;
use serde_json::{Map, Value};

use crate::ports::js_text::{self, entries, is_space, is_terminator, parse_json, trim, SPACE};
pub use crate::shared::project_scripts::DetectedScript;

/// Every file looked at, in order.
pub const MANIFESTS: [&str; 8] =
    ["package.json", "Makefile", "Cargo.toml", "pyproject.toml", "deno.json", "composer.json", "justfile", "Taskfile.yml"];

fn argv(parts: &[&str]) -> Vec<String> {
    parts.iter().map(|p| p.to_string()).collect()
}

/// The package manager, read from the lock file.
pub fn pick_package_manager(present: impl Fn(&str) -> bool) -> &'static str {
    if present("bun.lock") || present("bun.lockb") {
        "bun"
    } else if present("pnpm-lock.yaml") {
        "pnpm"
    } else if present("yarn.lock") {
        "yarn"
    } else {
        "npm"
    }
}

pub fn package_manager_for(dir: &Path) -> &'static str {
    pick_package_manager(|rel| dir.join(rel).exists())
}

/// Installs the dependencies without touching the lock file.
pub fn install_argv(dir: &Path) -> Vec<String> {
    match package_manager_for(dir) {
        "yarn" => argv(&["yarn", "install", "--immutable"]),
        "npm" => argv(&["npm", "ci"]),
        pm => argv(&[pm, "install", "--frozen-lockfile"]),
    }
}

pub fn run_script_argv(dir: &Path, args: &[String]) -> Vec<String> {
    let head = match package_manager_for(dir) {
        "yarn" => argv(&["yarn"]),
        pm => argv(&[pm, "run"]),
    };
    head.into_iter().chain(args.iter().cloned()).collect()
}

/// `Bun.which`: an executable file of this name on `PATH`.
pub fn which(command: &str) -> Option<String> {
    let path = std::env::var_os("PATH")?;
    let names: &[&str] = if cfg!(windows) { &[".exe", ".cmd", ".bat"] } else { &[""] };
    for dir in std::env::split_paths(&path) {
        for extension in names {
            let candidate = dir.join(format!("{command}{extension}"));
            let Ok(found) = candidate.metadata() else { continue };
            #[cfg(unix)]
            let runs = std::os::unix::fs::PermissionsExt::mode(&found.permissions()) & 0o111 != 0;
            #[cfg(not(unix))]
            let runs = true;
            if found.is_file() && runs {
                return Some(candidate.to_string_lossy().into_owned());
            }
        }
    }
    None
}

/// Why the package manager of `dir` cannot be spawned, `None` when it can.
pub fn missing_package_manager(dir: &str, which: impl Fn(&str) -> Option<String>) -> Option<String> {
    let pm = package_manager_for(Path::new(dir));
    if which(pm).is_some() {
        return None;
    }
    Some(format!("{pm} is not installed (not on PATH): the dependencies and scripts of {dir} cannot be run. Install {pm} or run the project with the package manager its lockfile declares."))
}

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct NamedScript {
    pub name: String,
    pub detail: String,
}

fn named(name: impl Into<String>, detail: impl Into<String>) -> NamedScript {
    NamedScript { name: name.into(), detail: detail.into() }
}

/// The entries of `config[key]` when it is an object or an array.
fn section<'a>(config: &'a Value, key: &str) -> Vec<(String, &'a Value)> {
    config.get(key).map(entries).unwrap_or_default()
}

pub fn parse_package_scripts(text: &str) -> Vec<NamedScript> {
    let Some(pkg) = parse_json(text) else { return Vec::new() };
    section(&pkg, "scripts").into_iter().filter_map(|(name, v)| Some(named(name, v.as_str()?))).collect()
}

/// `line.replace(/#.*$/, "")`, or `/\s+#.*$/` when a space must come first. `.`
/// stops at a terminator and `$` is the end of the text.
fn without_comment(line: &str, needs_space: bool) -> &str {
    let tail = line.rfind(is_terminator).map_or(0, |at| at + line[at..].chars().next().map_or(1, char::len_utf8));
    for (at, _) in line.match_indices('#').filter(|(at, _)| *at >= tail) {
        if !needs_space {
            return &line[..at];
        }
        let head = line[..at].trim_end_matches(is_space);
        if head.len() < at {
            return head;
        }
    }
    line
}

/// The targets of a Makefile.
pub fn parse_makefile_targets(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for raw in text.split('\n') {
        if raw.starts_with('\t') {
            continue; // recipe
        }
        let line = trim(without_comment(raw, false));
        let Some(at) = line.find([':', '=']) else { continue };
        let rest = &line[at..];
        // An assignment: `=`, `:=`, `::=`, and `?=`, `+=`.
        if rest.starts_with('=') || rest.starts_with(":=") || rest.starts_with("::=") {
            continue;
        }
        let Some(colon) = line.find(':').filter(|c| *c > 0) else { continue };
        for name in line[..colon].split(is_space) {
            if name.is_empty() || name.starts_with('.') || name.contains(['%', '$']) || out.iter().any(|n| n == name) {
                continue;
            }
            out.push(name.to_string());
        }
    }
    out
}

/// Tables keep their keys in the order first written.
#[derive(Debug, Default, serde::Serialize)]
pub struct TomlTables {
    pub tables: Vec<(String, Map<String, Value>)>,
    pub arrays: Vec<(String, Vec<Map<String, Value>>)>,
}

impl TomlTables {
    pub fn table(&self, name: &str) -> Option<&Map<String, Value>> {
        self.tables.iter().find(|(n, _)| n == name).map(|(_, t)| t)
    }

    pub fn array(&self, name: &str) -> &[Map<String, Value>] {
        self.arrays.iter().find(|(n, _)| n == name).map_or(&[], |(_, a)| a.as_slice())
    }
}

/// `^("?)([^"=]+)\1\s*=\s*(.+)$` on a trimmed line.
fn key_value(line: &str) -> Option<(&str, &str)> {
    let (key, after) = if let Some(quoted) = line.strip_prefix('"') {
        let at = quoted.find(['"', '=']).filter(|at| *at > 0)?;
        let rest = quoted[at..].strip_prefix('"')?.trim_start_matches(is_space);
        (&quoted[..at], rest.strip_prefix('=')?)
    } else {
        let at = line.find(['"', '=']).filter(|at| *at > 0)?;
        (&line[..at], line[at..].strip_prefix('=')?)
    };
    let value = after.trim_start_matches(is_space);
    (!value.is_empty() && !value.contains(is_terminator)).then_some((key, value))
}

/// A minimal TOML reader: tables, array tables and string values.
pub fn parse_toml_tables(text: &str) -> TomlTables {
    let mut out = TomlTables::default();
    // (is an array table, index in its list)
    let mut current: Option<(bool, usize)> = None;
    let command = Regex::new(&format!(r#"(?:cmd|shell|command)[{SPACE}]*=[{SPACE}]*"([^"]*)""#)).ok();
    let header = |line: &str, open: &str, close: &str| -> Option<String> {
        let name = line.strip_prefix(open)?.strip_suffix(close)?;
        (!name.is_empty() && !name.contains(']')).then(|| trim(name).to_string())
    };

    for raw in text.split('\n') {
        let line = trim(without_comment(raw, true));
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some(name) = header(line, "[[", "]]") {
            let at = out.arrays.iter().position(|(n, _)| *n == name).unwrap_or_else(|| {
                out.arrays.push((name, Vec::new()));
                out.arrays.len() - 1
            });
            out.arrays[at].1.push(Map::new());
            current = Some((true, at));
            continue;
        }
        if let Some(name) = header(line, "[", "]") {
            let at = match out.tables.iter().position(|(n, _)| *n == name) {
                Some(at) => {
                    out.tables[at].1 = Map::new();
                    at
                }
                None => {
                    out.tables.push((name, Map::new()));
                    out.tables.len() - 1
                }
            };
            current = Some((false, at));
            continue;
        }
        let Some((array, at)) = current else { continue };
        let Some((key, value)) = key_value(line) else { continue };
        let value = trim(value);
        // An inline table: keep the command.
        let inline = (value.starts_with('{') && value.ends_with('}') && !value.contains(is_terminator))
            .then(|| command.as_ref().and_then(|c| c.captures(value)).and_then(|c| c.get(1)))
            .flatten();
        let value = match inline {
            Some(found) => found.as_str(),
            None => {
                let v = value.strip_prefix(['"', '\'']).unwrap_or(value);
                v.strip_suffix(['"', '\'']).unwrap_or(v)
            }
        };
        let table = if array { out.arrays[at].1.last_mut() } else { Some(&mut out.tables[at].1) };
        if let Some(table) = table {
            table.insert(trim(key).to_string(), value.into());
        }
    }
    out
}

/// The binaries of a Cargo project; `src/main.rs` makes an unwritten one.
pub fn parse_cargo_bins(text: &str, has_main_rs: bool) -> Vec<String> {
    let toml = parse_toml_tables(text);
    let filled = |t: &Map<String, Value>| t.get("name").and_then(Value::as_str).filter(|n| !n.is_empty()).map(String::from);
    let mut out: Vec<String> = Vec::new();
    if has_main_rs {
        out.extend(toml.table("package").and_then(filled));
    }
    for name in toml.array("bin").iter().filter_map(filled) {
        if !out.contains(&name) {
            out.push(name);
        }
    }
    out
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct PyTask {
    pub name: String,
    pub detail: String,
    pub argv: Vec<String>,
}

pub fn parse_pyproject_tasks(text: &str) -> Vec<PyTask> {
    let tables: [(&str, &[&str]); 4] = [
        ("tool.taskipy.tasks", &["task"]),
        ("tool.pdm.scripts", &["pdm", "run"]),
        ("tool.poe.tasks", &["poe"]),
        ("tool.hatch.envs.default.scripts", &["hatch", "run"]),
    ];
    let toml = parse_toml_tables(text);
    let mut out = Vec::new();
    for (table, runner) in tables {
        let Some(found) = toml.table(table) else { continue };
        for (name, detail) in found {
            if name.starts_with('_') {
                continue; // pdm service keys
            }
            let mut argv = argv(runner);
            argv.push(name.clone());
            out.push(PyTask { name: name.clone(), detail: js_text::string(detail), argv });
        }
    }
    out
}

/// Removes `//` and `/* */` comments and trailing commas.
pub fn strip_json_comments(text: &str) -> String {
    let mut out = String::new();
    let (mut in_string, mut escaped, mut in_line, mut in_block) = (false, false, false, false);
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        let next = chars.peek().copied();
        if in_line {
            if c == '\n' {
                in_line = false;
                out.push(c);
            }
        } else if in_block {
            if c == '*' && next == Some('/') {
                in_block = false;
                chars.next();
            }
        } else if in_string {
            out.push(c);
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == '"' {
                in_string = false;
            }
        } else if c == '"' {
            in_string = true;
            out.push(c);
        } else if c == '/' && (next == Some('/') || next == Some('*')) {
            in_line = next == Some('/');
            in_block = !in_line;
            chars.next();
        } else {
            out.push(c);
        }
    }
    match Regex::new(&format!(r",([{SPACE}]*[\}}\]])")) {
        Ok(trailing) => trailing.replace_all(&out, "$1").into_owned(),
        Err(_) => out,
    }
}

/// A deno task is a string or an object with `command`.
pub fn parse_deno_tasks(text: &str) -> Vec<NamedScript> {
    let Some(config) = parse_json(&strip_json_comments(text)) else { return Vec::new() };
    section(&config, "tasks")
        .into_iter()
        .map(|(name, v)| {
            let detail = match v {
                Value::String(s) => s.clone(),
                _ => v.get("command").filter(|c| !c.is_null()).map(js_text::string).unwrap_or_default(),
            };
            named(name, detail)
        })
        .collect()
}

pub fn parse_composer_scripts(text: &str) -> Vec<NamedScript> {
    let Some(config) = parse_json(text) else { return Vec::new() };
    section(&config, "scripts")
        .into_iter()
        .map(|(name, v)| {
            let detail = match v {
                Value::Array(items) => js_text::join(items, " && "),
                _ => js_text::string(v),
            };
            named(name, detail)
        })
        .collect()
}

/// `^@?([A-Za-z_][A-Za-z0-9_-]*)(\s+[^:]*)?:(?!=)`.
fn recipe(line: &str) -> Option<&str> {
    let line = line.strip_prefix('@').unwrap_or(line);
    if !line.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_') {
        return None;
    }
    let end = line.find(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-')).unwrap_or(line.len());
    let (name, rest) = line.split_at(end);
    let after = match rest.strip_prefix(':') {
        Some(after) => after,
        None => rest.starts_with(is_space).then(|| rest.split_once(':'))??.1,
    };
    (!after.starts_with('=')).then_some(name)
}

/// The recipes of a justfile.
pub fn parse_just_recipes(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for raw in text.split('\n') {
        if raw.starts_with(is_space) {
            continue;
        }
        let line = trim(without_comment(raw, true));
        if line.is_empty() || line.starts_with('#') || line.contains(":=") {
            continue;
        }
        if let Some(name) = recipe(line) {
            if !out.iter().any(|n| n == name) {
                out.push(name.to_string());
            }
        }
    }
    out
}

/// The tasks of a Taskfile, read by indentation.
pub fn parse_taskfile_tasks(text: &str) -> Vec<String> {
    let s = SPACE;
    let name = "[A-Za-z_][A-Za-z0-9_:-]*";
    let key = Regex::new(&format!(r"^([{s}]+)({name}):[{s}]*$|^([{s}]+)({name}):[{s}]*[^{s}]")).ok();
    let Some(key) = key else { return Vec::new() };
    let mut out: Vec<String> = Vec::new();
    let mut inside = false;
    let mut indent = None;
    for raw in text.split('\n') {
        if raw.trim_start_matches(is_space).starts_with('#') || trim(raw).is_empty() {
            continue;
        }
        if raw.strip_prefix("tasks:").is_some_and(|r| trim(r).is_empty()) {
            inside = true;
            continue;
        }
        if !inside {
            continue;
        }
        let Some(m) = key.captures(raw) else {
            inside = raw.starts_with(is_space); // another section began
            continue;
        };
        let (Some(spaces), Some(found)) = (m.get(1).or_else(|| m.get(3)), m.get(2).or_else(|| m.get(4))) else { continue };
        let spaces = js_text::len(spaces.as_str());
        if *indent.get_or_insert(spaces) != spaces {
            continue; // a key of the task
        }
        if !out.iter().any(|n| n == found.as_str()) {
            out.push(found.as_str().to_string());
        }
    }
    out
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct DetectionResult {
    pub scripts: Vec<DetectedScript>,
    /// The manifests found.
    pub found: Vec<String>,
}

/// The disk as detection sees it, relative to the project.
pub trait Fs {
    fn exists(&self, rel: &str) -> bool;
    fn read(&self, rel: &str) -> Option<String>;
}

pub struct RealFs<'a>(pub &'a Path);

impl Fs for RealFs<'_> {
    fn exists(&self, rel: &str) -> bool {
        self.0.join(rel).exists()
    }

    fn read(&self, rel: &str) -> Option<String> {
        std::fs::read(self.0.join(rel)).ok().map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
    }
}

fn first_of<'a>(fs: &dyn Fs, names: &[&'a str]) -> Option<&'a str> {
    names.iter().copied().find(|n| fs.exists(n))
}

/// `.topics/worktree.json`, the optional run action of a worktree.
fn worktree_run(text: &str) -> Option<Vec<String>> {
    let config = parse_json(text)?;
    let run = config.get("run")?;
    let command = run.get("command")?.as_str().filter(|c| !trim(c).is_empty())?;
    let args = run.get("args")?.as_array()?;
    std::iter::once(Some(command.to_string())).chain(args.iter().map(|a| a.as_str().map(String::from))).collect()
}

pub fn detect_scripts(fs: &dyn Fs) -> DetectionResult {
    let mut out = DetectionResult { scripts: Vec::new(), found: Vec::new() };
    let mut add = |from: &str, name: &str, detail: &str, argv: Vec<String>| {
        out.scripts.push(DetectedScript { id: format!("{from}#{name}"), name: name.into(), detail: detail.into(), argv, from: from.into() });
    };
    let found = &mut out.found;

    if let Some(pkg) = fs.read("package.json") {
        found.push("package.json".into());
        let pm = pick_package_manager(|rel| fs.exists(rel));
        for s in parse_package_scripts(&pkg) {
            add("package.json", &s.name, &s.detail, argv(&[pm, "run", &s.name]));
        }
    }
    if let Some(make) = first_of(fs, &["Makefile", "makefile", "GNUmakefile"]) {
        found.push(make.into());
        for t in parse_makefile_targets(&fs.read(make).unwrap_or_default()) {
            add(make, &t, &format!("make {t}"), argv(&["make", &t]));
        }
    }
    if let Some(cargo) = fs.read("Cargo.toml") {
        found.push("Cargo.toml".into());
        add("Cargo.toml", "build", "cargo build", argv(&["cargo", "build"]));
        add("Cargo.toml", "test", "cargo test", argv(&["cargo", "test"]));
        let bins = parse_cargo_bins(&cargo, fs.exists("src/main.rs"));
        if bins.len() <= 1 {
            add("Cargo.toml", "run", "cargo run", argv(&["cargo", "run"]));
        } else {
            for b in bins {
                add("Cargo.toml", &format!("run {b}"), &format!("cargo run --bin {b}"), argv(&["cargo", "run", "--bin", &b]));
            }
        }
    }
    if let Some(py) = fs.read("pyproject.toml") {
        found.push("pyproject.toml".into());
        for t in parse_pyproject_tasks(&py) {
            add("pyproject.toml", &t.name, &t.detail, t.argv);
        }
    }
    if let Some(deno) = first_of(fs, &["deno.json", "deno.jsonc"]) {
        found.push(deno.into());
        for t in parse_deno_tasks(&fs.read(deno).unwrap_or_default()) {
            add(deno, &t.name, &t.detail, argv(&["deno", "task", &t.name]));
        }
    }
    if let Some(composer) = fs.read("composer.json") {
        found.push("composer.json".into());
        for s in parse_composer_scripts(&composer) {
            add("composer.json", &s.name, &s.detail, argv(&["composer", "run-script", &s.name]));
        }
    }
    if let Some(just) = first_of(fs, &["justfile", "Justfile", ".justfile"]) {
        found.push(just.into());
        for r in parse_just_recipes(&fs.read(just).unwrap_or_default()) {
            add(just, &r, &format!("just {r}"), argv(&["just", &r]));
        }
    }
    if let Some(taskfile) = first_of(fs, &["Taskfile.yml", "Taskfile.yaml"]) {
        found.push(taskfile.into());
        for t in parse_taskfile_tasks(&fs.read(taskfile).unwrap_or_default()) {
            add(taskfile, &t, &format!("task {t}"), argv(&["task", &t]));
        }
    }
    let config = Path::new(".topics").join("worktree.json").to_string_lossy().into_owned();
    if let Some(text) = fs.read(&config) {
        found.push(config.clone());
        if let Some(argv) = worktree_run(&text) {
            add(&config, "run", &argv.join(" "), argv);
        }
    }
    out
}

/// The script to launch, by id or else by name.
pub fn resolve_script<'a>(result: &'a DetectionResult, key: &str) -> Option<&'a DetectedScript> {
    result.scripts.iter().find(|s| s.id == key).or_else(|| result.scripts.iter().find(|s| s.name == key))
}
