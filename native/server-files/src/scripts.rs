//! The scripts of a project, from any manifest (`server/lib/project-scripts.ts`).

use std::fs;
use std::path::Path;

use regex::Regex;
use serde_json::{json, Value};

const MANIFESTS: [&str; 8] = ["package.json", "Makefile", "Cargo.toml", "pyproject.toml", "deno.json", "composer.json", "justfile", "Taskfile.yml"];
const PY_TASKS: [(&str, &[&str]); 4] = [
    ("tool.taskipy.tasks", &["task"]),
    ("tool.pdm.scripts", &["pdm", "run"]),
    ("tool.poe.tasks", &["poe"]),
    ("tool.hatch.envs.default.scripts", &["hatch", "run"]),
];

fn pattern(source: &str) -> Regex {
    Regex::new(source).expect("a constant pattern")
}

/// A JSON object member of the root, as `(name, value)`.
fn members(text: &str, key: &str) -> Vec<(String, Value)> {
    let parsed: Value = serde_json::from_str(text).unwrap_or(Value::Null);
    parsed[key].as_object().map(|m| m.iter().map(|(k, v)| (k.clone(), v.clone())).collect()).unwrap_or_default()
}

fn makefile_targets(text: &str) -> Vec<String> {
    let comment = pattern(r"#.*$");
    let assignment = pattern(r"^[^:=]*(::=|:=|\?=|\+=|=)");
    let target = pattern(r"^([^:]+)::?");
    let mut out: Vec<String> = Vec::new();
    for raw in text.split('\n').filter(|l| !l.starts_with('\t')) {
        let line = comment.replace(raw, "");
        let line = line.trim();
        if line.is_empty() || assignment.is_match(line) {
            continue;
        }
        let Some(found) = target.captures(line) else { continue };
        for name in found[1].split_whitespace() {
            if !name.starts_with('.') && !name.contains(['%', '$']) && !out.iter().any(|n| n == name) {
                out.push(name.to_owned());
            }
        }
    }
    out
}

/// A table of a TOML file: header, whether it is `[[...]]`, and its string keys in order.
type Table = (String, bool, Vec<(String, String)>);

fn toml_tables(text: &str) -> Vec<Table> {
    let comment = pattern(r"\s+#.*$");
    let pair = pattern(r#"^(?:"([^"=]+)"|([^"=]+))\s*=\s*(.+)$"#);
    let inline = pattern(r#"(?:cmd|shell|command)\s*=\s*"([^"]*)""#);
    let mut tables: Vec<Table> = Vec::new();
    for raw in text.split('\n') {
        let line = comment.replace(raw, "");
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some(name) = line.strip_prefix("[[").and_then(|l| l.strip_suffix("]]")) {
            tables.push((name.trim().to_owned(), true, Vec::new()));
        } else if let Some(name) = line.strip_prefix('[').and_then(|l| l.strip_suffix(']')).filter(|n| !n.contains(']')) {
            tables.push((name.trim().to_owned(), false, Vec::new()));
        } else if let (Some(table), Some(found)) = (tables.last_mut(), pair.captures(line)) {
            let key = found.get(1).or_else(|| found.get(2)).map_or("", |m| m.as_str()).trim().to_owned();
            let value = found[3].trim();
            let value = match inline.captures(value).filter(|_| value.starts_with('{') && value.ends_with('}')) {
                Some(command) => command[1].to_owned(),
                None => {
                    let value = value.strip_prefix(['"', '\'']).unwrap_or(value);
                    value.strip_suffix(['"', '\'']).unwrap_or(value).to_owned()
                }
            };
            table.2.retain(|(k, _)| *k != key);
            table.2.push((key, value));
        }
    }
    tables
}

fn cargo_bins(text: &str, has_main: bool) -> Vec<String> {
    let tables = toml_tables(text);
    let name_of = |keys: &[(String, String)]| keys.iter().find(|(k, _)| k == "name").map(|(_, v)| v.clone()).filter(|v| !v.is_empty());
    let package = tables.iter().rev().find(|(n, many, _)| n == "package" && !many).and_then(|t| name_of(&t.2));
    let mut out: Vec<String> = package.filter(|_| has_main).into_iter().collect();
    for name in tables.iter().filter(|(n, many, _)| n == "bin" && *many).filter_map(|t| name_of(&t.2)) {
        if !out.contains(&name) {
            out.push(name);
        }
    }
    out
}

fn strip_json_comments(text: &str) -> String {
    let mut out = String::new();
    let mut chars = text.chars().peekable();
    let (mut in_string, mut escaped) = (false, false);
    while let Some(c) = chars.next() {
        if in_string {
            out.push(c);
            match c {
                _ if escaped => escaped = false,
                '\\' => escaped = true,
                '"' => in_string = false,
                _ => {}
            }
        } else if c == '"' {
            in_string = true;
            out.push(c);
        } else if c == '/' && chars.peek() == Some(&'/') {
            for next in chars.by_ref() {
                if next == '\n' {
                    out.push(next);
                    break;
                }
            }
        } else if c == '/' && chars.peek() == Some(&'*') {
            chars.next();
            let mut last = ' ';
            for next in chars.by_ref() {
                if last == '*' && next == '/' {
                    break;
                }
                last = next;
            }
        } else {
            out.push(c);
        }
    }
    pattern(r",(\s*[}\]])").replace_all(&out, "$1").into_owned()
}

fn just_recipes(text: &str) -> Vec<String> {
    let comment = pattern(r"\s+#.*$");
    let recipe = pattern(r"^@?([A-Za-z_][A-Za-z0-9_-]*)(\s+[^:]*)?:");
    let mut out: Vec<String> = Vec::new();
    for raw in text.split('\n').filter(|l| !l.starts_with(char::is_whitespace)) {
        let line = comment.replace(raw, "");
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') || line.contains(":=") {
            continue;
        }
        if let Some(found) = recipe.captures(line) {
            let name = found[1].to_owned();
            if !out.contains(&name) {
                out.push(name);
            }
        }
    }
    out
}

fn taskfile_tasks(text: &str) -> Vec<String> {
    let key = pattern(r"^(\s+)([A-Za-z_][A-Za-z0-9_:-]*):(\s*$|\s*\S)");
    let mut out: Vec<String> = Vec::new();
    let mut inside = false;
    let mut indent = None;
    for raw in text.split('\n') {
        if raw.trim().is_empty() || raw.trim_start().starts_with('#') {
            continue;
        }
        if raw.trim_end() == "tasks:" {
            inside = true;
            continue;
        }
        if !inside {
            continue;
        }
        let Some(found) = key.captures(raw) else {
            if !raw.starts_with(char::is_whitespace) {
                inside = false;
            }
            continue;
        };
        if *indent.get_or_insert(found[1].len()) == found[1].len() && !out.iter().any(|n| n == &found[2]) {
            out.push(found[2].to_owned());
        }
    }
    out
}

struct Found<'a> {
    root: &'a Path,
    scripts: Vec<Value>,
    found: Vec<String>,
}

impl Found<'_> {
    fn read(&self, name: &str) -> Option<String> {
        fs::read(self.root.join(name)).ok().map(|b| String::from_utf8_lossy(&b).into_owned())
    }
    fn exists(&self, name: &str) -> bool {
        self.root.join(name).exists()
    }
    /// The first of `names` that is there, noted as looked at.
    fn first(&mut self, names: &[&str]) -> Option<(String, String)> {
        let name = names.iter().find(|n| self.exists(n))?;
        self.found.push((*name).to_owned());
        Some(((*name).to_owned(), self.read(name).unwrap_or_default()))
    }
    fn manifest(&mut self, name: &str) -> Option<String> {
        let text = self.read(name)?;
        self.found.push(name.to_owned());
        Some(text)
    }
    fn add(&mut self, from: &str, name: &str, detail: &str, argv: &[&str]) {
        self.scripts.push(json!({ "id": format!("{from}#{name}"), "name": name, "detail": detail, "argv": argv, "from": from }));
    }
}

fn text_of(value: &Value) -> String {
    value.as_str().map_or_else(|| value.to_string(), str::to_owned)
}

pub(crate) fn detect(root: &Path) -> Value {
    let mut all = Found { root, scripts: Vec::new(), found: Vec::new() };

    if let Some(text) = all.manifest("package.json") {
        let manager = [("bun.lock", "bun"), ("bun.lockb", "bun"), ("pnpm-lock.yaml", "pnpm"), ("yarn.lock", "yarn")]
            .iter()
            .find(|(lock, _)| all.exists(lock))
            .map_or("npm", |(_, pm)| pm);
        for (name, value) in members(&text, "scripts") {
            if let Some(detail) = value.as_str() {
                all.add("package.json", &name, detail, &[manager, "run", &name]);
            }
        }
    }
    if let Some((from, text)) = all.first(&["Makefile", "makefile", "GNUmakefile"]) {
        for t in makefile_targets(&text) {
            all.add(&from, &t, &format!("make {t}"), &["make", &t]);
        }
    }
    if let Some(text) = all.manifest("Cargo.toml") {
        all.add("Cargo.toml", "build", "cargo build", &["cargo", "build"]);
        all.add("Cargo.toml", "test", "cargo test", &["cargo", "test"]);
        let bins = cargo_bins(&text, all.exists("src/main.rs"));
        if bins.len() <= 1 {
            all.add("Cargo.toml", "run", "cargo run", &["cargo", "run"]);
        } else {
            for b in bins {
                all.add("Cargo.toml", &format!("run {b}"), &format!("cargo run --bin {b}"), &["cargo", "run", "--bin", &b]);
            }
        }
    }
    if let Some(text) = all.manifest("pyproject.toml") {
        let tables = toml_tables(&text);
        for (table, command) in PY_TASKS {
            let Some(found) = tables.iter().rev().find(|(n, many, _)| n == table && !many) else { continue };
            for (name, detail) in found.2.iter().filter(|(n, _)| !n.starts_with('_')) {
                let argv: Vec<&str> = command.iter().copied().chain([name.as_str()]).collect();
                all.add("pyproject.toml", name, detail, &argv);
            }
        }
    }
    if let Some((from, text)) = all.first(&["deno.json", "deno.jsonc"]) {
        for (name, value) in members(&strip_json_comments(&text), "tasks") {
            let detail = value.as_str().map_or_else(|| value["command"].as_str().unwrap_or_default().to_owned(), str::to_owned);
            all.add(&from, &name, &detail, &["deno", "task", &name]);
        }
    }
    if let Some(text) = all.manifest("composer.json") {
        for (name, value) in members(&text, "scripts") {
            let detail = match value.as_array() {
                Some(steps) => steps.iter().map(text_of).collect::<Vec<_>>().join(" && "),
                None => text_of(&value),
            };
            all.add("composer.json", &name, &detail, &["composer", "run-script", &name]);
        }
    }
    if let Some((from, text)) = all.first(&["justfile", "Justfile", ".justfile"]) {
        for r in just_recipes(&text) {
            all.add(&from, &r, &format!("just {r}"), &["just", &r]);
        }
    }
    if let Some((from, text)) = all.first(&["Taskfile.yml", "Taskfile.yaml"]) {
        for t in taskfile_tasks(&text) {
            all.add(&from, &t, &format!("task {t}"), &["task", &t]);
        }
    }
    if let Some(text) = all.manifest(".topics/worktree.json") {
        let config: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        let command = config["run"]["command"].as_str().filter(|c| !c.trim().is_empty());
        let args = config["run"]["args"].as_array().and_then(|a| a.iter().map(Value::as_str).collect::<Option<Vec<_>>>());
        if let (Some(command), Some(args)) = (command, args) {
            let argv: Vec<&str> = std::iter::once(command).chain(args).collect();
            all.add(".topics/worktree.json", "run", &argv.join(" "), &argv);
        }
    }

    let engines = all
        .read("package.json")
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .map(|p| p["engines"].clone())
        .filter(|e| !e.is_null())
        .unwrap_or_else(|| json!({}));
    json!({ "scripts": all.scripts, "found": all.found, "looked": MANIFESTS, "engines": engines })
}
