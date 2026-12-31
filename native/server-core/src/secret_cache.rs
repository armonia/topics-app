//! A SECRET IS READ WHEN ITS SOURCE CHANGES, NOT ON EVERY ROUND
//! (`scripts/lib/auth/secret-cache.ts`). Every read of a Keychain item is a
//! `security` process. The answer stays in memory, keyed by the stamp of the
//! file that holds it: the credential file, or the login Keychain database,
//! rewritten whenever an item changes. Nothing is written to disk or logged.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime};

/// An answer older than this is read again even if the stamp did not move.
pub const MAX_AGE: Duration = Duration::from_secs(60 * 60);
/// A file written this recently may change again inside the same timestamp.
const UNSETTLED: Duration = Duration::from_secs(1);

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Stamp {
    modified: SystemTime,
    len: u64,
    inode: u64,
}

/// Identity of a file's content, `None` when it cannot be trusted as one.
pub fn file_stamp(path: &Path) -> Option<Stamp> {
    let meta = std::fs::metadata(path).ok()?;
    let modified = meta.modified().ok()?;
    if SystemTime::now().duration_since(modified).is_ok_and(|age| age < UNSETTLED) {
        return None;
    }
    #[cfg(unix)]
    let inode = std::os::unix::fs::MetadataExt::ino(&meta);
    #[cfg(not(unix))]
    let inode = 0;
    Some(Stamp { modified, len: meta.len(), inode })
}

/// The stamp of the login Keychain; `None` (no caching) where there is none.
pub fn keychain_stamp(home: &Path) -> Option<Stamp> {
    file_stamp(&home.join("Library").join("Keychains").join("login.keychain-db"))
}

pub struct SecretCache<T> {
    kept: Mutex<HashMap<String, (Stamp, Instant, T)>>,
}

impl<T> Default for SecretCache<T> {
    fn default() -> Self {
        Self { kept: Mutex::default() }
    }
}

impl<T: Clone> SecretCache<T> {
    pub fn get(&self, key: &str, stamp: Option<&Stamp>) -> Option<T> {
        self.get_or_held(key, stamp, || false)
    }

    /// `get` for a Keychain answer. `locked` is asked only about one past its
    /// age: while it says yes nothing can be read again, so that answer stays.
    pub fn get_or_held(&self, key: &str, stamp: Option<&Stamp>, locked: impl FnOnce() -> bool) -> Option<T> {
        self.get_at(Instant::now(), key, stamp, locked)
    }

    fn get_at(&self, now: Instant, key: &str, stamp: Option<&Stamp>, locked: impl FnOnce() -> bool) -> Option<T> {
        let kept = self.kept.lock().unwrap_or_else(|p| p.into_inner());
        let (held, at, value) = kept.get(key)?;
        (Some(held) == stamp && (now.saturating_duration_since(*at) < MAX_AGE || locked())).then(|| value.clone())
    }

    pub fn set(&self, key: &str, stamp: Option<Stamp>, value: T) {
        let mut kept = self.kept.lock().unwrap_or_else(|p| p.into_inner());
        match stamp {
            Some(stamp) => kept.insert(key.to_string(), (stamp, Instant::now(), value)),
            None => kept.remove(key),
        };
    }

    /// After a refusal (401) and after a write of ours.
    pub fn clear(&self) {
        self.kept.lock().unwrap_or_else(|p| p.into_inner()).clear();
    }
}

/// Whether the default Keychain is unlocked, asked without the dialog `security`
/// would open. `None`: cannot tell, or not macOS.
#[cfg(target_os = "macos")]
pub fn keychain_unlocked() -> Option<bool> {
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
pub fn keychain_unlocked() -> Option<bool> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    /// MP-AUTH-02: after an hour the answer is read again, unless the Keychain is locked.
    #[test]
    fn an_answer_past_its_age_stays_only_while_the_keychain_is_locked() {
        let stamp = |len| Stamp { modified: SystemTime::UNIX_EPOCH, len, inode: 1 };
        let cache = SecretCache::default();
        cache.set("item", Some(stamp(1)), "held");
        let later = Instant::now() + MAX_AGE;
        assert_eq!(cache.get_at(later, "item", Some(&stamp(1)), || false), None);
        assert_eq!(cache.get_at(later, "item", Some(&stamp(1)), || true), Some("held"));
        assert_eq!(cache.get_at(later, "item", Some(&stamp(2)), || true), None);
    }
}
