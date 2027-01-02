//! Where the "active" credentials live (readCredentials/writeCredentials of platform.mjs). Claude Code reads its login
//! from the macOS Keychain item "Claude Code-credentials"; the bench keeps it in a file of the state directory, so no
//! test can ever touch the real login. The service picks the Keychain only with `--keychain`.
use serde_json::Value;
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::Duration;

pub const KEYCHAIN_SERVICE: &str = "Claude Code-credentials";
const KEYCHAIN_ITEM_NOT_FOUND: i32 = 44;

/// Output of `security`, or its exit code (None when it gave no answer at all: timed out, locked, not started).
type Answer = Result<String, (Option<i32>, String)>;

/// What a look at the active credentials says. A Keychain that does not answer says nothing about who is logged in.
#[derive(Debug, PartialEq)]
pub enum Look {
    Found(Value),
    Absent,
    Unreadable,
}

#[derive(Clone, Debug)]
pub enum ActiveStore {
    File(PathBuf),
    Keychain { service: String, account: String },
}

/// Il Keychain esiste solo su macOS: altrove `security` non c'è, ogni chiamata fallisce subito (e `--keychain`
/// è rifiutato all'avvio, vedi `keychain_available`).
#[cfg(not(target_os = "macos"))]
fn security(_args: &[&str]) -> Result<String, (Option<i32>, String)> {
    Err((None, "il Keychain esiste solo su macOS".into()))
}

/// `--keychain` ha senso solo dove c'è `/usr/bin/security`.
pub const fn keychain_available() -> bool {
    cfg!(target_os = "macos")
}

/// Stato del portachiavi predefinito (login) letto da Security.framework: non apre finestre e non lancia processi.
#[cfg(target_os = "macos")]
fn default_keychain_locked() -> bool {
    #[link(name = "Security", kind = "framework")]
    unsafe extern "C" {
        fn SecKeychainGetStatus(keychain: *const std::ffi::c_void, status: *mut u32) -> i32;
    }
    const UNLOCKED: u32 = 1; // kSecUnlockStateStatus
    let mut status: u32 = 0;
    // SAFETY: NULL sceglie il portachiavi predefinito; la funzione scrive solo in `status`.
    let err = unsafe { SecKeychainGetStatus(std::ptr::null(), &mut status) };
    // Se lo stato non si legge si fa come prima (si prova `security`): meglio una lettura in più che un hub cieco.
    err == 0 && status & UNLOCKED == 0
}

/// Lock state for readers outside this module: true only when the default keychain is known to be locked.
pub fn keychain_locked() -> bool {
    #[cfg(target_os = "macos")]
    return default_keychain_locked();
    #[cfg(not(target_os = "macos"))]
    false
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
static LOCKED_SEEN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// A portachiavi bloccato ogni `security` apre la finestra «security vuole utilizzare il portachiavi login», e
/// l'hub ne lancia uno ogni pochi secondi: il 20/12 dopo un crash di securityd le finestre sono tornate a raffica
/// finché il Mac non è stato riavviato. Bloccato = non si chiama `security`, l'hub lavora con ciò che ha in cache e
/// riprova da solo appena il portachiavi si riapre. Il log segna solo i cambi di stato.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn security_gated(args: &[&str], locked: impl Fn() -> bool, run: impl Fn(&[&str]) -> Result<String, (Option<i32>, String)>) -> Result<String, (Option<i32>, String)> {
    use std::sync::atomic::Ordering;
    if locked() {
        if !LOCKED_SEEN.swap(true, Ordering::Relaxed) {
            eprintln!("[keychain] portachiavi bloccato: letture sospese finché non si riapre (niente finestre)");
        }
        return Err((None, "keychain locked".into()));
    }
    if LOCKED_SEEN.swap(false, Ordering::Relaxed) {
        eprintln!("[keychain] portachiavi riaperto: letture riprese");
    }
    run(args)
}

#[cfg(target_os = "macos")]
fn security(args: &[&str]) -> Result<String, (Option<i32>, String)> {
    security_gated(args, default_keychain_locked, security_unchecked)
}

#[cfg(target_os = "macos")]
fn security_unchecked(args: &[&str]) -> Result<String, (Option<i32>, String)> {
    run_within(Command::new(security_bin()).args(args), Duration::from_secs(5))
}

/// A debug build lets a test put a fake `security` here; the installed (release) service only ever runs the real one.
#[cfg(target_os = "macos")]
fn security_bin() -> std::ffi::OsString {
    let fake = if cfg!(debug_assertions) { std::env::var_os("HUB_SECURITY_BIN") } else { None };
    fake.unwrap_or_else(|| "/usr/bin/security".into())
}

/// Runs `security` with a timeout: a Keychain prompt left open must not hang the proxy.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn run_within(command: &mut Command, limit: Duration) -> Result<String, (Option<i32>, String)> {
    let mut child = command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| (None, e.to_string()))?;
    let deadline = std::time::Instant::now() + limit;
    loop {
        match child.try_wait() {
            Ok(Some(st)) => {
                let mut out = String::new();
                if let Some(mut so) = child.stdout.take() {
                    use std::io::Read;
                    let _ = so.read_to_string(&mut out);
                }
                return if st.success() { Ok(out.trim().to_string()) } else { Err((st.code(), format!("security exited {}", st.code().unwrap_or(-1)))) };
            }
            Ok(None) if std::time::Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
            _ => {
                // Without the wait the child stays a zombie as long as the service lives: 34 in seven minutes (01/01/2027).
                let _ = child.kill();
                let _ = child.wait();
                return Err((None, "security timed out".into()));
            }
        }
    }
}

/// The `security` arguments of a read: `-a` matters, a lookup by service alone returns whichever item comes first
/// (on 11/09 a blank item under account "unknown" was read for 35 hours).
pub fn read_args<'a>(service: &'a str, account: Option<&'a str>) -> Vec<&'a str> {
    let mut a = vec!["find-generic-password", "-s", service];
    if let Some(acc) = account {
        a.extend(["-a", acc]);
    }
    a.push("-w");
    a
}

/// Asked twice, because an item being rewritten is missing for 20-50 ms; once when there is no answer.
fn look_item(service: &str, account: &str, run: impl Fn(&[&str]) -> Answer) -> Look {
    let once = || {
        let answer = match run(&read_args(service, Some(account))) {
            Err((Some(KEYCHAIN_ITEM_NOT_FOUND), _)) => run(&read_args(service, None)),
            other => other,
        };
        match answer {
            Ok(text) => (serde_json::from_str(&text).map_or(Look::Unreadable, Look::Found), true),
            Err((Some(KEYCHAIN_ITEM_NOT_FOUND), _)) => (Look::Absent, true),
            Err((code, _)) => (Look::Unreadable, code.is_some()),
        }
    };
    match once() {
        (Look::Found(v), _) => Look::Found(v),
        (look, false) => look,
        _ => {
            std::thread::sleep(Duration::from_millis(50));
            once().0
        }
    }
}

/// -U updates in place: delete-then-add leaves the item missing for 20-50 ms. Deleting is for an item that refuses -U,
/// never for a Keychain that does not answer: on 01/01/2027 the add after it timed out too, and the login was gone for
/// minutes. The error never carries the blob: `security -w <json>` would print the tokens.
fn store_item(service: &str, account: &str, json: &str, run: impl Fn(&[&str]) -> Answer) -> Result<(), String> {
    let failed = |code: Option<i32>| format!("security add-generic-password failed ({})", code.unwrap_or(-1));
    match run(&["add-generic-password", "-U", "-s", service, "-a", account, "-w", json]) {
        Ok(_) => return Ok(()),
        Err((None, _)) => return Err(failed(None)),
        Err(_) => {}
    }
    let _ = run(&["delete-generic-password", "-s", service, "-a", account]);
    run(&["add-generic-password", "-s", service, "-a", account, "-w", json]).map(|_| ()).map_err(|(code, _)| failed(code))
}

impl ActiveStore {
    pub fn read(&self) -> Option<Value> {
        match self.look() {
            Look::Found(v) => Some(v),
            Look::Absent | Look::Unreadable => None,
        }
    }

    pub fn look(&self) -> Look {
        match self {
            ActiveStore::File(p) => match std::fs::read(p) {
                Ok(bytes) => serde_json::from_slice(&bytes).map_or(Look::Unreadable, Look::Found),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Look::Absent,
                Err(_) => Look::Unreadable,
            },
            ActiveStore::Keychain { service, account } => look_item(service, account, security),
        }
    }

    pub fn write(&self, creds: &Value) -> Result<(), String> {
        let json = serde_json::to_string(creds).map_err(|e| e.to_string())?;
        match self {
            ActiveStore::File(p) => super::write_atomic(p, json.as_bytes()).map_err(|e| e.to_string()),
            ActiveStore::Keychain { service, account } => store_item(service, account, &json, security),
        }
    }
}

/// The Keychain answers in 20-50 ms. One thread serves every request, so with a login already known a question costs at
/// most this, once, however many requests come while it is open: on 01/01/2027, with the Mac overloaded, 34 reads of 5 s
/// in a row were seven minutes without an answer for any session.
const PATIENCE: Duration = Duration::from_millis(300);
/// After a write that failed, the automatic switches leave the Keychain alone this long: on 01/01/2027 every round
/// wrote again, into a Keychain that was not answering.
const WRITE_RETRY_AFTER: f64 = 10.0 * 60_000.0;

/// The active login as last read or written here, shared with the threads that talk to the Keychain.
#[derive(Clone, Default)]
pub struct Login(Arc<Shared>);

#[derive(Default)]
struct Shared {
    known: Mutex<Known>,
    answered: Condvar,
    /// One `security` at a time: a read asked for during a write sees what the write left.
    door: Mutex<()>,
}

#[derive(Default)]
struct Known {
    creds: Option<Value>,
    /// Epoch ms of the last answer; 0 asks again at the next read.
    at: f64,
    asking: bool,
    /// An answer asked for before the last write is already old.
    writes: u64,
    /// The store has answered, or a login was written, at least once: from then on no caller waits long.
    heard: bool,
    /// Epoch ms until which `held_off` says to leave the store alone; 0 after a write that worked.
    held_until: f64,
}

fn held<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

impl Shared {
    fn settle(&self, writes: u64, look: Look) {
        let mut k = held(&self.known);
        k.asking = false;
        k.heard = true;
        if k.writes == writes {
            match look {
                Look::Found(v) => k.creds = Some(v),
                Look::Absent => k.creds = None,
                Look::Unreadable => {}
            }
            k.at = super::now_ms();
        }
        self.answered.notify_all();
    }
}

impl Login {
    /// The active credentials, asked again when the last answer is older than `ttl` ms.
    pub fn get(&self, store: &ActiveStore, ttl: f64) -> Option<Value> {
        let (asked, inline) = (store.clone(), matches!(store, ActiveStore::File(_)));
        self.ask(ttl, inline, move || asked.look())
    }

    /// `inline` for a store that answers at once: no thread, no wait.
    fn ask(&self, ttl: f64, inline: bool, look: impl FnOnce() -> Look + Send + 'static) -> Option<Value> {
        let mut k = held(&self.0.known);
        if super::now_ms() - k.at < ttl {
            return k.creds.clone();
        }
        if inline {
            let writes = k.writes;
            drop(k);
            self.0.settle(writes, look());
            return held(&self.0.known).creds.clone();
        }
        // Only the very first answer is worth a long wait: "no login" is an answer too.
        let mut patience = if k.heard { Duration::ZERO } else { Duration::from_secs(60) };
        if !k.asking {
            patience = patience.max(PATIENCE);
            k.asking = true;
            let (shared, writes) = (self.0.clone(), k.writes);
            std::thread::spawn(move || {
                let door = held(&shared.door);
                let seen = look();
                drop(door);
                shared.settle(writes, seen);
            });
        }
        let (k, _) = self.0.answered.wait_timeout_while(k, patience, |k| k.asking).unwrap_or_else(|p| p.into_inner());
        k.creds.clone()
    }

    pub fn put(&self, store: &ActiveStore, creds: &Value) -> Result<(), String> {
        let (told, value, inline) = (store.clone(), creds.clone(), matches!(store, ActiveStore::File(_)));
        self.tell(creds, inline, move || told.write(&value))
    }

    /// From here on `creds` is the login everybody gets. `Ok` also while the Keychain is still at it after PATIENCE: a
    /// write that fails later is said on stderr, and the next read asks what is really there.
    fn tell(&self, creds: &Value, inline: bool, write: impl FnOnce() -> Result<(), String> + Send + 'static) -> Result<(), String> {
        let turn = {
            let mut k = held(&self.0.known);
            k.writes += 1;
            k.creds = Some(creds.clone());
            k.heard = true;
            k.at = super::now_ms();
            k.writes
        };
        let shared = self.0.clone();
        let attempt = move || {
            let r = write();
            let mut k = held(&shared.known);
            k.held_until = if r.is_err() { super::now_ms() + WRITE_RETRY_AFTER } else { 0.0 };
            if r.is_err() && k.writes == turn {
                k.at = 0.0;
            }
            r
        };
        if inline {
            return attempt();
        }
        let (tx, rx) = std::sync::mpsc::channel();
        let (shared, busy) = (self.0.clone(), crate::handover::WriteGuard::begin());
        std::thread::spawn(move || {
            let _busy = busy;
            let _door = held(&shared.door);
            if held(&shared.known).writes != turn {
                return; // a newer login is right behind
            }
            let r = attempt();
            if let Err(e) = &r {
                eprintln!("[keychain] {e}");
            }
            let _ = tx.send(r);
        });
        rx.recv_timeout(PATIENCE).unwrap_or(Ok(()))
    }

    /// A write failed less than WRITE_RETRY_AFTER ago. Asked by the writes the service decides on its own; a switch
    /// asked by a person and a refreshed token are written anyway.
    pub fn held_off(&self) -> bool {
        super::now_ms() < held(&self.0.known).held_until
    }

    /// The next read asks the store again.
    pub fn expire(&self) {
        held(&self.0.known).at = 0.0;
    }
}

/// The Keychain account Claude Code writes under: the login user.
pub fn current_user() -> String {
    std::env::var("USER").ok().filter(|u| !u.is_empty()).unwrap_or_else(|| security_whoami().unwrap_or_else(|| "unknown".into()))
}

fn security_whoami() -> Option<String> {
    let o = Command::new("/usr/bin/id").arg("-un").output().ok()?;
    Some(String::from_utf8_lossy(&o.stdout).trim().to_string()).filter(|s| !s.is_empty())
}

/// The secret of an API-key account (getApiKey of api-accounts.mjs). On the bench `api-keys.json` in the state
/// directory maps `service/account` to a key, so tests never read the Keychain.
pub fn api_key(state: &std::path::Path, keychain: bool, service: &str, account: &str) -> Option<String> {
    if !keychain {
        let m: Value = serde_json::from_slice(&std::fs::read(state.join("api-keys.json")).ok()?).ok()?;
        return m.get(format!("{service}/{account}")).and_then(|k| k.as_str()).map(String::from);
    }
    security(&["find-generic-password", "-s", service, "-a", account, "-w"]).ok().filter(|k| !k.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_names_the_account() {
        assert_eq!(read_args("S", Some("me")), vec!["find-generic-password", "-s", "S", "-a", "me", "-w"]);
        assert_eq!(read_args("S", None), vec!["find-generic-password", "-s", "S", "-w"]);
    }

    #[test]
    fn locked_keychain_never_spawns_security() {
        let spawned = std::cell::Cell::new(0);
        let run = |_: &[&str]| {
            spawned.set(spawned.get() + 1);
            Ok("x".to_string())
        };
        for _ in 0..5 {
            assert!(security_gated(&["find-generic-password"], || true, run).is_err());
        }
        assert_eq!(spawned.get(), 0, "bloccato: nessun processo security, quindi nessuna finestra");
        assert_eq!(security_gated(&["find-generic-password"], || false, run).unwrap(), "x");
        assert_eq!(spawned.get(), 1, "riaperto: la lettura riparte da sola");
    }

    fn login(name: &str) -> Value {
        serde_json::json!({"claudeAiOauth": {"accessToken": name}})
    }

    #[test]
    fn a_keychain_that_does_not_answer_is_not_a_logout() {
        let calls = std::cell::Cell::new(0);
        let look = |answer: fn() -> Answer| {
            calls.set(0);
            look_item("S", "me", |_| {
                calls.set(calls.get() + 1);
                answer()
            })
        };
        assert_eq!(look(|| Err((None, "timed out".into()))), Look::Unreadable);
        assert_eq!(calls.get(), 1, "no answer: a second wait only doubles the first");
        assert_eq!(look(|| Err((Some(KEYCHAIN_ITEM_NOT_FOUND), String::new()))), Look::Absent);
        assert_eq!(look(|| Ok("{".into())), Look::Unreadable);
        assert_eq!(look(|| Ok(login("t").to_string())), Look::Found(login("t")));
    }

    #[test]
    fn a_write_that_times_out_never_deletes_the_login() {
        let verbs = std::cell::RefCell::new(Vec::new());
        let store = |first: Option<i32>| {
            verbs.borrow_mut().clear();
            store_item("S", "me", "{}", |args| {
                verbs.borrow_mut().push(args[0].to_string());
                if verbs.borrow().len() == 1 { Err((first, String::new())) } else { Ok(String::new()) }
            })
        };
        assert!(store(None).is_err());
        assert_eq!(*verbs.borrow(), ["add-generic-password"]);
        assert!(store(Some(45)).is_ok());
        assert_eq!(*verbs.borrow(), ["add-generic-password", "delete-generic-password", "add-generic-password"]);
    }

    /// A store that answers only when told to.
    fn slow(answer: Look) -> (std::sync::mpsc::Sender<()>, impl FnOnce() -> Look + Send + 'static) {
        let (go, wait) = std::sync::mpsc::channel::<()>();
        (go, move || {
            let _ = wait.recv();
            answer
        })
    }

    fn settled(l: &Login) {
        while held(&l.0.known).asking {
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn a_failed_write_holds_the_automatic_ones_off_for_ten_minutes() {
        let l = Login::default();
        assert!(!l.held_off());
        assert!(l.tell(&login("new"), true, || Err("no".into())).is_err());
        let left = held(&l.0.known).held_until - crate::sb::now_ms();
        assert!(l.held_off() && left > 9.9 * 60_000.0 && left <= WRITE_RETRY_AFTER, "{left}");
        held(&l.0.known).held_until = crate::sb::now_ms() - 1.0;
        assert!(!l.held_off(), "after the window it tries again");
        assert!(l.tell(&login("new"), true, || Err("no".into())).is_err());
        assert!(l.tell(&login("newer"), true, || Ok(())).is_ok());
        assert!(!l.held_off(), "a write that works ends the wait");
    }

    #[test]
    fn a_slow_keychain_holds_nobody_and_its_answer_counts_when_it_comes() {
        let l = Login::default();
        l.0.settle(0, Look::Found(login("old")));
        l.expire();
        let (go, look) = slow(Look::Found(login("new")));
        let start = std::time::Instant::now();
        assert_eq!(l.ask(1e9, false, look), Some(login("old")));
        for _ in 0..20 {
            assert_eq!(l.ask(1e9, false, || panic!("one question at a time")), Some(login("old")));
        }
        assert!(start.elapsed() < Duration::from_secs(3), "{:?}", start.elapsed());
        go.send(()).unwrap();
        settled(&l);
        assert_eq!(l.ask(1e9, false, || panic!("the answer is fresh")), Some(login("new")));
    }

    #[test]
    fn no_answer_keeps_the_login_and_a_missing_item_ends_it() {
        for inline in [true, false] {
            let l = Login::default();
            l.0.settle(0, Look::Found(login("t")));
            l.expire();
            assert_eq!(l.ask(1e9, inline, || Look::Unreadable), Some(login("t")));
            l.expire();
            l.ask(1e9, inline, || Look::Absent);
            settled(&l);
            assert_eq!(l.ask(1e9, inline, || panic!("the answer is fresh")), None);
        }
    }

    #[test]
    fn an_answer_older_than_a_write_is_dropped() {
        let l = Login::default();
        l.0.settle(0, Look::Found(login("old")));
        l.expire();
        let (go, look) = slow(Look::Found(login("old")));
        l.ask(1e9, false, look);
        let t = std::thread::spawn({
            let l = l.clone();
            move || l.tell(&login("new"), false, || Ok(()))
        });
        t.join().unwrap().unwrap();
        go.send(()).unwrap();
        settled(&l);
        assert_eq!(held(&l.0.known).creds, Some(login("new")));
    }

    #[test]
    fn a_slow_write_is_already_the_login_and_a_failed_one_is_read_again() {
        let l = Login::default();
        let (go, wait) = std::sync::mpsc::channel::<()>();
        let start = std::time::Instant::now();
        assert!(l.tell(&login("new"), false, move || wait.recv().map_err(|e| e.to_string()).and(Err("late".into()))).is_ok());
        assert!(start.elapsed() < Duration::from_secs(3), "{:?}", start.elapsed());
        assert_eq!(l.ask(1e9, false, || panic!("known")), Some(login("new")));
        go.send(()).unwrap();
        while held(&l.0.known).at != 0.0 {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(l.ask(1e9, true, || Look::Found(login("real"))), Some(login("real")));
        assert!(l.tell(&login("x"), false, || Err("now".into())).is_err(), "a failure in time is the caller's");
    }

    #[test]
    fn a_read_that_times_out_leaves_no_zombie() {
        let pid_file = std::env::temp_dir().join(format!("sb-cred-pid-{}", std::process::id()));
        let script = format!("echo $$ > '{}'; exec sleep 30", pid_file.display());
        assert!(run_within(Command::new("/bin/sh").args(["-c", &script]), Duration::from_millis(1500)).is_err());
        let pid = std::fs::read_to_string(&pid_file).unwrap().trim().to_string();
        let _ = std::fs::remove_file(&pid_file);
        let listed = Command::new("ps").args(["-o", "stat=", "-p", &pid]).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&listed.stdout).trim(), "", "the child is gone, not a zombie");
    }

    #[test]
    fn file_store_round_trip() {
        let d = std::env::temp_dir().join(format!("sb-cred-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&d);
        let s = ActiveStore::File(d.join("a.json"));
        assert!(s.read().is_none());
        s.write(&serde_json::json!({"claudeAiOauth": {"accessToken": "t"}})).unwrap();
        assert_eq!(s.read().unwrap()["claudeAiOauth"]["accessToken"], "t");
        let _ = std::fs::remove_dir_all(&d);
    }
}
