//! The macOS Keychain, where Claude Code keeps the live OAuth pair on a Mac.
//! Port of the Keychain half of `auth.ts`: the same service, the same account
//! order, the same in-place update that keeps the CLI's sibling keys, so the
//! host can renew the pair without logging the CLI out.
//!
//! Everything goes through the `security` tool, one short-lived child per
//! lookup with a deadline, never the Security framework: no new dependency and
//! the same behaviour the server's loop has.

use serde_json::Value;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime};

pub const SERVICE: &str = "Claude Code-credentials";
/// `security` exit status for "item not found".
pub const NOT_FOUND: i32 = 44;
const DEADLINE: Duration = Duration::from_secs(5);

/// The pseudo-path that marks a Keychain-sourced credential (`KEYCHAIN_SOURCE`).
pub fn source_path() -> PathBuf {
    PathBuf::from(format!("keychain:{SERVICE}"))
}

pub fn is_source(path: &Path) -> bool {
    path == source_path()
}

/// `keychainEnabled`: macOS only; `TOPICS_CREDENTIALS_KEYCHAIN` 1 or 0 decides, else on outside tests.
pub fn enabled() -> bool {
    if !cfg!(target_os = "macos") {
        return false;
    }
    match std::env::var("TOPICS_CREDENTIALS_KEYCHAIN").as_deref() {
        Ok("1") => true,
        Ok("0") => false,
        _ => std::env::var("NODE_ENV").as_deref() != Ok("test"),
    }
}

/// What one `security` call answered; `status` is `None` when it never ran or timed out.
#[derive(Debug, Clone, Default)]
pub struct Run {
    pub status: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

pub type Runner<'a> = &'a dyn Fn(&[String]) -> Run;

/// The real runner: `security <args>` with a deadline. A tool that does not answer reads as "no item".
pub fn security(args: &[String]) -> Run {
    let spawned = Command::new("security").args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn();
    let Ok(mut child) = spawned else { return Run::default() };
    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break s.code(),
            Ok(None) if start.elapsed() < DEADLINE => std::thread::sleep(Duration::from_millis(10)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                eprintln!("[turn-host {}] [auth] Keychain read skipped: no answer within 5 s", std::process::id());
                return Run::default();
            }
        }
    };
    let mut out = Run { status, ..Run::default() };
    if let Some(mut s) = child.stdout.take() {
        let _ = s.read_to_string(&mut out.stdout);
    }
    if let Some(mut s) = child.stderr.take() {
        let _ = s.read_to_string(&mut out.stderr);
    }
    out
}

/// `loginUser`: USER or LOGNAME, never a placeholder name.
fn login_user() -> String {
    ["USER", "LOGNAME"].iter().find_map(|k| std::env::var(k).ok().filter(|v| !v.is_empty())).unwrap_or_default()
}

/// `-a` values to try, most specific first; `None` is "any account".
fn accounts_to_try(user: &str) -> Vec<Option<String>> {
    if user.is_empty() { vec![None] } else { vec![Some(user.to_string()), None] }
}

fn lookup(account: Option<&str>, with_secret: bool) -> Vec<String> {
    let mut args: Vec<String> = ["find-generic-password", "-s", SERVICE].map(String::from).into();
    if let Some(a) = account {
        args.extend(["-a".to_string(), a.to_string()]);
    }
    if with_secret {
        args.push("-w".into());
    }
    args
}

fn document(run: &Run) -> Option<Value> {
    if run.status != Some(0) || run.stdout.trim().is_empty() {
        return None;
    }
    serde_json::from_str(run.stdout.trim()).ok()
}

/// A kept answer older than this is read again even if the Keychain did not move.
const MAX_AGE: Duration = Duration::from_secs(60 * 60);

/// Identity of the login Keychain database, rewritten whenever an item changes.
/// `None` (nothing is kept) where there is none, or while it is being written.
fn stamp_of(path: &Path) -> Option<(SystemTime, u64)> {
    let meta = std::fs::metadata(path).ok()?;
    let modified = meta.modified().ok()?;
    let settled = !SystemTime::now().duration_since(modified).is_ok_and(|age| age < Duration::from_secs(1));
    settled.then_some((modified, meta.len()))
}

/// The documents read at one stamp of the database (`server/lib/secret-cache.ts`).
struct Kept {
    stamp: (SystemTime, u64),
    at: Instant,
    documents: Vec<Value>,
}

#[derive(Default)]
struct Documents(Mutex<Option<Kept>>);

impl Documents {
    /// What `read` answers, asked again only when `stamp` moved. No item is not kept.
    fn get(&self, stamp: Option<(SystemTime, u64)>, read: impl FnOnce() -> Vec<Value>) -> Vec<Value> {
        let mut kept = self.0.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(k) = kept.as_ref().filter(|k| Some(k.stamp) == stamp && k.at.elapsed() < MAX_AGE) {
            return k.documents.clone();
        }
        let documents = read();
        *kept = stamp.filter(|_| !documents.is_empty()).map(|stamp| Kept { stamp, at: Instant::now(), documents: documents.clone() });
        documents
    }

    fn clear(&self) {
        *self.0.lock().unwrap_or_else(|p| p.into_inner()) = None;
    }
}

static DOCUMENTS: Documents = Documents(Mutex::new(None));

/// After a 401 and after a write of ours.
pub fn forget() {
    DOCUMENTS.clear();
}

/// Every account's item document, the login user's first (`readKeychainCredentials` walks these).
pub fn read_documents() -> Vec<Value> {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let stamp = home.and_then(|h| stamp_of(&h.join("Library/Keychains/login.keychain-db")));
    DOCUMENTS.get(stamp, || read_documents_with(&security, &login_user()))
}

fn read_documents_with(run: Runner, user: &str) -> Vec<Value> {
    accounts_to_try(user).iter().filter_map(|a| document(&run(&lookup(a.as_deref(), true)))).collect()
}

/// Is there no item at all? (a stale source whose item the CLI removed)
pub fn item_missing() -> bool {
    security(&lookup(None, false)).status == Some(NOT_FOUND)
}

/// `keychainAccount`: the login user's when that item holds a usable pair, else what the
/// service-only lookup reports, else the login user.
fn account_of_item(run: Runner, user: &str, usable: &dyn Fn(&Value) -> bool) -> String {
    if !user.is_empty() && document(&run(&lookup(Some(user), true))).is_some_and(|d| usable(&d)) {
        return user.to_string();
    }
    let found = run(&lookup(None, false));
    if found.status == Some(0) {
        if let Some(acct) = found.stdout.split("\"acct\"<blob>=\"").nth(1).and_then(|r| r.split('"').next()).filter(|a| !a.is_empty()) {
            return acct.to_string();
        }
    }
    if user.is_empty() { "claude".into() } else { user.to_string() }
}

/// `writeKeychainCredentials`: the item is one JSON document owned by the CLI; only the rotating
/// triple changes, every sibling key stays, and `-U` updates in place instead of adding a duplicate.
pub fn write(access: &str, refresh: &str, expires_at: u64, usable: &dyn Fn(&Value) -> bool) -> Result<(), String> {
    let written = write_with(&security, &login_user(), access, refresh, expires_at, usable);
    forget();
    written
}

fn write_with(run: Runner, user: &str, access: &str, refresh: &str, expires_at: u64, usable: &dyn Fn(&Value) -> bool) -> Result<(), String> {
    let account = account_of_item(run, user, usable);
    let mut doc = document(&run(&lookup(Some(&account), true))).filter(Value::is_object).unwrap_or_else(|| serde_json::json!({}));
    if !doc["claudeAiOauth"].is_object() {
        doc["claudeAiOauth"] = serde_json::json!({});
    }
    let oauth = &mut doc["claudeAiOauth"];
    oauth["accessToken"] = access.into();
    oauth["refreshToken"] = refresh.into();
    oauth["expiresAt"] = expires_at.into();
    let args: Vec<String> = ["add-generic-password", "-U", "-s", SERVICE, "-a", &account, "-w", &doc.to_string()].map(String::from).into();
    let r = run(&args);
    if r.status == Some(0) {
        Ok(())
    } else {
        Err(format!("keychain write failed: {}", if r.stderr.trim().is_empty() { format!("exit {:?}", r.status) } else { r.stderr.trim().to_string() }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::cell::RefCell;

    fn usable(d: &Value) -> bool {
        d["claudeAiOauth"]["accessToken"].as_str().is_some_and(|s| !s.is_empty())
    }

    #[test]
    fn the_login_user_is_asked_first_then_any_account() {
        let seen = RefCell::new(Vec::new());
        let run = |a: &[String]| {
            seen.borrow_mut().push(a.join(" "));
            Run { status: Some(0), stdout: json!({"claudeAiOauth":{"accessToken":"a"}}).to_string(), stderr: String::new() }
        };
        assert_eq!(read_documents_with(&run, "me").len(), 2);
        assert!(seen.borrow()[0].contains("-a me -w"));
        assert!(!seen.borrow()[1].contains("-a"));
        assert_eq!(accounts_to_try(""), vec![None]);
    }

    #[test]
    fn a_blank_or_missing_item_is_no_document() {
        let miss = |_: &[String]| Run { status: Some(NOT_FOUND), ..Run::default() };
        assert!(read_documents_with(&miss, "me").is_empty());
        let blank = |_: &[String]| Run { status: Some(0), stdout: "  \n".into(), stderr: String::new() };
        assert!(read_documents_with(&blank, "me").is_empty());
    }

    #[test]
    fn a_write_keeps_the_cli_keys_and_updates_in_place() {
        let written = RefCell::new(String::new());
        let run = |a: &[String]| {
            if a[0] == "add-generic-password" {
                *written.borrow_mut() = a.join("\u{1}");
                return Run { status: Some(0), ..Run::default() };
            }
            let doc = json!({"claudeAiOauth":{"accessToken":"old","refreshToken":"r0","expiresAt":1,"subscriptionType":"max"},"mcpOAuth":{"x":1}});
            Run { status: Some(0), stdout: doc.to_string(), stderr: String::new() }
        };
        write_with(&run, "me", "new", "r1", 9, &usable).unwrap();
        let w = written.borrow();
        assert!(w.contains("-U") && w.contains("\u{1}-a\u{1}me\u{1}"));
        let secret: Value = serde_json::from_str(w.rsplit('\u{1}').next().unwrap()).unwrap();
        assert_eq!(secret["claudeAiOauth"]["accessToken"], "new");
        assert_eq!(secret["claudeAiOauth"]["refreshToken"], "r1");
        assert_eq!(secret["claudeAiOauth"]["subscriptionType"], "max");
        assert_eq!(secret["mcpOAuth"]["x"], 1);
    }

    #[test]
    fn a_blank_item_under_the_login_user_does_not_pick_the_account() {
        let run = |a: &[String]| {
            if a.contains(&"-w".to_string()) {
                return Run { status: Some(0), stdout: json!({"claudeAiOauth":{"accessToken":""}}).to_string(), stderr: String::new() };
            }
            Run { status: Some(0), stdout: "    \"acct\"<blob>=\"other\"\n".into(), stderr: String::new() }
        };
        assert_eq!(account_of_item(&run, "me", &usable), "other");
    }

    #[test]
    fn a_failed_write_says_why() {
        let run = |a: &[String]| {
            if a[0] == "add-generic-password" { Run { status: Some(1), stderr: "denied\n".into(), ..Run::default() } } else { Run::default() }
        };
        assert_eq!(write_with(&run, "me", "a", "r", 1, &usable).unwrap_err(), "keychain write failed: denied");
    }

    #[test]
    fn twenty_reads_ask_once_until_the_database_moves() {
        let documents = Documents::default();
        let asked = std::cell::Cell::new(0);
        let read = || {
            asked.set(asked.get() + 1);
            vec![json!({})]
        };
        let first = Some((SystemTime::UNIX_EPOCH, 1));
        for _ in 0..20 {
            documents.get(first, read);
        }
        assert_eq!(asked.get(), 1);
        documents.get(Some((SystemTime::UNIX_EPOCH, 2)), read);
        documents.clear();
        documents.get(Some((SystemTime::UNIX_EPOCH, 2)), read);
        assert_eq!(asked.get(), 3);
    }
}
