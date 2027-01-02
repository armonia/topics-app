//! Drives area `housekeeping` from its parity test: one `{op, args}` per line on
//! stdin, one `{ok}` or `{err}` per line on stdout. Not a server.

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;
use topics_server_system_around::housekeeping::*;

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn path(v: &Value) -> PathBuf {
    PathBuf::from(text(v))
}
fn strings(v: &Value) -> Vec<String> {
    v.as_array().into_iter().flatten().map(|s| text(s).to_owned()).collect()
}
fn int(v: &Value) -> i64 {
    v.as_i64().unwrap_or_default()
}
fn num(v: &Value) -> f64 {
    v.as_f64().unwrap_or_default()
}
fn from<T: serde::de::DeserializeOwned>(v: &Value) -> Result<T, String> {
    serde_json::from_value(v.clone()).map_err(|e| e.to_string())
}
fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

struct Script {
    now: i64,
    replies: VecDeque<Value>,
    pid: i64,
    alive: bool,
    exit: i64,
    state: loop_health::WatchdogState,
    said: Vec<String>,
}

impl loop_health::WatchdogHost for Script {
    fn now(&self) -> i64 {
        self.now
    }
    fn sleep(&mut self, ms: i64) {
        self.now += ms;
    }
    fn request(&mut self, method: &str, path: &str, _timeout: i64) -> (Option<u16>, String) {
        self.said.push(format!("{method} {path}"));
        let next = self.replies.pop_front().unwrap_or(Value::Null);
        (next.as_u64().map(|s| s as u16), "info".into())
    }
    fn server_pid(&mut self) -> i64 {
        self.pid
    }
    fn pid_alive(&mut self, _pid: i64) -> bool {
        self.alive
    }
    fn kill9(&mut self, pid: i64) {
        self.said.push(format!("kill {pid}"));
    }
    fn take_sample(&mut self, pid: i64) -> Option<String> {
        Some(format!("sample-{pid}"))
    }
    fn force_restart(&mut self) -> i64 {
        self.said.push("force".into());
        self.exit
    }
    fn alert(&mut self, sample: Option<&str>) {
        self.said.push(format!("alert {}", sample.unwrap_or("-")));
    }
    fn load_state(&mut self) -> loop_health::WatchdogState {
        self.state.clone()
    }
    fn save_state(&mut self, state: &loop_health::WatchdogState) {
        self.state = state.clone();
        self.said.push(format!("save {}", serde_json::to_value(state).unwrap_or_default()));
    }
    fn log(&mut self, line: &str) {
        self.said.push(line.into());
    }
}

struct Repo {
    manifest: Value,
    said: Vec<String>,
}

impl manifest_order::ManifestRepo for Repo {
    fn show(&mut self) -> manifest_order::Ran {
        ran(int(&self.manifest["show"]), text(&self.manifest["text"]), "")
    }
    fn with_worktree(&mut self, run: &mut dyn FnMut(&mut dyn manifest_order::ManifestRepo, &Path)) {
        run(self, Path::new("/scratch/tree"));
    }
    fn regenerate(&mut self, _cwd: &Path) -> manifest_order::Ran {
        self.said.push("regenerate".into());
        ran(int(&self.manifest["regenerate"]), "", text(&self.manifest["stderr"]))
    }
    fn commit(&mut self, _cwd: &Path) -> manifest_order::Ran {
        self.said.push("commit".into());
        ran(int(&self.manifest["commit"]), "", "")
    }
    fn restore(&mut self, _cwd: &Path) {
        self.said.push("restore".into());
    }
    fn log(&mut self, message: &str) {
        self.said.push(message.into());
    }
}

fn ran(code: i64, stdout: &str, stderr: &str) -> manifest_order::Ran {
    manifest_order::Ran { code: code as i32, stdout: stdout.into(), stderr: stderr.into() }
}

/// A `ui_state` owner for the test: the canonical form comes with the request.
struct Panes {
    db: Connection,
    value: Value,
    pairs: Vec<(String, String)>,
    renames: Vec<ports::KeyRename>,
}

impl ports::PaneStore for Panes {
    fn canonical_snapshot(&self, _snapshot: &Value, _now: i64) -> (Value, Vec<(String, String)>) {
        (self.value.clone(), self.pairs.clone())
    }
    fn key_renames(&self, _pairs: &[(String, String)]) -> Vec<ports::KeyRename> {
        self.renames.clone()
    }
    fn pane_store(&self) -> Option<String> {
        self.db.query_row("SELECT value FROM ui_state WHERE key='pane-store-v2'", [], |r| r.get(0)).ok()
    }
    fn rewrite(&self, value: String, renames: &[ports::KeyRename]) -> Result<(Vec<ports::KeyRename>, Vec<String>), String> {
        let tx = self.db.unchecked_transaction().map_err(err)?;
        tx.execute(
            "UPDATE ui_state SET value=?1, payload_version=2, server_seq=(SELECT COALESCE(MAX(server_seq),0)+1 FROM ui_state), updated_at=datetime('now') WHERE key='pane-store-v2'",
            [value],
        )
        .map_err(err)?;
        let exists = |key: &str| tx.query_row("SELECT 1 FROM ui_state WHERE key=?1", [key], |_| Ok(())).is_ok();
        let (mut renamed, mut dropped) = (Vec::new(), Vec::new());
        for r in renames.iter().filter(|r| exists(&r.from)) {
            if exists(&r.to) {
                tx.execute("DELETE FROM ui_state WHERE key=?1", [&r.from]).map_err(err)?;
                dropped.push(r.from.clone());
            } else {
                tx.execute("UPDATE ui_state SET key=?1 WHERE key=?2", [&r.to, &r.from]).map_err(err)?;
                renamed.push(r.clone());
            }
        }
        tx.commit().map_err(err)?;
        Ok((renamed, dropped))
    }
}

struct Fake(std::sync::Arc<std::sync::atomic::AtomicBool>);
impl keep_awake::Helper for Fake {
    fn alive(&mut self) -> bool {
        self.0.load(std::sync::atomic::Ordering::SeqCst)
    }
    fn stop(&mut self) {}
}

thread_local! {
    static BUDGETS: saving::Budgets = saving::Budgets::default();
}

/// Steps of `[op, ...]` against one cache; the walk answers how many walks ran.
fn tree_cache(a: &Value) -> Value {
    let cache = file_tree::FileTreeCache::<u64>::default();
    let walks = Cell::new(0u64);
    let out: Vec<Value> = a["steps"].as_array().into_iter().flatten().filter_map(|s| {
        let root = text(&s[1]);
        match text(&s[0]) {
            "watch" => cache.set_watched(root, s[2] == json!(true)),
            "invalidate" => cache.invalidate(root),
            _ => {
                let (depth, now, mode) = (int(&s[2]) as u32, int(&s[3]), text(&s[4]));
                let got = cache.get(root, depth, || {
                    walks.set(walks.get() + 1);
                    if mode == "invalidated" { cache.invalidate(root); }
                    if mode == "fail" { Err("unreadable".into()) } else { Ok(walks.get()) }
                }, || now);
                return Some(match got {
                    Ok(tree) => json!([*tree, walks.get()]),
                    Err(e) => json!([e, walks.get()]),
                });
            }
        }
        None
    }).collect();
    json!(out)
}

/// One stale cache over a source the steps configure: `key -> {mode, delay}`.
fn stale(a: &Value) -> Value {
    use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;
    let Ok(runtime) = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build() else { return Value::Null };
    let clock = Arc::new(AtomicI64::new(0));
    let loads = Arc::new(AtomicU64::new(0));
    let source: Arc<Mutex<HashMap<String, (String, u64)>>> = Arc::default();
    let (now, count, modes) = (clock.clone(), loads.clone(), source.clone());
    let fallback = a["fallback"].as_str().map(str::to_owned);
    let out = runtime.block_on(async {
        let cache = Arc::new(state::StaleCache::new(state::StaleOptions {
            load: Arc::new(move |key: &String| {
                let (mode, delay) = modes.lock().unwrap_or_else(|p| p.into_inner()).get(key).cloned().unwrap_or_default();
                let n = count.fetch_add(1, Ordering::SeqCst) + 1;
                std::thread::sleep(Duration::from_millis(delay));
                if mode == "fail" { Err("x".into()) } else { Ok(format!("{key}#{n}")) }
            }),
            ttl_ms: int(&a["ttlMs"]),
            timeout: Duration::from_millis(int(&a["timeoutMs"]) as u64),
            first_wait: Duration::from_millis(int(&a["firstWaitMs"]) as u64),
            fallback: fallback.map(|f| Arc::new(move |_: &String| f.clone()) as Arc<dyn Fn(&String) -> String + Send + Sync>),
            now: Arc::new(move || now.load(Ordering::SeqCst)),
        }));
        let show = |read: Result<state::StaleRead<String>, String>| match read {
            Ok(r) => json!({ "value": r.value, "stale": r.stale, "ageMs": r.age_ms }),
            Err(e) => json!({ "error": e }),
        };
        let mut out = Vec::new();
        for s in a["steps"].as_array().into_iter().flatten() {
            match text(&s[0]) {
                "clock" => clock.store(int(&s[1]), Ordering::SeqCst),
                "source" => {
                    source.lock().unwrap_or_else(|p| p.into_inner()).insert(text(&s[1]).into(), (text(&s[2]).into(), int(&s[3]) as u64));
                }
                "sleep" => tokio::time::sleep(Duration::from_millis(int(&s[1]) as u64)).await,
                "delete" => cache.delete(&text(&s[1]).to_owned()),
                "loads" => out.push(json!(loads.load(Ordering::SeqCst))),
                "many" => {
                    let readers: Vec<_> = (0..int(&s[2])).map(|_| {
                        let (cache, key) = (cache.clone(), text(&s[1]).to_owned());
                        tokio::spawn(async move { cache.get(&key).await })
                    }).collect();
                    let mut reads = Vec::new();
                    for r in readers {
                        reads.push(match r.await { Ok(read) => show(read), Err(_) => Value::Null });
                    }
                    out.push(json!(reads));
                }
                _ => out.push(show(cache.get(&text(&s[1]).to_owned()).await)),
            }
        }
        out
    });
    runtime.shutdown_background();
    json!(out)
}

/// Stands for the git watcher and the protected-data rule of other cards.
#[derive(Default)]
struct WatchHost {
    home: String,
    frames: std::sync::Mutex<Vec<String>>,
}

impl ports::ProjectWatchHost for WatchHost {
    fn reaches_protected_app_data(&self, path: &str) -> bool {
        !self.home.is_empty() && Path::new(&self.home).join("Library").starts_with(path)
    }
    fn invalidate_git_cache(&self, _path: &str) -> u64 {
        1
    }
    fn set_git_status_watcher(&self, _path: &str, _active: bool) {}
    fn refresh_git_status(&self, _path: &str, _generation: u64) {}
    fn broadcast(&self, frame: Value) {
        if frame["type"] == "files:changed" {
            self.frames.lock().unwrap_or_else(|p| p.into_inner()).push(text(&frame["projectPath"]).into());
        }
    }
}

fn watchers(a: &Value) -> Value {
    let host = std::sync::Arc::new(WatchHost { home: text(&a["home"]).into(), ..Default::default() });
    let watchers = watcher::ProjectWatchers::new(host.clone(), |_, _| {});
    let pause = |ms| std::thread::sleep(std::time::Duration::from_millis(ms));
    let mut out = Vec::new();
    for s in a["steps"].as_array().into_iter().flatten() {
        let target = text(&s[1]);
        match text(&s[0]) {
            "watch" => watchers.watch(target),
            "unwatch" => watchers.unwatch(target),
            "remove" => { let _ = std::fs::remove_dir_all(target); }
            "setError" => watchers.set_error_for_tests(target, text(&s[2]), text(&s[3])),
            "lastError" => out.push(match watchers.last_error() {
                Some(mut e) if s[1] == json!("path") => e["projectPath"].take(),
                other => json!(other),
            }),
            "paths" => out.push(json!(watchers.watched_paths())),
            "write" => {
                let before = host.frames.lock().unwrap_or_else(|p| p.into_inner()).len();
                let _ = std::fs::write(target, "x");
                let expected = s[2] == json!(true);
                for _ in 0..100 {
                    pause(50);
                    if expected && host.frames.lock().unwrap_or_else(|p| p.into_inner()).len() > before { break; }
                    if !expected { pause(600); break; }
                }
                pause(400);
                let mut seen: Vec<String> = host.frames.lock().unwrap_or_else(|p| p.into_inner())[before..].to_vec();
                seen.sort();
                seen.dedup();
                out.push(json!(seen));
            }
            _ => {}
        }
    }
    for path in watchers.watched_paths() {
        watchers.unwatch(&path);
    }
    json!(out)
}

/// The dev reload over a real folder: after each step, the revs broadcast and the current one.
fn bundle_watch(a: &Value) -> Value {
    let sent: std::sync::Arc<std::sync::Mutex<Vec<String>>> = Default::default();
    let seen = sent.clone();
    let mut watch = bundle::watch_bundle(path(&a["publicDir"]), &path(&a["stateDir"]), std::time::Duration::from_millis(200), move |frame| {
        seen.lock().unwrap_or_else(|p| p.into_inner()).push(format!("{} {}", text(&frame["type"]), text(&frame["rev"])));
    });
    let mut out = vec![json!({ "rev": watch.as_ref().and_then(|w| w.rev()) })];
    for s in a["steps"].as_array().into_iter().flatten() {
        match text(&s[0]) {
            "write" => { let _ = std::fs::write(path(&a["publicDir"]).join(text(&s[1])), text(&s[2])); }
            "stop" => watch = None,
            _ => {
                std::thread::sleep(std::time::Duration::from_millis(int(&s[1]) as u64));
                out.push(json!({ "sent": *sent.lock().unwrap_or_else(|p| p.into_inner()), "rev": watch.as_ref().and_then(|w| w.rev()) }));
            }
        }
    }
    json!(out)
}

fn rename_json(r: &ports::KeyRename) -> Value {
    json!({ "from": r.from, "to": r.to })
}

fn run(op: &str, a: &Value) -> Result<Value, String> {
    Ok(match op {
        "keepCount" => json!(backups::backup_keep_count(a["raw"].as_str())),
        "expired" => {
            let entries: Vec<backups::BackupEntry> = a["entries"].as_array().into_iter().flatten().map(|e| backups::BackupEntry { id: text(&e["id"]).into(), name: text(&e["name"]).into() }).collect();
            let f = if a["restart"] == json!(true) { backups::expired_restart_copies } else { backups::expired_backup_entries };
            json!(f(&entries, num(&a["keep"]), int(&a["now"]), a["minAge"].as_f64()))
        }
        "prune" => {
            let (home, now, dry, keep) = (path(&a["home"]), int(&a["now"]), a["dry"] == json!(true), a["keep"].as_str());
            json!(match text(&a["kind"]) {
                "backups" => backups::prune_old_backups(&home, keep, now, dry).map_err(err)?,
                "restart" => backups::prune_restart_copies(&path(&a["dir"]), &home, keep, now, dry).map_err(err)?,
                _ => backups::purge_trash(&home, now, dry).map_err(err)?,
            })
        }
        "logDays" => json!(retention::log_retention_days(a["raw"].as_str())),
        "mediaDays" => json!(retention::media_retention_days(a["raw"].as_str())),
        "expiredFiles" => {
            let files: Vec<retention::FileStat> = a["files"].as_array().into_iter().flatten().map(|f| retention::FileStat { id: text(&f["id"]).into(), mtime_ms: num(&f["mtimeMs"]) }).collect();
            let f = if a["media"] == json!(true) { retention::expired_media_files } else { retention::expired_log_files };
            json!(f(&files, num(&a["now"]), num(&a["days"])))
        }
        "mtimes" => json!(retention::file_mtimes(&strings(&a["paths"])).map_err(err)?.iter().map(|f| json!({ "id": f.id, "mtimeMs": f.mtime_ms })).collect::<Vec<_>>()),
        "stateFile" => json!(state::read_json_state_file(&path(&a["file"]), "test", int(&a["now"]))),
        "trashDir" => json!(trash::home_trash_dir(text(&a["platform"]), a["home"].as_str(), a["xdg"].as_str())),
        "trashName" => {
            let taken: HashSet<PathBuf> = strings(&a["taken"]).iter().map(|n| Path::new("/t").join(n)).collect();
            json!(trash::unique_trash_name(Path::new("/t"), text(&a["name"]), |p| taken.contains(p)))
        }
        "toTrashDir" => json!(trash::move_to_trash_dir(&path(&a["path"]), &path(&a["root"]), a["xdg"] == json!(true))),
        "toTrash" => json!(trash::move_to_trash(&path(&a["path"]), false)),
        "normalizeRule" => serde_json::to_value(media_cleanup::normalize_rule(&a["raw"])).map_err(err)?,
        "planCleanup" => {
            let entries: Vec<media_cleanup::InventoryEntry> = a["entries"].as_array().into_iter().flatten().map(|e| media_cleanup::InventoryEntry {
                path: text(&e["path"]).into(),
                size: e["size"].as_u64().unwrap_or(0),
                mtime_ms: num(&e["mtimeMs"]),
                is_dir: e["isDir"] == json!(true),
            }).collect();
            let set = |v: &Value| strings(v).into_iter().collect::<HashSet<_>>();
            let ctx = media_cleanup::KeepContext {
                person_paths: set(&a["ctx"]["personPaths"]),
                live_paths: set(&a["ctx"]["livePaths"]),
                upload_dirs: strings(&a["ctx"]["uploadDirs"]),
                live_dirs: strings(&a["ctx"]["liveDirs"]),
            };
            let hashes: HashMap<String, String> = from(&a["hashes"])?;
            let rule = media_cleanup::normalize_rule(&a["rule"]);
            json!(media_cleanup::plan_cleanup(&entries, &ctx, &rule, num(&a["now"]), |p| hashes.get(p).cloned()))
        }
        "inventory" => json!(media_cleanup::inventory_media(&path(&a["root"])).iter().map(|e| {
            let mut out = json!({ "path": e.path, "size": e.size, "mtimeMs": e.mtime_ms });
            if e.is_dir { out["isDir"] = json!(true); }
            out
        }).collect::<Vec<_>>()),
        "sha1" => json!(media_cleanup::sha1_of_file(text(&a["path"]))),
        "mediaRound" => {
            let paths = media_cleanup::MediaCleanupPaths { media_dir: path(&a["mediaDir"]), uploads_dir: path(&a["uploadsDir"]), data_dir: path(&a["dataDir"]) };
            let db = Connection::open(path(&a["db"])).map_err(err)?;
            let root = path(&a["trashRoot"]);
            let report = media_cleanup::run_media_cleanup(&db, &paths, int(&a["now"]), |p| trash::move_to_trash_dir(p, &root, true).ok)?;
            json!({ "report": report, "log": media_cleanup::read_cleanup_log(&media_cleanup::cleanup_log_file(&paths.data_dir)) })
        }
        "tempNormalize" => serde_json::to_value(temp_hygiene::normalize_rule(&a["raw"])).map_err(err)?,
        "tempFolders" => json!(temp_hygiene::folders(&path(&a["dataDir"]), text(&a["tmp"]))),
        "tempRun" => {
            let rule = temp_hygiene::normalize_rule(&a["rule"]);
            let open = strings(&a["open"]);
            json!(temp_hygiene::run(&rule, num(&a["now"]), |p| open.iter().any(|o| Path::new(o) == p), |p| std::fs::remove_dir_all(p)))
        }
        "ignoredPaths" => json!(own_ignored::ignored_paths(text(&a["porcelain"]))),
        "precious" => json!([own_ignored::is_precious(text(&a["path"])), own_ignored::is_disposable(text(&a["path"]))]),
        "ownIgnored" => {
            let main = a["main"].as_str().map(PathBuf::from);
            let found = own_ignored::find_own_ignored_file(&path(&a["worktree"]), main.as_deref());
            let reason = own_ignored::own_ignored_reason(&found);
            let result = match found {
                own_ignored::OwnIgnored::Unreadable => json!({ "ok": false }),
                own_ignored::OwnIgnored::Found(p) => json!({ "ok": true, "path": p }),
            };
            json!({ "result": result, "reason": reason })
        }
        "firstOwn" => {
            let main = a["main"].as_str().map(PathBuf::from);
            json!(own_ignored::first_own_ignored(&strings(&a["paths"]), &path(&a["worktree"]), main.as_deref()))
        }
        "logBuffer" => {
            let mut buf = log_buffer::LogBuffer::default();
            let mut out = Vec::new();
            for step in a["steps"].as_array().into_iter().flatten() {
                match text(&step[0]) {
                    "append" => log_buffer::append(&mut buf, text(&step[1]), int(&step[2]) as usize, step[3] == json!(true)),
                    "flush" => log_buffer::flush(&mut buf),
                    _ => out.push(json!(log_buffer::slice_from_cursor(&buf, int(&step[1]) as usize))),
                }
                out.push(json!(buf));
            }
            json!(out)
        }
        "saving" => {
            let budgets = saving::Budgets::default();
            let file = path(&a["file"]);
            let doc = budgets.read(&file);
            json!({
                "until": saving::saving_until(doc.as_ref(), int(&a["now"])),
                "verdict": saving::saving_verdict(a["folder"].as_str(), int(&a["now"]), doc.as_ref()),
                "match": saving::match_project(a["folder"].as_str(), doc.as_ref()).map(|m| m.0),
            })
        }
        "isoDate" => json!(saving::parse_iso(text(&a["text"]))),
        "confirm" => json!(saving::is_confirm_word(a["text"].as_str())),
        "budgetsFile" => json!(saving::budgets_file(a["override"].as_str(), &path(&a["home"]))),
        "vacuum" => {
            let db = Connection::open(path(&a["db"])).map_err(err)?;
            let mut limits = database::VacuumLimits::default();
            if let Some(v) = a["stepPages"].as_i64() { limits.step_pages = v; }
            if let Some(v) = a["maxPages"].as_i64() { limits.max_pages = v; }
            let busy_after = a["busyAfter"].as_i64();
            let calls = Cell::new(0i64);
            let clock = Cell::new(0.0f64);
            let tick = num(&a["stepMs"]);
            let said = RefCell::new(Vec::new());
            let outcome = database::run_incremental_vacuum(
                |step| database::vacuum_step(&db, step),
                &limits,
                num(&a["load"]),
                || { calls.set(calls.get() + 1); busy_after.filter(|n| calls.get() > *n).map(|_| "a turn".to_owned()) },
                || { clock.set(clock.get() + tick); clock.get() },
                |line| said.borrow_mut().push(line.to_owned()),
            )
            .map_err(err)?;
            let mut out = serde_json::to_value(outcome).map_err(err)?;
            if let Some(map) = out.as_object_mut() {
                if let Some(v) = map.remove("stopped_by") { map.insert("stoppedBy".into(), v); }
            }
            json!({ "outcome": out, "logs": *said.borrow() })
        }
        "slowSql" => {
            let mut slow = database::SlowSql::new(database::SLOW_SQL_MS);
            json!(a["calls"].as_array().into_iter().flatten().filter_map(|c| slow.observe(text(&c["sql"]), text(&c["method"]), num(&c["ms"]), c["rows"].as_u64().map(|n| n as usize), num(&c["end"]))).collect::<Vec<_>>())
        }
        "replica" => json!(replica::judge(&from::<replica::Reading>(&a["reading"])?, a["maxLag"].as_f64().unwrap_or(replica::DEFAULT_MAX_WAL_LAG_MS))),
        "lagLine" => json!(loop_health::loop_lag_line(int(&a["now"]), num(&a["lagMs"]), num(&a["thresholdMs"]), &from(&a["sample"])?, &from(&a["previous"])?)),
        "profileLine" => json!(loop_health::stall_profile_line(&from::<Vec<loop_health::StallTrace>>(&a["traces"])?, text(&a["root"]), int(&a["topN"]) as usize)),
        "censusLine" => json!(loop_health::heap_census_line(int(&a["now"]), num(&a["stepMB"]), num(&a["footprintMB"]), &from(&a["stats"])?, int(&a["topTypes"]) as usize)),
        "stepsCrossed" => {
            let done: Vec<f64> = from(&a["done"])?;
            json!(loop_health::steps_crossed(num(&a["footprintMB"]), &done))
        }
        "watchdog" => {
            let mut host = Script {
                now: 0,
                replies: VecDeque::new(),
                pid: int(&a["pid"]),
                alive: a["alive"] == json!(true),
                exit: int(&a["exit"]),
                state: from(&a["state"])?,
                said: Vec::new(),
            };
            let mut codes = Vec::new();
            for tick in a["ticks"].as_array().into_iter().flatten() {
                host.now = int(&tick["now"]);
                host.replies = tick["replies"].as_array().cloned().unwrap_or_default().into();
                codes.push(loop_health::watchdog_tick(&Default::default(), &mut host, tick["dry"] == json!(true)));
            }
            json!({ "codes": codes, "said": host.said })
        }
        "missing" => json!({ "missing": bundle::missing_bundle_assets(&path(&a["dir"])), "reason": bundle::bundle_breakage_reason(&path(&a["dir"])) }),
        "unreachable" => json!(bundle::unreachable_assets(&path(&a["dir"]), &strings(&a["roots"])).map_err(err)?),
        "mismatched" => json!(bundle::mismatched_precompressed_siblings(&path(&a["dir"])).map_err(err)?),
        "probe" => {
            let mut probe = bundle::BundleProbe::new(PathBuf::from("/pub"), int(&a["repeatMs"]), int(&a["start"]));
            let steps: Vec<Value> = a["steps"].as_array().into_iter().flatten().map(|s| {
                let line = probe.check(s["reason"].as_str().map(str::to_owned), int(&s["at"]));
                json!({ "line": line, "state": probe.state() })
            }).collect();
            json!(steps)
        }
        "bundleRev" => json!(bundle::read_bundle_rev(&path(&a["dir"]))),
        "stamp" => json!(bundle::stamp_bundle_rev(text(&a["html"]), text(&a["rev"]))),
        "helper" => json!(keep_awake::helper_command(text(&a["platform"]), int(&a["pid"]) as u32)),
        "keepAwake" => {
            let started = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let alive = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
            let (count, up) = (started.clone(), alive.clone());
            let mut awake = keep_awake::KeepAwake::new(
                keep_awake::helper_command(a["platform"].as_str().unwrap_or("linux"), 7),
                Box::new(move |_| {
                    count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    up.store(true, std::sync::atomic::Ordering::SeqCst);
                    Some(Box::new(Fake(up.clone())) as Box<dyn keep_awake::Helper>)
                }),
            );
            json!(a["steps"].as_array().into_iter().flatten().map(|s| {
                if s["die"] == json!(true) { alive.store(false, std::sync::atomic::Ordering::SeqCst); }
                let line = if s["release"] == json!(true) {
                    awake.release()
                } else {
                    awake.tick(s["enabled"] == json!(true), s["dueSoon"] == json!(true), || {
                        if s["working"].is_null() { Err("boom".into()) } else { Ok(s["working"] == json!(true)) }
                    })
                };
                json!({ "line": line, "held": awake.held(), "started": started.load(std::sync::atomic::Ordering::SeqCst) })
            }).collect::<Vec<_>>())
        }
        "manifest" => {
            let mut repo = Repo { manifest: a.clone(), said: Vec::new() };
            let committed = manifest_order::repair_manifest_order(&mut repo);
            json!({ "committed": committed, "said": repo.said })
        }
        "snapshot" => {
            let db = Connection::open(path(&a["db"])).map_err(err)?;
            let file = ui_state::snapshot(&db, &path(&a["home"]), int(&a["now"]))?;
            json!({ "name": file.file_name().map(|n| n.to_string_lossy().into_owned()), "text": std::fs::read_to_string(&file).map_err(err)? })
        }
        "repair" => {
            let store = Panes {
                db: Connection::open(path(&a["db"])).map_err(err)?,
                value: a["value"].clone(),
                pairs: a["pairs"].as_array().into_iter().flatten().map(|p| (text(&p["from"]).into(), text(&p["to"]).into())).collect(),
                renames: a["renames"].as_array().into_iter().flatten().map(|p| ports::KeyRename { from: text(&p["from"]).into(), to: text(&p["to"]).into() }).collect(),
            };
            let report = ui_state::repair_canonical_pane_state(&store, int(&a["now"]))?;
            json!({ "renamed": report.renamed.iter().map(rename_json).collect::<Vec<_>>(), "dropped": report.dropped, "pairs": report.pairs.len() })
        }
        "debounce" => {
            let mut d = watcher::Debouncer::new(watcher::SETTLE_MS, watcher::DEBOUNCE_MS);
            let mut fired = Vec::new();
            let mut generation = 0;
            let events: Vec<u64> = from(&a["events"])?;
            let drain = |d: &mut watcher::Debouncer, until: u64, fired: &mut Vec<Value>| {
                while let Some(due) = d.next_due().filter(|due| *due <= until) {
                    for g in d.fire(due) {
                        fired.push(json!([due, g]));
                    }
                }
            };
            for at in events {
                drain(&mut d, at, &mut fired);
                generation += 1;
                d.change(at, generation);
            }
            drain(&mut d, u64::MAX, &mut fired);
            json!(fired)
        }
        "noisy" => json!(watcher::is_noisy(text(&a["path"]))),
        "openVerdict" => json!(temp_hygiene::open_verdict(a["code"].as_i64().map(|c| c as i32), a["timedOut"] == json!(true), text(&a["stdout"]))),
        "applyCleanup" => {
            let root = path(&a["trashRoot"]);
            let verdicts: Vec<media_cleanup::Verdict> = a["verdicts"].as_array().into_iter().flatten().map(|v| media_cleanup::Verdict {
                path: text(&v["path"]).into(),
                size: v["size"].as_u64().unwrap_or(0),
                reason: "old-proof",
                is_dir: false,
            }).collect();
            json!(media_cleanup::apply_cleanup(&verdicts, &path(&a["root"]), &path(&a["logFile"]), |p| trash::move_to_trash_dir(p, &root, true).ok, int(&a["now"])).map_err(err)?)
        }
        "savingCached" => {
            let file = path(&a["file"]);
            BUDGETS.with(|b| {
                let doc = b.read(&file);
                json!({ "until": saving::saving_until(doc.as_ref(), int(&a["now"])), "verdict": saving::saving_verdict(a["folder"].as_str(), int(&a["now"]), doc.as_ref()) })
            })
        }
        "touchReload" => {
            state::touch_reload_deferred(&path(&a["home"]));
            Value::Null
        }
        "clearReload" => {
            state::clear_reload_deferred(&path(&a["home"]));
            Value::Null
        }
        "sampler" => {
            let mut sampler = loop_health::LagSampler::new(int(&a["start"]), int(&a["tickMs"]), num(&a["thresholdMs"]));
            let mut lines = Vec::new();
            for t in a["ticks"].as_array().into_iter().flatten() {
                let traces: Vec<loop_health::StallTrace> = from(&t["traces"])?;
                if let Some(stall) = sampler.tick(int(&t["at"]), from(&t["sample"])?, &traces, text(&a["root"])) {
                    lines.push(stall.line);
                    lines.extend(stall.profile);
                }
            }
            json!(lines)
        }
        "census" => {
            let mut done = Vec::new();
            let lines: Vec<String> = a["ticks"].as_array().into_iter().flatten().filter_map(|t| {
                loop_health::heap_census_tick(&mut done, t["footprint"].as_f64(), int(&t["at"]), || {
                    if t["broken"] == json!(true) { Err("no heap".into()) } else { serde_json::from_value(a["stats"].clone()).map_err(|e| e.to_string()) }
                })
            }).collect();
            json!(lines)
        }
        "treeCache" => tree_cache(a),
        "stale" => stale(a),
        "watcher" => watchers(a),
        "bundleWatch" => bundle_watch(a),
        _ => return Err(format!("no op {op}")),
    })
}

fn main() {
    let stdout = std::io::stdout();
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let Ok(request) = serde_json::from_str::<Value>(&line) else { break };
        let reply = match run(text(&request["op"]), &request["args"]) {
            Ok(value) => json!({ "ok": value }),
            Err(error) => json!({ "err": error }),
        };
        let mut out = stdout.lock();
        if writeln!(out, "{reply}").and_then(|_| out.flush()).is_err() {
            break;
        }
    }
}
