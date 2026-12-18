//! One running service per data folder. The lock is an exclusive `flock` on `instance.lock`: the kernel drops it when the
//! process dies, so a crash never leaves a stale lock, and a second service on the same folder (two WhatsApp devices
//! on one account) refuses to start instead of fighting the first.

use std::fs::File;
use std::path::Path;

/// Held for the life of the process; dropping it releases the lock.
pub struct Instance {
    _file: File,
}

/// Takes the lock, or says who holds it. Systems without `flock` (not unix) are not supported and always get the lock.
pub fn acquire(home: &Path) -> Result<Instance, String> {
    acquire_then(home, || ())
}

/// Like `acquire`, running `locked` once the lock is held and BEFORE the pid lands in `instance.lock`: whoever sees
/// this pid there (`health`) also sees what `locked` wrote, with no window in between. A refused instance never runs it.
pub fn acquire_then(home: &Path, locked: impl FnOnce()) -> Result<Instance, String> {
    std::fs::create_dir_all(home).map_err(|e| format!("cartella dati: {e}"))?;
    let path = home.join("instance.lock");
    let file = std::fs::OpenOptions::new().read(true).write(true).create(true).truncate(false).open(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        // SAFETY: plain syscall on a descriptor we own
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            let who = std::fs::read_to_string(&path).unwrap_or_default();
            return Err(format!("un'altra istanza usa già {} (pid {})", home.display(), who.trim()));
        }
        locked();
        use std::io::Write;
        let mut f = &file;
        let _ = file.set_len(0);
        let _ = write!(f, "{}", std::process::id());
    }
    #[cfg(not(unix))]
    locked();
    Ok(Instance { _file: file })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn second_instance_refuses_then_succeeds_after_release() {
        let d = std::env::temp_dir().join(format!("jc-instance-{}", std::process::id()));
        let first = acquire(&d).expect("first instance");
        let err = acquire(&d).err().expect("second instance must be refused");
        assert!(err.contains("già"), "{err}");
        drop(first);
        assert!(acquire(&d).is_ok(), "the lock is released with the first instance");
        std::fs::remove_dir_all(&d).ok();
    }
}
