//! `lib/lifecycle-losses.ts`: what a restart, a stop or a migration left behind.
//! Read-only: it takes a database and a clock and writes nothing.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;
use topics_server_core::rusqlite::{Connection, OptionalExtension, Result as SqlResult, Row};

use super::jsish;
use super::ports::ResumeRulesPort;

pub const ALIVE_HEARTBEAT_MS: i64 = 2 * 60_000;
/// `LAND_CARRY_PREFIX` of `services/land-carry.ts`.
const LAND_CARRY_PREFIX: &str = "refs/topics/land-carry/";

#[derive(Debug, Clone, Default, Serialize)]
pub struct LossCount {
    pub count: usize,
    pub ids: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Losses {
    pub cut_turns: LossCount,
    pub stuck_cards: LossCount,
    pub outbox: LossCount,
    pub idle_seats: LossCount,
    pub total: usize,
}

#[derive(Debug, Clone, Default)]
pub struct LossOptions<'a> {
    pub stale_min: f64,
    pub local_machine_id: Option<&'a str>,
    pub breakers_file: Option<&'a Path>,
}

fn counted(ids: Vec<String>) -> LossCount {
    LossCount { count: ids.len(), ids }
}

/// SQLite's `datetime('now')` has no zone and is UTC.
pub fn parse_db_time(value: Option<&str>) -> Option<i64> {
    let value = value.filter(|v| !v.is_empty())?;
    let bytes = value.as_bytes();
    let zoned = value.ends_with(['z', 'Z']) || {
        let tail = |n: usize| bytes.len().checked_sub(n).map(|i| &bytes[i..]);
        let digits = |s: &[u8]| s.iter().all(u8::is_ascii_digit);
        let sign = |c: u8| c == b'+' || c == b'-';
        tail(6).is_some_and(|t| sign(t[0]) && digits(&t[1..3]) && t[3] == b':' && digits(&t[4..]))
            || tail(5).is_some_and(|t| sign(t[0]) && digits(&t[1..]))
    };
    if zoned {
        jsish::parse_date(value)
    } else {
        jsish::parse_date(&format!("{}Z", value.replacen(' ', "T", 1)))
    }
}

fn table_exists(db: &Connection, name: &str) -> SqlResult<bool> {
    Ok(db.query_row("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", [name], |_| Ok(())).optional()?.is_some())
}

fn older_than(value: Option<&str>, now: i64, stale_min: f64) -> bool {
    parse_db_time(value).is_some_and(|at| (now - at) as f64 >= stale_min * 60_000.0)
}

fn rows<T>(db: &Connection, sql: &str, params: &[&str], map: impl FnMut(&Row) -> SqlResult<T>) -> SqlResult<Vec<T>> {
    let mut statement = db.prepare(sql)?;
    let out = statement.query_map(topics_server_core::rusqlite::params_from_iter(params), map)?.collect();
    out
}

fn cut_turns_of(db: &Connection, now: i64, opts: &LossOptions, rules: &dyn ResumeRulesPort) -> SqlResult<Vec<String>> {
    let topics: HashMap<String, (String, bool)> = rows(db, "SELECT id, session_key AS sk, archived FROM topics WHERE session_key IS NOT NULL", &[], |r| {
        Ok((r.get::<_, String>(1)?, (r.get::<_, String>(0)?, r.get::<_, Option<i64>>(2)?.unwrap_or(0) != 0)))
    })?
    .into_iter()
    .collect();
    let mut lost = Vec::new();
    for found in rules.last_recent_messages(db, now) {
        // The row the sweep judges: a background notice is not the chat's last word.
        let found_blocks = rules.parse_blocks(&found);
        let previous = if rules.is_background_notice_row(&found_blocks) {
            rules.previous_conversation_row(db, &found).map(|row| (rules.parse_blocks(&row), row))
        } else {
            Some((found_blocks, found))
        };
        let Some((blocks, row)) = previous else { continue };
        if row.role != "assistant" && row.role != "user" {
            continue;
        }
        let Some((topic_id, archived)) = topics.get(&row.session_key) else { continue };
        if *archived || !older_than(Some(&row.timestamp), now, opts.stale_min) {
            continue;
        }
        let verdict = rules.resume_verdict(db, &row, &blocks, topic_id, now);
        if verdict == "resend" || verdict == "unanswered" {
            lost.push(row.session_key.clone());
        }
    }
    Ok(lost)
}

fn stuck_cards_of(db: &Connection, now: i64, opts: &LossOptions) -> SqlResult<Vec<String>> {
    let mut ids: Vec<String> = Vec::new();
    let mut seen = HashSet::new();
    let mut add = |id: String| {
        if seen.insert(id.clone()) {
            ids.push(id);
        }
    };
    let card = |r: &Row| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<String>>(2)?));
    let since = |started: &Option<String>, updated: &Option<String>| started.clone().or_else(|| updated.clone());
    for (id, started, updated) in rows(
        db,
        "SELECT id, in_progress_at, updated_at FROM tasks
      WHERE status = 'in_progress' AND archived = 0 AND dispatch_state = 'starting' AND node_run_open = 0",
        &[],
        card,
    )? {
        if older_than(since(&started, &updated).as_deref(), now, opts.stale_min) {
            add(id);
        }
    }
    if let Some(machine) = opts.local_machine_id.filter(|m| !m.is_empty()) {
        for (id, started, updated) in rows(
            db,
            "SELECT t.id, t.in_progress_at, t.updated_at FROM tasks t
        WHERE t.status = 'in_progress' AND t.archived = 0 AND t.machine_id = ?
          AND t.dispatch_state IN ('queued', 'starting', 'working')
          AND NOT EXISTS (
            SELECT 1 FROM topics p JOIN messages m ON m.session_key = p.session_key
             WHERE p.id = t.assigned_topic_id AND m.partial = 1)",
            &[machine],
            card,
        )? {
            if older_than(since(&started, &updated).as_deref(), now, opts.stale_min) {
                add(id);
            }
        }
    }
    for (id, _, updated) in rows(
        db,
        "SELECT id, in_progress_at, updated_at FROM tasks
      WHERE status IN ('done', 'review') AND archived = 0 AND dispatch_state = 'working'",
        &[],
        card,
    )? {
        if older_than(updated.as_deref(), now, opts.stale_min) {
            add(id);
        }
    }
    Ok(ids)
}

fn outbox_of(db: &Connection, now: i64, opts: &LossOptions) -> SqlResult<Vec<String>> {
    let mut ids = Vec::new();
    if table_exists(db, "pending_deliveries")? {
        for (task, created) in rows(db, "SELECT task_id, created_at FROM pending_deliveries", &[], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
        })? {
            if older_than(created.as_deref(), now, opts.stale_min) {
                ids.push(format!("pending:{task}"));
            }
        }
    }
    if table_exists(db, "deliveries")? {
        // `unknown` only: cut by a restart and nobody will retry it.
        for (key, created, updated) in rows(db, "SELECT key, created_at, updated_at FROM deliveries WHERE state = 'unknown'", &[], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<String>>(2)?))
        })? {
            if older_than(updated.or(created).as_deref(), now, opts.stale_min) {
                ids.push(format!("delivery:{key}"));
            }
        }
    }
    Ok(ids)
}

struct Machine {
    id: String,
    slots: Option<i64>,
    last_heartbeat_at: Option<String>,
    base_url: Option<String>,
}

/// Machine ids with a breaker window still open, from the breakers file.
fn open_breakers(file: Option<&Path>, now: i64, machines: &[Machine], rules: &dyn ResumeRulesPort) -> HashSet<String> {
    let mut open = HashSet::new();
    let Some(parsed) = file.and_then(|f| std::fs::read(f).ok()).and_then(|b| serde_json::from_slice::<Value>(&b).ok()) else { return open };
    let entries = |v: &Value| -> BTreeMap<String, Value> {
        match v {
            Value::Object(map) => map.iter().map(|(k, v)| (k.clone(), v.clone())).collect(),
            Value::Array(list) => list.iter().enumerate().map(|(i, v)| (i.to_string(), v.clone())).collect(),
            _ => BTreeMap::new(),
        }
    };
    for (name, section) in entries(&parsed) {
        for (machine, state) in entries(&section) {
            let Some(until) = state["openUntil"].as_f64() else { continue };
            if until <= now as f64 {
                continue;
            }
            if name == "wake" {
                if let Some(row) = machines.iter().find(|m| m.id == machine) {
                    let last_failure = state["lastFailureAt"].as_f64().unwrap_or(0.0) as i64;
                    let beat = row.last_heartbeat_at.as_deref().unwrap_or("");
                    if rules.beat_closes_window(last_failure, row.base_url.as_deref(), beat, now) {
                        continue;
                    }
                }
            }
            open.insert(machine);
        }
    }
    open
}

fn idle_seats_of(db: &Connection, now: i64, opts: &LossOptions, rules: &dyn ResumeRulesPort) -> SqlResult<Vec<String>> {
    let online = rows(db, "SELECT id, slots, last_heartbeat_at, base_url FROM machines WHERE status = 'online'", &[], |r| {
        Ok(Machine { id: r.get(0)?, slots: r.get(1)?, last_heartbeat_at: r.get(2)?, base_url: r.get(3)? })
    })?;
    let breakers = open_breakers(opts.breakers_file, now, &online, rules);
    Ok(online
        .into_iter()
        .filter(|m| {
            parse_db_time(m.last_heartbeat_at.as_deref()).is_some_and(|beat| now - beat <= ALIVE_HEARTBEAT_MS)
                && (m.slots == Some(0) || breakers.contains(&m.id))
        })
        .map(|m| m.id)
        .collect())
}

/// Everything the lifecycle may have lost, read from the database alone.
pub fn count_losses(db: &Connection, now: i64, opts: &LossOptions, rules: &dyn ResumeRulesPort) -> SqlResult<Losses> {
    let cut_turns = counted(cut_turns_of(db, now, opts, rules)?);
    let stuck_cards = counted(stuck_cards_of(db, now, opts)?);
    let outbox = counted(outbox_of(db, now, opts)?);
    let idle_seats = counted(idle_seats_of(db, now, opts, rules)?);
    let total = cut_turns.count + stuck_cards.count + outbox.count + idle_seats.count;
    Ok(Losses { cut_turns, stuck_cards, outbox, idle_seats, total })
}

// ───────────────────────── uncommitted work of a folder ─────────────────────────

const GIT_DEADLINE: Duration = Duration::from_secs(120);

/// `git -C dir args` with a deadline: a git that does not answer is not ok.
fn git(dir: &Path, args: &[&str], input: Option<&str>) -> (bool, String) {
    let spawned = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn();
    let Ok(mut child) = spawned else { return (false, String::new()) };
    if let (Some(mut stdin), Some(input)) = (child.stdin.take(), input) {
        let input = input.to_string();
        std::thread::spawn(move || {
            let _ = stdin.write_all(input.as_bytes());
        });
    }
    let reader = child.stdout.take().map(|mut out| {
        std::thread::spawn(move || {
            let mut bytes = Vec::new();
            let _ = std::io::Read::read_to_end(&mut out, &mut bytes);
            String::from_utf8_lossy(&bytes).into_owned()
        })
    });
    let deadline = Instant::now() + GIT_DEADLINE;
    let ok = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.success(),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(2)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break false;
            }
        }
    };
    (ok, reader.and_then(|r| r.join().ok()).unwrap_or_default())
}

fn lines(text: &str) -> impl Iterator<Item = &str> {
    text.split('\n').filter(|l| !l.is_empty())
}

fn hashes_of(dir: &Path, paths: &[String]) -> Result<HashMap<String, String>, String> {
    let present: Vec<&String> = paths.iter().filter(|p| dir.join(p).exists()).collect();
    let mut hashes = HashMap::new();
    if present.is_empty() {
        return Ok(hashes);
    }
    let input: String = present.iter().map(|p| format!("{p}\n")).collect();
    let (ok, out) = git(dir, &["hash-object", "--stdin-paths"], Some(&input));
    if !ok {
        return Err(format!("git hash-object failed in {}", dir.display()));
    }
    for (path, hash) in present.iter().zip(lines(&out)) {
        hashes.insert((*path).clone(), hash.to_string());
    }
    Ok(hashes)
}

/// path → blob hash of every modified, staged or untracked file not ignored.
pub fn snapshot_uncommitted(dir: &Path) -> Result<BTreeMap<String, String>, String> {
    let (ok, out) = git(dir, &["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], None);
    if !ok {
        return Err(format!("git status failed in {}", dir.display()));
    }
    let paths: Vec<String> = out.split('\0').filter(|e| jsish::len16(e) >= 4).map(|e| e.chars().skip(3).collect()).collect();
    Ok(hashes_of(dir, &paths)?.into_iter().collect())
}

/// The paths of `snapshot` whose content is no longer on disk, in a commit, or
/// in a land-carry ref.
pub fn lost_uncommitted(snapshot: &BTreeMap<String, String>, dir: &Path) -> Result<Vec<String>, String> {
    let paths: Vec<String> = snapshot.keys().cloned().collect();
    let now = hashes_of(dir, &paths)?;
    let mut refs = vec!["HEAD".to_string()];
    for prefix in ["refs/heads", "refs/remotes", "refs/tags", LAND_CARRY_PREFIX.trim_end_matches('/')] {
        let (_, out) = git(dir, &["for-each-ref", "--format=%(refname)", prefix], None);
        refs.extend(lines(&out).map(str::to_string));
    }
    Ok(snapshot
        .iter()
        .filter(|(path, hash)| now.get(*path) != Some(*hash) && !kept_in_commit(dir, &refs, path, hash))
        .map(|(path, _)| path.clone())
        .collect())
}

fn kept_in_commit(dir: &Path, refs: &[String], path: &str, hash: &str) -> bool {
    let mut args = vec!["log", "--format=%H"];
    args.extend(refs.iter().map(String::as_str));
    args.extend(["--", path]);
    let (_, commits) = git(dir, &args, None);
    let found = lines(&commits).any(|commit| {
        let (ok, blob) = git(dir, &["rev-parse", "--verify", "--quiet", &format!("{commit}:{path}")], None);
        ok && jsish::trim(&blob) == hash
    });
    found
}
