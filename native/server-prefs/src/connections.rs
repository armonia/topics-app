//! `server/services/connections-registry.ts`, `connection-requests.ts` and the
//! rows of `server/routes/connections.ts`. Commands and states only, never a
//! secret. Rows are kept as the objects the file holds, so a field this code
//! does not know survives a rewrite.

use std::future::Future;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde_json::{json, Map, Value};

use crate::js;

pub type Row = Map<String, Value>;

pub const ROUND_MS: u64 = 15 * 60 * 1000;
pub const FIRST_ROUND_MS: u64 = 30_000;
const EARLY_RENEW_MS: i64 = 24 * 60 * 60 * 1000;
const MAX_RENEW_AGE_MS: i64 = 24 * 60 * 60 * 1000;
const COMMAND_TIMEOUT: Duration = Duration::from_secs(60);
const KINDS: [&str; 3] = ["browser-session", "cli-token", "oauth"];

/// One writer of the two files at a time: a read, a change and a write are one step.
static FILES: Mutex<()> = Mutex::new(());

pub const CONNECTIONS_FILE: &str = "connections.json";
pub const REQUESTS_FILE: &str = "connection-requests.json";

/// No file, a file that does not parse and a value that is not a list are all empty.
fn load(path: &Path) -> Vec<Row> {
    let Ok(text) = std::fs::read_to_string(path) else { return Vec::new() };
    match serde_json::from_str(&text) {
        Ok(Value::Array(items)) => items.into_iter().filter_map(|item| match item { Value::Object(map) => Some(map), _ => None }).collect(),
        _ => Vec::new(),
    }
}

/// `writeFileAtomic` with mode 0600.
fn save(path: &Path, rows: &[Row]) -> std::io::Result<()> {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    if let Some(folder) = path.parent() {
        std::fs::create_dir_all(folder)?;
    }
    let mut temp = path.as_os_str().to_owned();
    temp.push(format!(".tmp.{}.{}.{}", std::process::id(), js::now_ms(), SEQ.fetch_add(1, Ordering::Relaxed)));
    let text = serde_json::to_string_pretty(rows)?;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let written = options.open(&temp).and_then(|mut file| std::io::Write::write_all(&mut file, text.as_bytes())).and_then(|()| std::fs::rename(&temp, path));
    if written.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    written
}

fn change<T>(path: &Path, edit: impl FnOnce(&mut Vec<Row>) -> (T, bool)) -> std::io::Result<T> {
    let _one = FILES.lock().unwrap_or_else(|p| p.into_inner());
    let mut rows = load(path);
    let (out, dirty) = edit(&mut rows);
    if dirty {
        save(path, &rows)?;
    }
    Ok(out)
}

/// A row as the client reads it: no argv, only state.
pub fn public(row: &Row) -> Value {
    let mut out = row.clone();
    out.shift_remove("checkCommand");
    out.shift_remove("renewCommand");
    Value::Object(out)
}

fn text<'a>(row: &'a Row, key: &str) -> &'a str {
    row.get(key).and_then(Value::as_str).unwrap_or("")
}

/// The front's reading: `None` leaves to Bun a file this may not read as it does.
fn rows_front(path: &Path) -> Option<Vec<Row>> {
    let text = match std::fs::read(path) {
        Ok(bytes) => String::from_utf8(bytes).ok()?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Some(Vec::new()),
        Err(_) => return None,
    };
    match serde_json::from_str(&text).ok()? {
        Value::Array(items) => items.into_iter().map(|item| match item { Value::Object(map) => Some(map), _ => None }).collect(),
        _ => Some(Vec::new()),
    }
}

pub fn list_front(data_dir: &Path) -> Option<Value> {
    let connections = rows_front(&data_dir.join(CONNECTIONS_FILE))?;
    Some(json!({ "connections": connections.iter().map(public).collect::<Vec<_>>() }))
}

pub fn pending_requests_front(data_dir: &Path) -> Option<Value> {
    let mut requests = rows_front(&data_dir.join(REQUESTS_FILE))?;
    requests.retain(|r| text(r, "status") == "pending");
    Some(json!({ "requests": requests }))
}

pub fn list(data_dir: &Path) -> Value {
    json!({ "connections": load(&data_dir.join(CONNECTIONS_FILE)).iter().map(public).collect::<Vec<_>>() })
}

pub fn pending_requests(data_dir: &Path) -> Value {
    let mut requests = load(&data_dir.join(REQUESTS_FILE));
    requests.retain(|r| text(r, "status") == "pending");
    json!({ "requests": requests })
}

fn argv(value: Option<&Value>) -> Option<&Value> {
    let items = value?.as_array()?;
    (!items.is_empty() && items.iter().all(|x| x.as_str().is_some_and(|s| !s.is_empty()))).then_some(value?)
}

/// `newConnection`: `None` when the body is not a usable row.
pub fn new_row(body: &Value, id: &str) -> Option<Row> {
    let name = body.get("name")?.as_str().map(js::trim).filter(|n| !n.is_empty())?;
    let (check, renew) = (argv(body.get("checkCommand"))?, argv(body.get("renewCommand"))?);
    let kind = body.get("kind").and_then(Value::as_str).filter(|k| KINDS.contains(k)).unwrap_or("cli-token");
    let used_by = body.get("usedBy").and_then(Value::as_str).unwrap_or("");
    let Value::Object(mut row) = json!({
        "id": id, "name": name, "kind": kind, "checkCommand": check, "renewCommand": renew, "usedBy": used_by,
        "status": "unknown", "expiresAt": null, "lastCheckAt": null, "lastRenewAt": null, "failedRounds": 0,
    }) else {
        return None;
    };
    let filled = |key: &str| body.get(key).and_then(Value::as_str).map(js::trim).filter(|v| !v.is_empty());
    if kind == "browser-session" {
        if let Some(site) = filled("site") {
            row.insert("site".into(), site.to_lowercase().into());
        }
    }
    if let Some(account) = filled("account") {
        row.insert("account".into(), account.into());
    }
    Some(row)
}

pub fn add(data_dir: &Path, row: Row) -> std::io::Result<()> {
    change(&data_dir.join(CONNECTIONS_FILE), |rows| {
        rows.push(row);
        ((), true)
    })
}

pub fn find(data_dir: &Path, id: &str) -> Option<Row> {
    load(&data_dir.join(CONNECTIONS_FILE)).into_iter().find(|r| text(r, "id") == id)
}

pub fn remove(data_dir: &Path, id: &str) -> std::io::Result<bool> {
    change(&data_dir.join(CONNECTIONS_FILE), |rows| {
        let before = rows.len();
        rows.retain(|r| text(r, "id") != id);
        let gone = rows.len() != before;
        (gone, gone)
    })
}

/// Re-reads and replaces by id, so a row added or removed meanwhile is kept.
fn merge(data_dir: &Path, done: &[Row]) -> std::io::Result<()> {
    change(&data_dir.join(CONNECTIONS_FILE), |rows| {
        for row in rows.iter_mut() {
            if let Some(next) = done.iter().find(|d| d.get("id") == row.get("id")) {
                *row = next.clone();
            }
        }
        ((), true)
    })
}

pub struct RunResult {
    pub code: i32,
    pub stdout: String,
}

/// Runs one argv. Tests pass their own.
pub trait Runner: Sync {
    fn run(&self, argv: Vec<String>) -> impl Future<Output = RunResult> + Send;
}

/// `defaultRunner`: no shell, no input, stderr dropped, the whole process group
/// killed after a minute.
pub struct Spawn;

impl Runner for Spawn {
    async fn run(&self, argv: Vec<String>) -> RunResult {
        let failed = RunResult { code: 1, stdout: String::new() };
        let Some((program, rest)) = argv.split_first() else { return failed };
        let mut command = tokio::process::Command::new(program);
        command.args(rest).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null()).kill_on_drop(true);
        #[cfg(unix)]
        command.process_group(0);
        let Ok(mut child) = command.spawn() else { return failed };
        let group = child.id();
        let Some(mut out) = child.stdout.take() else { return failed };
        let finish = async {
            let mut bytes = Vec::new();
            tokio::io::AsyncReadExt::read_to_end(&mut out, &mut bytes).await.ok()?;
            let status = child.wait().await.ok()?;
            Some(RunResult { code: status.code().unwrap_or(1), stdout: String::from_utf8_lossy(&bytes).into_owned() })
        };
        match tokio::time::timeout(COMMAND_TIMEOUT, finish).await {
            Ok(done) => done.unwrap_or(failed),
            Err(_) => {
                #[cfg(unix)]
                if let Some(pid) = group.and_then(|id| i32::try_from(id).ok()) {
                    // SAFETY: a signal to the group this child leads; no memory is involved.
                    unsafe { libc::kill(-pid, libc::SIGKILL) };
                }
                #[cfg(not(unix))]
                let _ = group;
                failed
            }
        }
    }
}

/// `Date.parse` for the shapes a check writes: RFC 3339, a bare date, or a
/// date and time without a zone (read as UTC).
fn parse_date(text: &str) -> Option<i64> {
    if let Ok(at) = chrono::DateTime::parse_from_rfc3339(text) {
        return Some(at.timestamp_millis());
    }
    if let Ok(at) = chrono::NaiveDateTime::parse_from_str(text, "%Y-%m-%dT%H:%M:%S%.f") {
        return Some(at.and_utc().timestamp_millis());
    }
    chrono::NaiveDate::parse_from_str(text, "%Y-%m-%d").ok().and_then(|d| d.and_hms_opt(0, 0, 0)).map(|d| d.and_utc().timestamp_millis())
}

fn command(row: &Row, key: &str) -> Vec<String> {
    row.get(key).and_then(Value::as_array).map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default()
}

/// `None`: the check failed. `Some(expiresAt)`: the access is good.
async fn check(run: &impl Runner, row: &Row) -> Option<Option<String>> {
    let result = run.run(command(row, "checkCommand")).await;
    if result.code != 0 {
        return None;
    }
    let last = js::trim(&result.stdout).rsplit('\n').next().unwrap_or("");
    let at = serde_json::from_str::<Value>(last).ok().and_then(|v| v.get("expiresAt")?.as_str().map(str::to_string));
    Some(at.filter(|a| parse_date(a).is_some()))
}

/// One row through the rules: check, renew at most once, check again.
pub async fn process(row: &Row, run: &impl Runner, now: i64, force_renew: bool) -> Row {
    let stamp = js::iso(now as f64).unwrap_or_default();
    let mut next = row.clone();
    next.insert("lastCheckAt".into(), stamp.as_str().into());
    let first = check(run, row).await;
    let good = |next: &mut Row, expires: Option<String>| {
        next.insert("status".into(), if expires.is_some() { "expiring" } else { "valid" }.into());
        next.insert("expiresAt".into(), expires.map_or(Value::Null, Value::from));
        next.insert("failedRounds".into(), 0.into());
    };
    if let Some(expires) = &first {
        let renewed_ago = row.get("lastRenewAt").and_then(Value::as_str).filter(|s| !s.is_empty()).map(|at| parse_date(at).map_or(i64::MIN, |at| now - at));
        let expires_soon = expires.as_deref().and_then(parse_date).is_some_and(|at| at - now < EARLY_RENEW_MS);
        if !(force_renew || expires_soon || renewed_ago.is_none_or(|ago| ago >= MAX_RENEW_AGE_MS)) {
            good(&mut next, expires.clone());
            return next;
        }
    }
    if run.run(command(row, "renewCommand")).await.code == 0 {
        next.insert("lastRenewAt".into(), stamp.as_str().into());
    }
    match check(run, row).await {
        Some(expires) => good(&mut next, expires),
        None => {
            let failed = row.get("failedRounds").and_then(Value::as_i64).unwrap_or(0) + 1;
            next.insert("status".into(), if failed >= 2 { "needs-person" } else { "expired" }.into());
            next.insert("expiresAt".into(), Value::Null);
            next.insert("failedRounds".into(), failed.into());
        }
    }
    next
}

fn usable(row: &Row) -> bool {
    matches!(text(row, "status"), "valid" | "expiring")
}

/// The push to the person that opens with a request.
pub struct RequestPush {
    pub title: String,
    pub body: String,
    pub tag: String,
    pub url: String,
}

fn push_of(request: &Row) -> RequestPush {
    let service = text(request, "service");
    let account = text(request, "account");
    let who = if account.is_empty() { service.to_string() } else { format!("{service} ({account})") };
    RequestPush {
        // allow-italian: push text, product default language
        title: format!("{who}: serve la tua conferma"),
        body: format!("L'accesso a {who} non si rinnova da solo. Approva per riprovare il rinnovo o rifiuta."),
        tag: format!("connection-request:{}", text(request, "connectionId")),
        url: "/?home=connections".into(),
    }
}

/// One pending request per connection. `Some`: it was opened now.
pub fn open_request(data_dir: &Path, row: &Row, id: &str, now: i64) -> std::io::Result<Option<RequestPush>> {
    change(&data_dir.join(REQUESTS_FILE), |requests| {
        if requests.iter().any(|r| r.get("connectionId") == row.get("id") && text(r, "status") == "pending") {
            return (None, false);
        }
        let account = row.get("account").and_then(Value::as_str).map(js::trim).filter(|a| !a.is_empty());
        let Value::Object(request) = json!({
            "id": id, "connectionId": row.get("id"), "service": row.get("name"), "account": account,
            "status": "pending", "createdAt": js::iso(now as f64), "resolvedAt": null,
        }) else {
            return (None, false);
        };
        let push = push_of(&request);
        requests.push(request);
        (Some(push), true)
    })
}

/// Closes the pending requests `matching` picks; the last one closed.
fn close(data_dir: &Path, matching: impl Fn(&Row) -> bool, status: &str, now: i64) -> std::io::Result<Option<Row>> {
    change(&data_dir.join(REQUESTS_FILE), |requests| {
        let mut closed = None;
        for request in requests.iter_mut() {
            if text(request, "status") == "pending" && matching(request) {
                request.insert("status".into(), status.into());
                request.insert("resolvedAt".into(), js::iso(now as f64).map_or(Value::Null, Value::from));
                closed = Some(request.clone());
            }
        }
        let dirty = closed.is_some();
        (closed, dirty)
    })
}

pub fn resolve_by_recovery(data_dir: &Path, connection_id: &str, now: i64) -> std::io::Result<()> {
    close(data_dir, |r| text(r, "connectionId") == connection_id, "resolved-by-recovery", now).map(|_| ())
}

/// `POST /api/connections/:id/renew`: `None` when there is no such row.
pub async fn renew(data_dir: &Path, id: &str, run: &impl Runner, now: i64) -> std::io::Result<Option<Row>> {
    let Some(row) = find(data_dir, id) else { return Ok(None) };
    let next = process(&row, run, now, true).await;
    merge(data_dir, std::slice::from_ref(&next))?;
    if usable(&next) {
        resolve_by_recovery(data_dir, id, now)?;
    }
    Ok(Some(next))
}

pub enum Answered {
    /// The request and the connection it was about, the whole row.
    Done { request: Row, connection: Option<Row> },
    Refused(u16, String),
}

/// The person's answer to a request. `approve` renews once; still failing
/// leaves the request pending.
pub async fn answer_request(data_dir: &Path, id: &str, approve: bool, run: &impl Runner, now: i64) -> std::io::Result<Answered> {
    let Some(request) = load(&data_dir.join(REQUESTS_FILE)).into_iter().find(|r| text(r, "id") == id) else {
        return Ok(Answered::Refused(404, "not found".into()));
    };
    if text(&request, "status") != "pending" {
        return Ok(Answered::Refused(409, format!("already {}", text(&request, "status"))));
    }
    let by_id = |r: &Row| text(r, "id") == id;
    let done = |closed: Option<Row>, connection| Answered::Done { request: closed.unwrap_or_else(|| request.clone()), connection };
    if !approve {
        return Ok(done(close(data_dir, by_id, "refused", now)?, None));
    }
    let Some(row) = find(data_dir, text(&request, "connectionId")) else {
        return Ok(done(close(data_dir, by_id, "approved", now)?, None));
    };
    let next = process(&row, run, now, true).await;
    merge(data_dir, std::slice::from_ref(&next))?;
    if !usable(&next) {
        return Ok(Answered::Done { request, connection: Some(next) });
    }
    Ok(done(close(data_dir, by_id, "approved", now)?, Some(next)))
}

/// What a round did that somebody may need to hear.
pub enum Edge {
    NeedsPerson(Row),
    Recovered(Row),
}

/// Walks every row; the edges are where an alert opens or closes.
pub async fn round(data_dir: &Path, run: &impl Runner, now: impl Fn() -> i64) -> std::io::Result<Vec<Edge>> {
    let rows = load(&data_dir.join(CONNECTIONS_FILE));
    let (mut done, mut edges) = (Vec::new(), Vec::new());
    for row in &rows {
        let next = process(row, run, now(), false).await;
        if text(&next, "status") == "needs-person" && text(row, "status") != "needs-person" {
            edges.push(Edge::NeedsPerson(next.clone()));
        }
        if matches!(text(row, "status"), "needs-person" | "expired") && usable(&next) {
            edges.push(Edge::Recovered(next.clone()));
        }
        done.push(next);
    }
    merge(data_dir, &done)?;
    Ok(edges)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Script(Mutex<Vec<i32>>);

    impl Runner for Script {
        async fn run(&self, _argv: Vec<String>) -> RunResult {
            let code = self.0.lock().unwrap().remove(0);
            RunResult { code, stdout: String::new() }
        }
    }

    fn folder(name: &str) -> std::path::PathBuf {
        let at = std::env::temp_dir().join(format!("prefs-conn-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&at);
        at
    }

    /// @covers CONN-01
    #[tokio::test]
    async fn two_failing_rounds_call_the_person_once_and_recovery_closes_the_request() {
        let dir = folder("round");
        let row = new_row(&json!({ "name": "svc", "checkCommand": ["c"], "renewCommand": ["r"] }), "id1").unwrap();
        add(&dir, row).unwrap();
        // check, renew, check: all failing, twice.
        let failing = Script(Mutex::new(vec![1; 6]));
        assert!(round(&dir, &failing, || 1_767_000_000_000).await.unwrap().is_empty());
        let edges = round(&dir, &failing, || 1_767_000_100_000).await.unwrap();
        let [Edge::NeedsPerson(row)] = edges.as_slice() else { panic!("one call") };
        assert!(open_request(&dir, row, "q1", 1).unwrap().is_some());
        assert!(open_request(&dir, row, "q2", 2).unwrap().is_none());
        let back = Script(Mutex::new(vec![0; 3]));
        let edges = round(&dir, &back, || 1_767_000_200_000).await.unwrap();
        assert!(matches!(edges.as_slice(), [Edge::Recovered(_)]));
        resolve_by_recovery(&dir, "id1", 3).unwrap();
        assert_eq!(pending_requests(&dir)["requests"], json!([]));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn a_refused_request_cannot_be_answered_again() {
        let dir = folder("answer");
        let row = new_row(&json!({ "name": "svc", "account": " a ", "checkCommand": ["c"], "renewCommand": ["r"] }), "id1").unwrap();
        open_request(&dir, &row, "q1", 1).unwrap();
        let run = Script(Mutex::new(Vec::new()));
        assert!(matches!(answer_request(&dir, "q1", false, &run, 2).await.unwrap(), Answered::Done { connection: None, .. }));
        assert!(matches!(answer_request(&dir, "q1", true, &run, 3).await.unwrap(), Answered::Refused(409, _)));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_command_runs_without_a_shell() {
        let out = Spawn.run(vec!["printf".into(), "%s".into(), "a;b $(x)".into()]).await;
        assert_eq!((out.code, out.stdout.as_str()), (0, "a;b $(x)"));
        assert_eq!(Spawn.run(vec!["/nonexistent-command".into()]).await.code, 1);
    }
}
