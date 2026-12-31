//! The project name of a working folder, as `place.mjs` gives it for a folder alone (no touched repository).
//! It is what `/api/mac` writes next to each agent's tree, so it must match the usage report's names.
use regex::Regex;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

pub const NO_DIR: &str = "senza-cartella";

/// Areas of the assistant's root that are projects of their own: the first segment after the prefix names them.
const AREAS: [&str; 2] = ["tools", "private/projects"];
const HARNESS: [&str; 6] = [".codex", ".jcode", ".config", ".cache", ".local/share/muse", ".agents"];

pub struct Place {
    home: String,
    /// The assistant's configuration repository (`paths.root`).
    root: String,
    /// The folder the assistant's agents start from (`jarvis.root` of the hub's config).
    agents_root: String,
    groups: Vec<(String, Vec<String>)>,
    labels: Vec<String>,
    scratch: Vec<String>,
    /// Folders under the root that count as one project each (`jarvis.fixedAreas` of the hub's config).
    fixed: Vec<String>,
    known: OnceLock<Vec<String>>,
}

fn join(a: &str, b: &str) -> String {
    format!("{}/{b}", a.trim_end_matches('/'))
}

fn under(dir: &str, base: &str) -> bool {
    dir == base || dir.strip_prefix(base).is_some_and(|r| r.starts_with('/'))
}

fn base_name(p: &str) -> &str {
    p.trim_end_matches('/').rsplit('/').next().unwrap_or(p)
}

/// Folders named by an id become words, so that no id reaches a page.
pub fn human_dir_name(base: &str) -> String {
    static R: OnceLock<[Regex; 4]> = OnceLock::new();
    let [desktop, workflow, system, uuid] = R.get_or_init(|| {
        [r"(?i)^local_[0-9a-f-]{8,}$", r"(?i)^wf_[0-9a-f-]{6,}", r"(?i)^_sys_[0-9a-f]{6,}$", r"(?i)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"].map(|p| Regex::new(p).expect("regex"))
    });
    if desktop.is_match(base) {
        return "Sessioni di Claude desktop".into();
    }
    if workflow.is_match(base) {
        return "Giri di workflow".into();
    }
    if system.is_match(base) {
        return "Cartella di sistema".into();
    }
    if uuid.is_match(base) {
        let rest = uuid.replace(base, "");
        let rest = rest.trim_matches(['-', '_']);
        return if rest.is_empty() { "Cartella senza nome".into() } else { rest.to_string() };
    }
    base.to_string()
}

fn words(s: &str) -> Vec<String> {
    s.to_lowercase()
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|w| !w.is_empty())
        .map(|w| match w {
            "sito" | "siti" | "sites" => "site".to_string(),
            "fin" => "finance".to_string(),
            w => w.to_string(),
        })
        .collect()
}

fn compact(s: &str) -> String {
    s.to_lowercase().chars().filter(char::is_ascii_alphanumeric).collect()
}

/// The git repositories under `dir`, two levels down; a worktree (`.git` is a file) is not one more.
fn walk(dir: &Path, depth: u8, out: &mut Vec<String>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let mut dirs: Vec<PathBuf> = entries.flatten().filter(|e| e.file_type().is_ok_and(|t| t.is_dir())).map(|e| e.path()).collect();
    dirs.sort();
    for d in dirs {
        let name = d.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        if name.starts_with('.') || name == "node_modules" {
            continue;
        }
        match std::fs::symlink_metadata(d.join(".git")) {
            Ok(m) if m.is_dir() => out.push(d.to_string_lossy().into_owned()),
            Ok(_) => {}
            Err(_) if depth < 2 => walk(&d, depth + 1, out),
            Err(_) => {}
        }
    }
}

impl Place {
    /// `config` is the hub's config file, `budgets` the shared budgets file: both give project groups.
    pub fn new(home: &Path, root: &Path, config: &Value, budgets: &Value) -> Place {
        let home = home.to_string_lossy().into_owned();
        let strings = |v: &Value| v.as_array().map(|a| a.iter().filter_map(|m| m.as_str().map(str::to_string)).collect()).unwrap_or_default();
        let mut groups: Vec<(String, Vec<String>)> = config["groups"].as_array().map(|a| a.iter().map(|g| (g["name"].as_str().unwrap_or("").to_string(), strings(&g["match"]))).collect()).unwrap_or_default();
        for (name, b) in budgets["projects"].as_object().into_iter().flatten() {
            groups.retain(|g| &g.0 != name);
            groups.push((name.clone(), strings(&b["match"])));
        }
        let labels_file = join(&home, ".config/claude-usage-hub/project-labels.json");
        let labels = std::fs::read_to_string(labels_file)
            .ok()
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
            .and_then(|v| v.as_object().map(|o| o.keys().filter(|k| !k.contains('/')).cloned().collect()))
            .unwrap_or_default();
        let agents_root = config["jarvis"]["root"].as_str().map_or_else(|| join(&home, ".topics/agents/jarvis"), str::to_string);
        let fixed: Vec<String> = strings(&config["jarvis"]["fixedAreas"]);
        // SAFETY: getuid cannot fail.
        let uid = unsafe { libc::getuid() };
        let scratch = match std::env::var("USAGE_HUB_SCRATCH") {
            Ok(v) => v.split(':').filter(|s| !s.is_empty()).map(str::to_string).collect(),
            Err(_) => vec![
                join(&home, "Library/Application Support/Claude/scratch-workspaces"),
                join(&home, ".jcode/scratch"),
                format!("/tmp/claude-{uid}"),
                format!("/private/tmp/claude-{uid}"),
                join(&agents_root, "tmp"),
                "/private/tmp".into(),
                "/tmp".into(),
                "/private/var/folders".into(),
                "/var/folders".into(),
            ],
        };
        Place { root: root.to_string_lossy().into_owned(), home, agents_root, groups, labels, scratch, fixed, known: OnceLock::new() }
    }

    pub fn agents_root(&self) -> &str {
        &self.agents_root
    }

    pub fn home(&self) -> &str {
        &self.home
    }

    fn projects(&self) -> String {
        join(&self.home, "Projects")
    }

    fn repos(&self) -> Vec<String> {
        let mut out = Vec::new();
        walk(Path::new(&self.projects()), 1, &mut out);
        out
    }

    /// The repository a free name points at (a worktree folder of Topics named after its project).
    fn repo_of_name(&self, name: &str) -> Option<String> {
        let nw = words(name);
        if nw.is_empty() {
            return None;
        }
        let repos = self.repos();
        let projects = self.projects();
        let base_words = |r: &str| words(base_name(r));
        let mut hits: Vec<&String> = repos
            .iter()
            .filter(|r| {
                let path_words = words(r.strip_prefix(&projects).unwrap_or(r));
                base_words(r).iter().all(|w| nw.contains(w)) && nw.iter().all(|w| path_words.contains(w))
            })
            .collect();
        if !hits.is_empty() {
            hits.sort_by_key(|r| std::cmp::Reverse(base_words(r).len()));
            return Some(hits[0].clone());
        }
        let prefix: Vec<&String> = repos.iter().filter(|r| { let b = base_words(r); nw.iter().enumerate().all(|(i, w)| b.get(i) == Some(w)) }).collect();
        if !prefix.is_empty() {
            return (prefix.len() == 1).then(|| prefix[0].clone());
        }
        let last = nw.len() - 1;
        if nw[last].len() < 4 {
            return None;
        }
        let part: Vec<&String> = repos.iter().filter(|r| { let b = base_words(r); b.len() == nw.len() && nw.iter().enumerate().all(|(i, w)| if i < last { &b[i] == w } else { b[i].starts_with(w.as_str()) }) }).collect();
        (part.len() == 1).then(|| part[0].clone())
    }

    /// One project written in two ways (with an extra suffix, say) does not open a second row.
    pub fn alias_of_name(&self, name: &str) -> String {
        if name.is_empty() {
            return String::new();
        }
        let known = self.known.get_or_init(|| {
            let mut all: Vec<String> = self.labels.clone();
            for r in self.repos() {
                let b = base_name(&r).to_string();
                if !all.contains(&b) {
                    all.push(b);
                }
            }
            all.sort_by_key(|k| std::cmp::Reverse(k.len()));
            all
        });
        if known.iter().any(|k| k == name) {
            return name.to_string();
        }
        let (c, nw) = (compact(name), words(name));
        if c.len() < 5 {
            return name.to_string();
        }
        known
            .iter()
            .find(|k| {
                let kc = compact(k);
                let kw = words(k);
                kc.len() >= 5 && (kc == c || (kw.len() < nw.len() && kw.iter().enumerate().all(|(i, w)| &nw[i] == w)))
            })
            .cloned()
            .unwrap_or_else(|| name.to_string())
    }

    /// A worktree is its repository, also when it was already removed: the path is enough.
    fn canon(&self, p: &str) -> String {
        if let Some(i) = p.find("/.claude/worktrees/").filter(|i| *i > 0) {
            let rest = p[i + "/.claude/worktrees/".len()..].split_once('/').map_or("", |x| x.1);
            return if rest.is_empty() { p[..i].to_string() } else { join(&p[..i], rest) };
        }
        let topics = join(&self.home, ".topics/worktrees/");
        if let Some(rest) = p.strip_prefix(&topics) {
            let name = rest.split('/').next().unwrap_or("");
            if !name.is_empty() {
                let own = join(&self.projects(), name);
                return if Path::new(&own).exists() { own } else { self.repo_of_name(name).unwrap_or(own) };
            }
        }
        p.to_string()
    }

    fn in_harness(&self, p: &str) -> bool {
        HARNESS.iter().any(|h| under(p, &join(&self.home, h))) && !under(p, &join(&self.home, ".jcode/scratch"))
    }

    /// Disk access only where it cannot wait for a cloud download.
    fn safe_disk(&self, d: &str) -> bool {
        let icloud = ["Library/", "Documents/", "Desktop/"].iter().any(|x| d.starts_with(&join(&self.home, x)));
        !icloud && (d.starts_with(&format!("{}/", self.home)) || d.starts_with("/tmp/") || d.starts_with("/private/tmp/"))
    }

    /// A `.git` file pointing at `<repo>/.git/worktrees/<name>` means `<repo>`.
    fn main_of(&self, r: String) -> String {
        if !self.safe_disk(&r) {
            return r;
        }
        let dot_git = Path::new(&r).join(".git");
        if !std::fs::symlink_metadata(&dot_git).is_ok_and(|m| m.is_file()) {
            return r;
        }
        static R: OnceLock<Regex> = OnceLock::new();
        let re = R.get_or_init(|| Regex::new(r"(?m)^gitdir:\s*(.+?)/\.git/worktrees/").expect("regex"));
        let text = std::fs::read_to_string(&dot_git).unwrap_or_default();
        match re.captures(&text) {
            Some(c) if Path::new(&c[1]).join(".git").exists() => c[1].to_string(),
            _ => r,
        }
    }

    /// The root of the git repository holding the folder, or nothing for noise and containers.
    fn raw_root_of(&self, dir: &str) -> Option<String> {
        let noise = [".jcode", ".claude/projects", ".config", "bin", ".codex", ".cache", ".agents", "Library", ".local", ".topics/agents/jarvis/media", ".Trash", "Documents", "Desktop"];
        let containers = [self.home.clone(), join(&self.home, ".claude"), self.agents_root.clone(), join(&self.agents_root, "workspace")];
        let mut d = dir.trim_end_matches('/').to_string();
        while d.starts_with(&format!("{}/", self.home)) && !noise.iter().any(|n| under(&d, &join(&self.home, n))) {
            if !containers.contains(&d) && Path::new(&d).join(".git").exists() {
                return Some(d);
            }
            let cut = d.rfind('/')?;
            d.truncate(cut);
        }
        None
    }

    /// The assistant's repository counts as one project, except the areas that are projects themselves.
    fn area(&self, p: &str) -> Option<String> {
        if !under(p, &self.root) {
            return None;
        }
        let rel = p.strip_prefix(&self.root).unwrap_or("").trim_start_matches('/');
        for f in &self.fixed {
            if under(rel, f) {
                return Some(join(&self.root, f));
            }
        }
        for a in AREAS {
            if let Some(name) = rel.strip_prefix(a).and_then(|r| r.strip_prefix('/')).and_then(|r| r.split('/').next()).filter(|n| !n.is_empty()) {
                return Some(join(&join(&self.root, a), name));
            }
        }
        Some(self.root.clone())
    }

    fn own_project(&self, cwd0: &str) -> Option<String> {
        let cwd = self.canon(cwd0);
        if let Some(a) = self.area(&cwd) {
            return (a != self.root).then_some(a);
        }
        if self.in_harness(&cwd) {
            return None;
        }
        let container = [self.home.clone(), join(&self.home, ".claude"), self.agents_root.clone(), join(&self.agents_root, "workspace")].contains(&cwd);
        if !container && self.safe_disk(&cwd) && Path::new(&cwd).join(".git").exists() {
            return Some(self.main_of(cwd));
        }
        let root = self.raw_root_of(&cwd);
        if cwd != cwd0 && cwd.starts_with(&format!("{}/", self.projects())) && root.is_none() {
            return Some(cwd);
        }
        root.map(|r| self.main_of(r))
    }

    /// With no repository: a name that says the place, never a meaningless leaf.
    fn fallback_dir(&self, cwd: &str) -> String {
        if self.scratch.iter().any(|s| under(cwd, s)) {
            return self.home.clone();
        }
        if cwd == join(&self.home, ".claude") || cwd == self.agents_root || HARNESS.iter().any(|h| cwd == join(&self.home, h)) {
            return self.home.clone();
        }
        let projects = self.projects();
        if under(cwd, &join(&self.home, ".topics")) {
            return join(&projects, "topics-app");
        }
        if let Some(rest) = cwd.strip_prefix(&format!("{projects}/")) {
            let parts: Vec<&str> = rest.split('/').collect();
            let first = join(&projects, parts[0]);
            if parts.len() > 1 && !Path::new(&first).join(".git").exists() && self.alias_of_name(parts[0]) == parts[0] {
                return join(&first, parts[1]);
            }
            return first;
        }
        cwd.to_string()
    }

    fn name_of_dir(&self, dir: &str) -> String {
        let encode = |s: &str| s.replace(['\\', '/', '.'], "-");
        let (enc, home_enc) = (encode(dir), encode(&self.home));
        for (name, matches) in &self.groups {
            if matches.iter().any(|m| !m.is_empty() && if m.starts_with(&home_enc) { &enc == m } else { dir.contains(m) || enc.contains(m) }) {
                return name.clone();
            }
        }
        human_dir_name(base_name(dir))
    }

    /// `keyFor` of `agents.mjs` for a working folder.
    pub fn key_for(&self, cwd: &str) -> String {
        if cwd.is_empty() {
            return NO_DIR.into();
        }
        if under(cwd, &self.agents_root) {
            return "jarvis/sottoagenti".into();
        }
        let dir = self.own_project(cwd).unwrap_or_else(|| if self.area(cwd).as_deref() == Some(&self.root) { self.root.clone() } else { self.fallback_dir(cwd) });
        let name = self.name_of_dir(&dir);
        let name = if dir != self.home && dir != self.root { self.alias_of_name(&name) } else { name };
        if name.is_empty() { NO_DIR.into() } else { name }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn folders_become_project_names() {
        let home = std::env::temp_dir().join(format!("hub-place-{}", std::process::id()));
        for d in ["Projects/app/.git", "Projects/app/src", "Projects/box/leaf/deep", "assistant/tools/meter", "assistant/memory"] {
            std::fs::create_dir_all(home.join(d)).unwrap();
        }
        let h = home.to_string_lossy().into_owned();
        let mut p = Place::new(&home, &home.join("assistant"), &json!({ "groups": [{ "name": "Game", "match": ["pop-demo"] }] }), &json!({ "projects": { "Budgeted": { "match": ["leaf"] } } }));
        // the test home sits under the temporary folder, which is scratch for real
        p.scratch.clear();
        let key = |rel: &str| p.key_for(&format!("{h}/{rel}"));
        assert_eq!(key("Projects/app/src"), "app");
        assert_eq!(key("Projects/app/.claude/worktrees/x/src"), "app");
        assert_eq!(key(".topics/worktrees/app/some-branch"), "app");
        assert_eq!(key("assistant/tools/meter"), "meter");
        assert_eq!(key("assistant/memory"), "assistant");
        assert_eq!(key("Projects/box/leaf/deep"), "Budgeted");
        assert_eq!(key("x/pop-demo"), "Game");
        assert_eq!(key(".topics/agents/jarvis/workspace"), "jarvis/sottoagenti");
        assert_eq!(p.key_for(""), NO_DIR);
        assert_eq!(human_dir_name("local_0123abcd-9"), "Sessioni di Claude desktop");
        let _ = std::fs::remove_dir_all(&home);
    }
}
