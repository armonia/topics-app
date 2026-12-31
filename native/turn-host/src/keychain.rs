//! The macOS Keychain, where Claude Code keeps the live OAuth pair on a Mac.
//! Port of the Keychain half of `auth.ts`: the same service, the same account
//! order, the same in-place update that keeps the CLI's sibling keys, so the
//! host can renew the pair without logging the CLI out.
//!
//! Items are read and written through the `security` tool, one short-lived child
//! per lookup with a deadline. The Security framework is only asked whether the
//! Keychain is locked, which it answers without the dialog `security` would open:
//! a locked one is not read, not written and not renewed from.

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
    #[cfg(test)]
    if let Some((enabled, _)) = TEST_KEYCHAIN.with(std::cell::Cell::get) {
        return enabled;
    }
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

/// `security <args>`, with what goes on its stdin.
pub type Runner<'a> = &'a dyn Fn(&[String], Option<&str>) -> Run;

/// Whether the default Keychain is unlocked (`server-core/src/secret_cache.rs`).
/// `None`: cannot tell, or not macOS.
#[cfg(target_os = "macos")]
fn unlocked() -> Option<bool> {
    use std::ffi::c_void;
    #[link(name = "Security", kind = "framework")]
    extern "C" {
        fn SecKeychainCopyDefault(keychain: *mut *const c_void) -> i32;
        fn SecKeychainGetStatus(keychain: *const c_void, status: *mut u32) -> i32;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(value: *const c_void);
    }
    let mut keychain: *const c_void = std::ptr::null();
    let mut status = 0u32;
    // SAFETY: plain out parameters; the reference is released once.
    unsafe {
        if SecKeychainCopyDefault(&mut keychain) != 0 || keychain.is_null() {
            return None;
        }
        let answered = SecKeychainGetStatus(keychain, &mut status) == 0;
        CFRelease(keychain);
        answered.then_some(status & 1 == 1)
    }
}

#[cfg(not(target_os = "macos"))]
fn unlocked() -> Option<bool> {
    None
}

#[cfg(test)]
thread_local! {
    /// A test's Keychain as `(enabled, closed)`, seen by its own thread only.
    pub static TEST_KEYCHAIN: std::cell::Cell<Option<(bool, bool)>> = const { std::cell::Cell::new(None) };
}

/// Is the Keychain known to be locked?
pub fn closed() -> bool {
    #[cfg(test)]
    if let Some((_, closed)) = TEST_KEYCHAIN.with(std::cell::Cell::get) {
        return closed;
    }
    unlocked() == Some(false)
}

/// The real runner: `security <args>` with a deadline. A tool that does not answer reads as "no item".
pub fn security(args: &[String], input: Option<&str>) -> Run {
    let stdin = if input.is_some() { Stdio::piped() } else { Stdio::null() };
    let spawned = Command::new("security").args(args).stdin(stdin).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn();
    let Ok(mut child) = spawned else { return Run::default() };
    // A few KB at most, which the pipe holds without a reader.
    if let (Some(input), Some(mut pipe)) = (input, child.stdin.take()) {
        let _ = std::io::Write::write_all(&mut pipe, input.as_bytes());
    }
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

/// The documents read at one stamp of the database (`scripts/lib/auth/secret-cache.ts`).
struct Kept {
    stamp: (SystemTime, u64),
    at: Instant,
    documents: Vec<Value>,
}

#[derive(Default)]
struct Documents(Mutex<Option<Kept>>);

impl Documents {
    /// What `read` answers, asked again only when `stamp` moved or the answer is
    /// past its age. No item is not kept. While `closed` nothing can be read
    /// again: what is held stays, whatever its age.
    fn get(&self, now: Instant, stamp: Option<(SystemTime, u64)>, closed: impl FnOnce() -> bool, read: impl FnOnce() -> Vec<Value>) -> Vec<Value> {
        let mut kept = self.0.lock().unwrap_or_else(|p| p.into_inner());
        let held = kept.as_ref().filter(|k| Some(k.stamp) == stamp);
        if let Some(k) = held.filter(|k| now.saturating_duration_since(k.at) < MAX_AGE) {
            return k.documents.clone();
        }
        if closed() {
            return held.map(|k| k.documents.clone()).unwrap_or_default();
        }
        let documents = read();
        *kept = stamp.filter(|_| !documents.is_empty()).map(|stamp| Kept { stamp, at: now, documents: documents.clone() });
        documents
    }

    fn clear(&self) {
        *self.0.lock().unwrap_or_else(|p| p.into_inner()) = None;
    }
}

static DOCUMENTS: Documents = Documents(Mutex::new(None));

/// After a 401 and after a write of ours. While locked nothing can be read
/// again, so the copy in memory stays.
pub fn forget() {
    if !closed() {
        DOCUMENTS.clear();
    }
}

/// Every account's item document, the login user's first (`readKeychainCredentials` walks these).
pub fn read_documents() -> Vec<Value> {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let stamp = home.and_then(|h| stamp_of(&h.join("Library/Keychains/login.keychain-db")));
    DOCUMENTS.get(Instant::now(), stamp, closed, || read_documents_with(&security, closed(), &login_user()))
}

fn read_documents_with(run: Runner, closed: bool, user: &str) -> Vec<Value> {
    if closed {
        return Vec::new();
    }
    accounts_to_try(user).iter().filter_map(|a| document(&run(&lookup(a.as_deref(), true), None))).collect()
}

/// Is there no item at all? (a stale source whose item the CLI removed)
pub fn item_missing() -> bool {
    !closed() && security(&lookup(None, false), None).status == Some(NOT_FOUND)
}

/// `keychainAccount`: the login user's when that item holds a usable pair, else what the
/// service-only lookup reports, else the login user.
fn account_of_item(run: Runner, user: &str, usable: &dyn Fn(&Value) -> bool) -> String {
    if !user.is_empty() && document(&run(&lookup(Some(user), true), None)).is_some_and(|d| usable(&d)) {
        return user.to_string();
    }
    let found = run(&lookup(None, false), None);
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
    let written = write_with(&security, closed(), &login_user(), access, refresh, expires_at, usable);
    forget();
    written
}

fn write_with(run: Runner, closed: bool, user: &str, access: &str, refresh: &str, expires_at: u64, usable: &dyn Fn(&Value) -> bool) -> Result<(), String> {
    // Stopped before any `security`: on a locked Keychain it opens the password dialog.
    if closed {
        return Err("keychain write failed: the keychain is locked".into());
    }
    let account = account_of_item(run, user, usable);
    // Only "no such item" starts from nothing: an item that could not be read is
    // left alone, or every key of the CLI's we did not see would be lost.
    let current = run(&lookup(Some(&account), true), None);
    let mut doc = match current.status {
        Some(NOT_FOUND) => serde_json::json!({}),
        Some(0) => document(&current).filter(Value::is_object).ok_or("keychain write failed: the item is not a JSON object")?,
        status => return Err(format!("keychain write failed: the item could not be read (exit {status:?})")),
    };
    if !doc["claudeAiOauth"].is_object() {
        doc["claudeAiOauth"] = serde_json::json!({});
    }
    let oauth = &mut doc["claudeAiOauth"];
    oauth["accessToken"] = access.into();
    oauth["refreshToken"] = refresh.into();
    oauth["expiresAt"] = expires_at.into();
    let r = add(run, &account, &doc.to_string(), refresh);
    if r.status == Some(0) {
        Ok(())
    } else {
        Err(format!("keychain write failed: {}", if r.stderr.trim().is_empty() { format!("exit {:?}", r.status) } else { r.stderr.trim().to_string() }))
    }
}

/// One line of `security -i` is cut at a fixed buffer (4096 bytes): stay under.
const MAX_LINE: usize = 3500;

/// A double-quoted word of `security -i`'s own tokenizer.
fn quoted(value: &str) -> String {
    format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\""))
}

/// The document goes to `security -i` on stdin, so `ps` never shows the tokens.
/// That mode cuts a long line, and non-ASCII reads back as hex: such a document
/// still travels in argv rather than be lost.
fn add(run: Runner, account: &str, doc: &str, refresh: &str) -> Run {
    let line = format!("add-generic-password -U -s {} -a {} -w {}\n", quoted(SERVICE), quoted(account), quoted(doc));
    if line.len() > MAX_LINE || !line.trim_end_matches('\n').bytes().all(|b| (0x20..0x7f).contains(&b)) {
        return run(&["add-generic-password", "-U", "-s", SERVICE, "-a", account, "-w", doc].map(String::from), None);
    }
    let r = run(&["-i".to_string()], Some(&line));
    if r.status != Some(0) {
        return r;
    }
    // Read back: the pair is only safe once the item really holds it.
    match document(&run(&lookup(Some(account), true), None)) {
        Some(back) if back["claudeAiOauth"]["refreshToken"] == refresh => r,
        _ => Run { status: Some(1), stderr: "the item did not read back as written".into(), ..Run::default() },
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
        let run = |a: &[String], _: Option<&str>| {
            seen.borrow_mut().push(a.join(" "));
            Run { status: Some(0), stdout: json!({"claudeAiOauth":{"accessToken":"a"}}).to_string(), stderr: String::new() }
        };
        assert_eq!(read_documents_with(&run, false, "me").len(), 2);
        assert!(seen.borrow()[0].contains("-a me -w"));
        assert!(!seen.borrow()[1].contains("-a"));
        assert_eq!(accounts_to_try(""), vec![None]);
    }

    #[test]
    fn a_blank_or_missing_item_is_no_document() {
        let miss = |_: &[String], _: Option<&str>| Run { status: Some(NOT_FOUND), ..Run::default() };
        assert!(read_documents_with(&miss, false, "me").is_empty());
        let blank = |_: &[String], _: Option<&str>| Run { status: Some(0), stdout: "  \n".into(), stderr: String::new() };
        assert!(read_documents_with(&blank, false, "me").is_empty());
    }

    #[test]
    fn a_write_keeps_the_cli_keys_and_stays_out_of_argv() {
        let item = RefCell::new(json!({"claudeAiOauth":{"accessToken":"old","refreshToken":"r0","expiresAt":1,"subscriptionType":"max"},"mcpOAuth":{"x":1}}).to_string());
        let lines = RefCell::new(Vec::new());
        let run = |a: &[String], input: Option<&str>| {
            assert!(!a.join(" ").contains("r1"), "the pair must not be in argv");
            if let Some(line) = input {
                lines.borrow_mut().push(line.to_string());
                // Undo `quoted` of the last word, as the tool's tokenizer does.
                let word = line.trim_end().split_once(" -w \"").unwrap().1.strip_suffix('"').unwrap();
                *item.borrow_mut() = word.replace("\\\"", "\"").replace("\\\\", "\\");
                return Run { status: Some(0), ..Run::default() };
            }
            Run { status: Some(0), stdout: item.borrow().clone(), stderr: String::new() }
        };
        write_with(&run, false, "me", "new", "r1", 9, &usable).unwrap();
        let line = &lines.borrow()[0];
        assert!(line.starts_with("add-generic-password -U -s ") && line.contains(" -a \"me\" "));
        let secret: Value = serde_json::from_str(&item.borrow()).unwrap();
        assert_eq!(secret["claudeAiOauth"]["accessToken"], "new");
        assert_eq!(secret["claudeAiOauth"]["refreshToken"], "r1");
        assert_eq!(secret["claudeAiOauth"]["subscriptionType"], "max");
        assert_eq!(secret["mcpOAuth"]["x"], 1);
    }

    #[test]
    fn a_locked_keychain_is_neither_read_nor_written() {
        let run = |a: &[String], _: Option<&str>| -> Run { panic!("security was started: {a:?}") };
        assert!(read_documents_with(&run, true, "me").is_empty());
        assert!(write_with(&run, true, "me", "a", "r", 1, &usable).unwrap_err().contains("locked"));
    }

    #[test]
    fn an_item_that_cannot_be_read_is_never_rewritten() {
        for status in [Some(36), Some(51), None, Some(0)] {
            let run = |a: &[String], input: Option<&str>| {
                assert!(input.is_none() && a[0] == "find-generic-password", "written over an unreadable item");
                Run { status, stdout: if status == Some(0) { "not json".into() } else { String::new() }, stderr: String::new() }
            };
            assert!(write_with(&run, false, "me", "a", "r", 1, &usable).is_err());
        }
    }

    #[test]
    fn a_blank_item_under_the_login_user_does_not_pick_the_account() {
        let run = |a: &[String], _: Option<&str>| {
            if a.contains(&"-w".to_string()) {
                return Run { status: Some(0), stdout: json!({"claudeAiOauth":{"accessToken":""}}).to_string(), stderr: String::new() };
            }
            Run { status: Some(0), stdout: "    \"acct\"<blob>=\"other\"\n".into(), stderr: String::new() }
        };
        assert_eq!(account_of_item(&run, "me", &usable), "other");
    }

    #[test]
    fn a_failed_write_says_why() {
        let run = |a: &[String], input: Option<&str>| {
            if input.is_some() {
                Run { status: Some(1), stderr: "denied\n".into(), ..Run::default() }
            } else if a[0] == "find-generic-password" {
                Run { status: Some(NOT_FOUND), ..Run::default() }
            } else {
                Run::default()
            }
        };
        assert_eq!(write_with(&run, false, "me", "a", "r", 1, &usable).unwrap_err(), "keychain write failed: denied");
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
            documents.get(Instant::now(), first, || false, read);
        }
        assert_eq!(asked.get(), 1);
        documents.get(Instant::now(), Some((SystemTime::UNIX_EPOCH, 2)), || false, read);
        documents.clear();
        documents.get(Instant::now(), Some((SystemTime::UNIX_EPOCH, 2)), || false, read);
        assert_eq!(asked.get(), 3);
    }

    /// MP-AUTH-02: an hour later the item is read again, unless the Keychain is locked.
    #[test]
    fn a_held_document_outlives_its_age_only_while_the_keychain_is_locked() {
        let documents = Documents::default();
        let (start, stamp) = (Instant::now(), Some((SystemTime::UNIX_EPOCH, 1)));
        documents.get(start, stamp, || false, || vec![json!("held")]);
        let later = start + MAX_AGE;
        assert_eq!(documents.get(later, stamp, || true, Vec::new), [json!("held")]);
        // A database being written has no stamp: nothing is answered, nothing is lost.
        assert!(documents.get(later, None, || true, Vec::new).is_empty());
        assert_eq!(documents.get(later, stamp, || true, Vec::new), [json!("held")]);
        assert_eq!(documents.get(later, stamp, || false, || vec![json!("read again")]), [json!("read again")]);
    }
}
