//! Where the "active" credentials live (readCredentials/writeCredentials of platform.mjs). Claude Code reads its login
//! from the macOS Keychain item "Claude Code-credentials"; the bench keeps it in a file of the state directory, so no
//! test can ever touch the real login. The service picks the Keychain only with `--keychain`.
use serde_json::Value;
use std::path::PathBuf;
use std::process::Command;
use std::time::Duration;

pub const KEYCHAIN_SERVICE: &str = "Claude Code-credentials";
const KEYCHAIN_ITEM_NOT_FOUND: i32 = 44;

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

/// Runs `security` with a timeout: a Keychain prompt left open must not hang the proxy.
#[cfg(target_os = "macos")]
fn security_unchecked(args: &[&str]) -> Result<String, (Option<i32>, String)> {
    let mut child = Command::new("/usr/bin/security")
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| (None, e.to_string()))?;
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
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
                let _ = child.kill();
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

impl ActiveStore {
    pub fn read(&self) -> Option<Value> {
        match self {
            ActiveStore::File(p) => serde_json::from_slice(&std::fs::read(p).ok()?).ok(),
            ActiveStore::Keychain { service, account } => {
                for attempt in 0..2 {
                    let raw = match security(&read_args(service, Some(account))) {
                        Ok(r) => Ok(r),
                        Err((Some(KEYCHAIN_ITEM_NOT_FOUND), _)) => security(&read_args(service, None)),
                        Err(e) => Err(e),
                    };
                    match raw.ok().and_then(|r| serde_json::from_str(&r).ok()) {
                        Some(v) => return Some(v),
                        None if attempt == 0 => std::thread::sleep(Duration::from_millis(50)),
                        None => return None,
                    }
                }
                None
            }
        }
    }

    /// The error never carries the blob: `security -w <json>` would print the tokens.
    pub fn write(&self, creds: &Value) -> Result<(), String> {
        let json = serde_json::to_string(creds).map_err(|e| e.to_string())?;
        match self {
            ActiveStore::File(p) => super::write_atomic(p, json.as_bytes()).map_err(|e| e.to_string()),
            ActiveStore::Keychain { service, account } => {
                // -U updates in place: delete-then-add left the item missing for 20-50 ms.
                if security(&["add-generic-password", "-U", "-s", service, "-a", account, "-w", &json]).is_ok() {
                    return Ok(());
                }
                let _ = security(&["delete-generic-password", "-s", service, "-a", account]);
                security(&["add-generic-password", "-s", service, "-a", account, "-w", &json]).map(|_| ()).map_err(|(c, _)| format!("security add-generic-password failed ({})", c.unwrap_or(-1)))
            }
        }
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
