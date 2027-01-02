//! The cores a dispatched agent may compile with (`server/services/agent-job-quota.ts`):
//! frozen in the environment at launch, then kept live through a file and two shims.
//! Writes only files under the job-quota folder; reads the database.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};

use topics_server_core::rusqlite::{types::ValueRef, Connection, OptionalExtension};

use super::ports::QuotaHost;
use super::util::{js_number, js_trim, lock, node_join, now_ms, write_with_mode};

pub const JOB_QUOTA_GC_EVERY_MS: f64 = 10.0 * 60_000.0;
pub const JOB_QUOTA_GC_GRACE_MS: f64 = 60.0 * 60_000.0;

const OWNER_MARKER: &str = ".owner-db";
const FENCED_COMMANDS: [&str; 2] = ["cargo", "make"];
const TOOLCHAIN_PLACES: [&str; 2] = ["/.cargo/bin", "/.local/bin"];
const LIVE_TASK: &str = "k.status = 'in_progress' AND k.dispatch_state IN ('starting','working') AND k.archived = 0";

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct DispatchBinding {
    pub dispatched: bool,
    pub weight: Option<String>,
}

fn floor_or_one(n: f64) -> f64 {
    let floor = n.floor();
    if floor.is_nan() || floor == 0.0 {
        1.0
    } else {
        floor.max(1.0)
    }
}

pub fn compute_job_quota(cores: f64, cap: f64, weight: Option<&str>, peers: Option<f64>) -> f64 {
    let cores = floor_or_one(cores);
    let cap = floor_or_one(cap);
    let solo = (cores - 1.0).max(1.0);
    if weight == Some("heavy") {
        return solo;
    }
    let divisor = match peers.map(f64::floor) {
        Some(peers) if peers >= 1.0 => peers,
        _ => cap,
    };
    (cores / divisor).floor().min(solo).max(1.0)
}

pub fn job_quota_env(jobs: f64) -> Vec<(String, String)> {
    let n = topics_server_core::js::number(floor_or_one(jobs));
    vec![("CARGO_BUILD_JOBS".into(), n.clone()), ("MAKEFLAGS".into(), format!("-j{n}"))]
}

fn text(row: &topics_server_core::rusqlite::Row<'_>, index: usize) -> topics_server_core::rusqlite::Result<Option<String>> {
    Ok(match row.get_ref(index)? {
        ValueRef::Text(bytes) => Some(String::from_utf8_lossy(bytes).into_owned()),
        _ => None,
    })
}

/// One row of one text column; a query that cannot run answers nothing.
fn one_text(db: &Connection, sql: &str, parameter: &str) -> Option<Option<String>> {
    db.query_row(sql, [parameter], |row| text(row, 0)).optional().ok().flatten()
}

fn pairs(db: &Connection, sql: &str) -> Option<Vec<(Option<String>, Option<String>)>> {
    let mut statement = db.prepare(sql).ok()?;
    let columns = statement.column_count();
    let rows = statement.query_map([], |row| Ok((text(row, 0)?, if columns > 1 { text(row, 1)? } else { None }))).ok()?;
    rows.collect::<Result<_, _>>().ok()
}

fn slug(session_key: &str) -> String {
    let mut out = String::new();
    let mut gap = false;
    for c in session_key.chars() {
        if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
            if gap {
                out.push('-');
                gap = false;
            }
            out.push(c);
        } else {
            gap = true;
        }
    }
    if gap {
        out.push('-');
    }
    out.truncate(120);
    if out.is_empty() {
        "senza-nome".into()
    } else {
        out
    }
}

/// `TOPICS_JOB_QUOTA_DIR`, or `job-quota` in the Topics home.
pub fn quota_channel_dir(root: &str, session_key: &str) -> String {
    node_join(&[root, &slug(session_key)])
}

pub fn read_live_quota(root: &str, session_key: &str) -> Option<f64> {
    let bytes = fs::read(node_join(&[&quota_channel_dir(root, session_key), "jobs"])).ok()?;
    let n = js_number(&String::from_utf8_lossy(&bytes));
    (n.is_finite() && n >= 1.0).then(|| n.floor())
}

fn write_quota_file(dir: &str, jobs: f64) -> std::io::Result<()> {
    fs::create_dir_all(dir)?;
    let tmp = node_join(&[dir, &format!("jobs.{}.tmp", std::process::id())]);
    fs::write(&tmp, format!("{}\n", topics_server_core::js::number(jobs)))?;
    fs::rename(tmp, node_join(&[dir, "jobs"]))
}

pub fn write_live_quota(root: &str, session_key: &str, jobs: f64) -> bool {
    write_quota_file(&quota_channel_dir(root, session_key), floor_or_one(jobs)).is_ok()
}

fn quoted(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

/// `build.jobs` as cargo's config states it, in POSIX `sh`: the nearest
/// `.cargo/config[.toml]` above the current directory, then `CARGO_HOME`. Only
/// `[build] jobs = N` and `build.jobs = N` with a positive integer cap.
const SHIM_CARGO_CONFIG_JOBS: [&str; 18] = [
    "config_jobs() {",
    "  f=$1/config",
    "  [ -f \"$f\" ] || f=$1/config.toml",
    "  [ -f \"$f\" ] || return 0",
    r#"  awk '{ sub(/#.*/, ""); gsub(/[ \t\r]/, "") } /^\[/ { s = $0; next } (s == "" && sub(/^build\.jobs=/, "")) || (s == "[build]" && sub(/^jobs=/, "")) { if ($0 ~ /^[0-9]+$/) print; exit }' "$f" 2>/dev/null"#,
    "}",
    "c=$j",
    "d=$PWD",
    "while :; do",
    "  n=$(config_jobs \"$d/.cargo\")",
    "  [ -n \"$n\" ] && break",
    "  case \"$d\" in */*) ;; *) break ;; esac",
    "  [ \"$d\" = / ] && break",
    "  d=${d%/*}",
    "  d=${d:-/}",
    "done",
    "[ -n \"$n\" ] || n=$(config_jobs \"${CARGO_HOME:-$HOME/.cargo}\")",
    "[ -n \"$n\" ] && [ \"$n\" -ge 1 ] && [ \"$n\" -lt \"$c\" ] 2>/dev/null && c=$n",
];

/// The same `build.jobs` of `CARGO_HOME` alone, for the environment frozen at launch.
fn cargo_home_jobs(cargo_home: &str) -> Option<f64> {
    let mut file = node_join(&[cargo_home, "config"]);
    if !Path::new(&file).exists() {
        file = node_join(&[cargo_home, "config.toml"]);
    }
    let text = String::from_utf8_lossy(&fs::read(file).ok()?).into_owned();
    let mut section = String::new();
    for raw in text.split('\n') {
        let line: String = raw.split('#').next().unwrap_or_default().chars().filter(|c| !matches!(c, ' ' | '\t' | '\r')).collect();
        if line.starts_with('[') {
            section = line;
            continue;
        }
        let key = match section.as_str() {
            "" => "build.jobs=",
            "[build]" => "jobs=",
            _ => continue,
        };
        let Some(value) = line.strip_prefix(key) else { continue };
        let digits = !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit());
        return digits.then(|| value.parse::<f64>().ok()).flatten().filter(|n| *n >= 1.0);
    }
    None
}

pub fn quota_shim_script(jobs_file: &str, real: &str) -> String {
    let file = quoted(jobs_file);
    let real = quoted(real);
    let head = [
        "#!/bin/sh".to_string(),
        "# Topics: quota di core VIVA per un agente dispatchato.".into(),
        "# Il numero sta in un file perché l'ambiente di un processo si scrive una".into(),
        "# volta sola, allo spawn, e una sessione vive più a lungo della macchina".into(),
        "# che aveva intorno quando è nata. Vedi server/services/agent-job-quota.ts.".into(),
        format!("j=$(cat {file} 2>/dev/null)"),
        "case \"$j\" in".into(),
        format!("  ''|*[!0-9]*) exec {real} \"$@\" ;;"),
        "esac".into(),
        format!("[ \"$j\" -ge 1 ] 2>/dev/null || exec {real} \"$@\""),
    ];
    let tail = [format!("CARGO_BUILD_JOBS=\"$c\" MAKEFLAGS=\"-j$j\" exec {real} \"$@\""), String::new()];
    head.into_iter().chain(SHIM_CARGO_CONFIG_JOBS.map(String::from)).chain(tail).collect::<Vec<_>>().join("\n")
}

fn executable(path: &str) -> bool {
    #[cfg(unix)]
    {
        let Ok(path) = std::ffi::CString::new(path) else { return false };
        // SAFETY: a NUL-terminated path.
        unsafe { libc::access(path.as_ptr(), libc::X_OK) == 0 }
    }
    #[cfg(not(unix))]
    Path::new(path).is_file()
}

fn real_binary(name: &str, path: &str, shim_dir: &str, home: &str) -> Option<String> {
    let mut places: Vec<String> = path.split(':').map(str::to_string).collect();
    places.extend(TOOLCHAIN_PLACES.iter().map(|p| format!("{home}{p}")));
    places.extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].map(String::from));
    places
        .into_iter()
        .filter(|dir| !dir.is_empty() && dir != shim_dir)
        .map(|dir| node_join(&[&dir, name]))
        .find(|candidate| executable(candidate))
}

#[derive(Debug, serde::Serialize)]
pub struct Shims {
    pub path: String,
    pub installed: Vec<String>,
}

#[derive(Default)]
struct State {
    /// Channel folder to the last number written there.
    written: HashMap<String, f64>,
    last_gc: Option<f64>,
}

/// The job quota channel. One per server.
pub struct JobQuota {
    host: Arc<dyn QuotaHost>,
    /// `TOPICS_JOB_QUOTA_DIR` when set.
    root_override: Option<String>,
    /// The home folder whose toolchains are looked up.
    user_home: String,
    cores: f64,
    state: Mutex<State>,
}

fn online_cpus() -> f64 {
    #[cfg(unix)]
    {
        // SAFETY: reads a system constant.
        let n = unsafe { libc::sysconf(libc::_SC_NPROCESSORS_ONLN) };
        if n >= 1 {
            return n as f64;
        }
    }
    std::thread::available_parallelism().map_or(1.0, |n| n.get() as f64)
}

/// `db.filename || ":memory:"`.
fn db_name(db: &Connection) -> String {
    db.path().filter(|p| !p.is_empty()).map_or_else(|| ":memory:".into(), str::to_string)
}

impl JobQuota {
    pub fn new(host: Arc<dyn QuotaHost>, user_home: &str) -> Self {
        Self {
            host,
            root_override: std::env::var("TOPICS_JOB_QUOTA_DIR").ok().filter(|v| !v.is_empty()),
            user_home: user_home.into(),
            cores: online_cpus(),
            state: Mutex::default(),
        }
    }

    /// For tests: the channel folder and the number of cores.
    pub fn with_root(mut self, root: Option<String>, cores: f64) -> Self {
        self.root_override = root;
        self.cores = cores;
        self
    }

    pub fn root(&self) -> String {
        self.root_override.clone().unwrap_or_else(|| node_join(&[&self.host.topics_home(), "job-quota"]))
    }

    pub fn channel_dir(&self, session_key: &str) -> String {
        quota_channel_dir(&self.root(), session_key)
    }

    fn binding_of(&self, db: &Connection, from: &str, condition: &str, topic_id: &str) -> Option<DispatchBinding> {
        if let Some(weight) = one_text(db, &format!("SELECT k.dispatch_weight AS peso FROM {from} WHERE {condition} LIMIT 1"), topic_id) {
            return Some(DispatchBinding { dispatched: true, weight: self.host.read_task_weight(weight.as_deref()) });
        }
        // A database without the weight column.
        let found = db.query_row(&format!("SELECT 1 AS uno FROM {from} WHERE {condition} LIMIT 1"), [topic_id], |_| Ok(())).optional();
        found.ok().flatten().map(|()| DispatchBinding { dispatched: true, weight: None })
    }

    pub fn dispatch_binding(&self, db: &Connection, session_key: &str) -> DispatchBinding {
        let off = DispatchBinding { dispatched: false, weight: None };
        if session_key.is_empty() {
            return off;
        }
        let topic = one_text(db, "SELECT id FROM topics WHERE session_key = ? LIMIT 1", session_key).flatten();
        let Some(topic) = topic.filter(|t| !t.is_empty()) else { return off };
        self.binding_of(db, "tasks k", "k.assigned_topic_id = ?", &topic)
            .or_else(|| self.binding_of(db, "task_attempts a CROSS JOIN tasks k ON k.id = a.task_id", "a.topic_id = ?", &topic))
            .unwrap_or(off)
    }

    pub fn count_live_agents(&self, db: &Connection) -> Option<f64> {
        let cards: i64 = db.query_row(&format!("SELECT COUNT(*) AS c FROM tasks k WHERE {LIVE_TASK}"), [], |r| r.get(0)).ok()?;
        let base = cards.max(0) as f64;
        let fan_out: topics_server_core::rusqlite::Result<(i64, i64)> = db.query_row(
            &format!("SELECT COUNT(*) AS vivi, COUNT(DISTINCT k.id) AS card FROM task_attempts a JOIN tasks k ON k.id = a.task_id WHERE {LIVE_TASK} AND a.state = 'running' AND a.topic_id IS NOT NULL"),
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        );
        Some(match fan_out {
            Ok((alive, card)) => (base - card as f64 + alive as f64).max(0.0),
            Err(_) => base,
        })
    }

    /// `(session key, weight)` of who works for a card now, in first-seen order.
    pub fn live_sessions(&self, db: &Connection) -> Vec<(String, Option<String>)> {
        let mut rows = pairs(db, &format!("SELECT t.session_key AS k, k.dispatch_weight AS w FROM tasks k JOIN topics t ON t.id = k.assigned_topic_id WHERE {LIVE_TASK}")).unwrap_or_default();
        rows.extend(
            pairs(db, &format!("SELECT t.session_key AS k, k.dispatch_weight AS w FROM task_attempts a JOIN tasks k ON k.id = a.task_id JOIN topics t ON t.id = a.topic_id WHERE {LIVE_TASK} AND a.state = 'running'"))
                .unwrap_or_default(),
        );
        let mut out: Vec<(String, Option<String>)> = Vec::new();
        for (key, weight) in rows {
            let Some(key) = key.filter(|k| !k.is_empty()) else { continue };
            let weight = self.host.read_task_weight(weight.as_deref());
            match out.iter_mut().find(|(k, _)| *k == key) {
                Some(entry) => entry.1 = weight,
                None => out.push((key, weight)),
            }
        }
        out
    }

    fn cap(&self, db: &Connection) -> f64 {
        self.host.concurrency_cap(db).unwrap_or(3.0)
    }

    fn live_quota_of(&self, db: &Connection, session_key: &str) -> Option<f64> {
        let binding = self.dispatch_binding(db, session_key);
        if !binding.dispatched {
            return None;
        }
        Some(compute_job_quota(self.cores, self.cap(db), binding.weight.as_deref(), self.count_live_agents(db)))
    }

    pub fn resolve_env(&self, db: &Connection, session_key: &str) -> Option<Vec<(String, String)>> {
        self.live_quota_of(db, session_key).map(job_quota_env)
    }

    pub fn write(&self, session_key: &str, jobs: f64) -> bool {
        let n = floor_or_one(jobs);
        let dir = self.channel_dir(session_key);
        let done = write_quota_file(&dir, n).is_ok();
        if done {
            lock(&self.state).written.insert(dir, n);
        }
        done
    }

    fn write_if_changed(&self, session_key: &str, jobs: f64) -> bool {
        let n = floor_or_one(jobs);
        let dir = self.channel_dir(session_key);
        if lock(&self.state).written.get(&dir) == Some(&n) && Path::new(&node_join(&[&dir, "jobs"])).exists() {
            return false;
        }
        self.write(session_key, n)
    }

    pub fn install_shims(&self, session_key: &str, base_path: &str) -> Option<Shims> {
        let dir = self.channel_dir(session_key);
        let bin = node_join(&[&dir, "bin"]);
        let jobs_file = node_join(&[&dir, "jobs"]);
        fs::create_dir_all(&bin).ok()?;
        let mut installed = Vec::new();
        let mut keep: Vec<String> = Vec::new();
        for name in FENCED_COMMANDS {
            let Some(real) = real_binary(name, base_path, &bin, &self.user_home) else { continue };
            let shim = node_join(&[&bin, name]);
            if write_with_mode(Path::new(&shim), quota_shim_script(&jobs_file, &real).as_bytes(), 0o755, false).is_err() {
                continue;
            }
            installed.push(name.to_string());
            let folder = match real.rfind('/') {
                Some(0) | None => "/".to_string(),
                Some(at) => real[..at].to_string(),
            };
            if !keep.contains(&folder) {
                keep.push(folder);
            }
        }
        if installed.is_empty() {
            return None;
        }
        let mut parts: Vec<String> = base_path.split(':').filter(|p| !p.is_empty()).map(str::to_string).collect();
        for folder in keep {
            if !parts.contains(&folder) {
                parts.push(folder);
            }
        }
        let mut path = vec![bin.clone()];
        path.extend(parts.into_iter().filter(|p| *p != bin));
        Some(Shims { path: path.join(":"), installed })
    }

    fn claim_root(&self, db: &Connection) {
        let root = self.root();
        let marker = node_join(&[&root, OWNER_MARKER]);
        if fs::create_dir_all(&root).is_ok() && !Path::new(&marker).exists() {
            let _ = fs::write(marker, format!("{}\n", db_name(db)));
        }
    }

    fn owns_root(&self, db: &Connection, root: &str) -> bool {
        fs::read(node_join(&[root, OWNER_MARKER])).is_ok_and(|bytes| js_trim(&String::from_utf8_lossy(&bytes)) == db_name(db))
    }

    /// The cargo folder the working copies of a project share, for a session that
    /// works in one of them, a card's or not. What is already written stays.
    pub fn share_cargo(&self, db: &Connection, session_key: &str, env: &mut Vec<(String, String)>) {
        let written = |env: &[(String, String)], key: &str| env.iter().any(|(k, v)| k == key && !v.is_empty());
        if written(env, "CARGO_TARGET_DIR") {
            return;
        }
        for (key, value) in self.host.worktree_cargo_env(db, session_key) {
            if !written(env, &key) {
                env.retain(|(k, _)| *k != key);
                env.push((key, value));
            }
        }
    }

    /// `apply`, and for a chat of no card the cargo folder alone: its builds are
    /// as big as a card's. `None`: no quota was given.
    pub fn launch_env(&self, db: &Connection, session_key: &str, env: &mut Vec<(String, String)>, process_path: &str) -> Option<f64> {
        let jobs = self.apply(db, session_key, env, process_path);
        if jobs.is_none() {
            self.share_cargo(db, session_key, env);
        }
        jobs
    }

    /// Fills `env` for a launch. `process_path`: the PATH of the server.
    pub fn apply(&self, db: &Connection, session_key: &str, env: &mut Vec<(String, String)>, process_path: &str) -> Option<f64> {
        let jobs = self.live_quota_of(db, session_key)?;
        let set = |env: &mut Vec<(String, String)>, key: String, value: String| match env.iter_mut().find(|(k, _)| *k == key) {
            Some(entry) => entry.1 = value,
            None => env.push((key, value)),
        };
        let get = |env: &[(String, String)], key: &str| env.iter().find(|(k, _)| k == key).map(|(_, v)| v.clone()).filter(|v| !v.is_empty());
        for (key, value) in job_quota_env(jobs) {
            set(env, key, value);
        }
        let cargo_home = get(env, "CARGO_HOME")
            .unwrap_or_else(|| node_join(&[&get(env, "HOME").unwrap_or_else(|| self.user_home.clone()), ".cargo"]));
        if let Some(configured) = cargo_home_jobs(&cargo_home).filter(|n| *n < jobs) {
            set(env, "CARGO_BUILD_JOBS".into(), topics_server_core::js::number(configured));
        }
        self.share_cargo(db, session_key, env);
        self.claim_root(db);
        self.write(session_key, jobs);
        let base = get(env, "PATH").unwrap_or_else(|| process_path.to_string());
        if let Some(shims) = self.install_shims(session_key, &base) {
            set(env, "PATH".into(), shims.path);
        }
        Some(jobs)
    }

    fn keep_fresh(&self, session_key: &str, dir: &str, process_path: &str) {
        if let Ok(folder) = fs::File::open(dir) {
            let now = std::time::SystemTime::now();
            let _ = folder.set_times(fs::FileTimes::new().set_accessed(now).set_modified(now));
        }
        if !Path::new(&node_join(&[dir, "bin"])).exists() {
            self.install_shims(session_key, process_path);
        }
    }

    /// Rewrites the number of every live session; returns how many changed.
    pub fn refresh(&self, db: &Connection, process_path: &str) -> usize {
        let live = self.live_sessions(db);
        self.gc(db, now_ms());
        if live.is_empty() {
            return 0;
        }
        self.claim_root(db);
        let peers = self.count_live_agents(db);
        let cap = self.cap(db);
        let mut written = 0;
        let mut dirs = HashSet::new();
        for (key, weight) in &live {
            let dir = self.channel_dir(key);
            dirs.insert(dir.clone());
            self.keep_fresh(key, &dir, process_path);
            if self.write_if_changed(key, compute_job_quota(self.cores, cap, weight.as_deref(), peers)) {
                written += 1;
            }
        }
        lock(&self.state).written.retain(|dir, _| dirs.contains(dir));
        written
    }

    /// Removes the channels of sessions no card or terminal needs any more.
    pub fn gc(&self, db: &Connection, now: f64) -> usize {
        {
            let mut state = lock(&self.state);
            if state.last_gc.is_some_and(|last| now - last < JOB_QUOTA_GC_EVERY_MS) {
                return 0;
            }
            state.last_gc = Some(now);
        }
        let root = self.root();
        let Ok(entries) = fs::read_dir(&root) else { return 0 };
        let names: Vec<String> = entries.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        if names.is_empty() || !self.owns_root(db, &root) {
            return 0;
        }
        let terminal = self.host.topic_session_key_matches_sql("ts.parent_session_key", "t.id");
        let queries = [
            "SELECT t.session_key AS k FROM tasks k JOIN topics t ON t.id = k.assigned_topic_id WHERE k.status != 'done' AND k.archived = 0".to_string(),
            "SELECT t.session_key AS k FROM task_attempts a JOIN tasks k ON k.id = a.task_id JOIN topics t ON t.id = a.topic_id WHERE k.status != 'done' AND k.archived = 0".to_string(),
            format!("SELECT t.session_key AS k FROM topics t WHERE EXISTS (SELECT 1 FROM terminal_sessions ts WHERE ts.status = 'active' AND {terminal})"),
        ];
        let mut keep = HashSet::new();
        for query in queries {
            let Some(rows) = pairs(db, &query) else { return 0 };
            keep.extend(rows.into_iter().map(|(key, _)| slug(&key.unwrap_or_default())));
        }
        let mut removed = 0;
        for name in names.iter().filter(|name| !keep.contains(*name)) {
            let dir = node_join(&[&root, name]);
            let Ok(meta) = fs::metadata(&dir) else { continue };
            let age = meta.modified().ok().and_then(|m| m.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| now - d.as_secs_f64() * 1000.0);
            if !meta.is_dir() || age.is_none_or(|age| age < JOB_QUOTA_GC_GRACE_MS) {
                continue;
            }
            if fs::remove_dir_all(&dir).is_ok() {
                lock(&self.state).written.remove(&dir);
                removed += 1;
            }
        }
        removed
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Copies;
    impl QuotaHost for Copies {
        fn read_task_weight(&self, _: Option<&str>) -> Option<String> {
            None
        }
        fn concurrency_cap(&self, _: &Connection) -> Option<f64> {
            None
        }
        fn topic_session_key_matches_sql(&self, _: &str, _: &str) -> String {
            "0".into()
        }
        fn topics_home(&self) -> String {
            String::new()
        }
        fn worktree_cargo_env(&self, _: &Connection, _: &str) -> Vec<(String, String)> {
            vec![("CARGO_TARGET_DIR".into(), "/shared".into()), ("CARGO_INCREMENTAL".into(), "0".into())]
        }
    }

    /// @covers WORKTREE-STD-04
    #[test]
    fn a_chat_of_no_card_shares_the_cargo_folder_and_gets_no_quota() {
        let db = Connection::open_in_memory().expect("db");
        db.execute_batch("CREATE TABLE topics (id TEXT, session_key TEXT); CREATE TABLE tasks (id TEXT, assigned_topic_id TEXT, dispatch_weight TEXT); CREATE TABLE task_attempts (task_id TEXT, topic_id TEXT); INSERT INTO topics VALUES ('t', 'topic:t');").expect("schema");
        let quota = JobQuota::new(Arc::new(Copies), "/home");
        let pair = |k: &str, v: &str| (k.to_string(), v.to_string());
        let mut env = vec![pair("PATH", "/bin")];
        assert_eq!(quota.launch_env(&db, "topic:t", &mut env, "/bin"), None);
        assert_eq!(env, [pair("PATH", "/bin"), pair("CARGO_TARGET_DIR", "/shared"), pair("CARGO_INCREMENTAL", "0")]);
        let own = vec![pair("CARGO_TARGET_DIR", "/mine")];
        let mut env = own.clone();
        quota.launch_env(&db, "topic:t", &mut env, "/bin");
        assert_eq!(env, own, "a folder the person chose stays, whole");
    }
}
