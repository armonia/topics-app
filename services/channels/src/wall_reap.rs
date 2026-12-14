//! Leftovers of the previous wall (third stopgap, wall.mjs writing `wall-<port>.sb`): a turn of that binary still in
//! flight at the switch leaves its `wall-<port>.mark`, and `engine::sweep_wall_profiles` reaps its processes here. The
//! current wall finds them with the run's mark instead (`detach_run::reap_sandboxed`).
//!
//! The processes a guest turn leaves behind. At the end of a walled turn its process group gets a SIGHUP
//! (`detach_run::hang_up_group`), which `nohup`, `disown` and a plain `(cmd &)` survive, and a `setsid` leaves the group
//! altogether: on 14/12 four such processes outlived the turn inside its sandbox, with the folders it could write.
//! Ancestry does not find them either (a double fork hands them to launchd). The sandbox does: every Bash of the turn
//! runs under the turn's profile (`wall-<port>.sb`, written by wall.mjs), which allows reading `wall-<port>.mark` and
//! denies reading `wall-<port>.decoy`, two files in the state folder. A process whose sandbox answers exactly that is
//! one of the turn's, whatever session or group it moved to; processes outside any sandbox allow both, other turns and
//! other sandboxed programs deny the mark. Both files must exist: `sandbox_check` answers "denied" for a missing path.
use std::path::{Path, PathBuf};

/// The two files the turn's profile names (see the module note).
pub fn mark_paths(home: &Path, port: &str) -> (PathBuf, PathBuf) {
    (home.join(format!("wall-{port}.mark")), home.join(format!("wall-{port}.decoy")))
}

/// Kills every process still running in the sandbox of turn `port` (SIGSTOP first, so a forking process cannot outrun
/// the round, then SIGKILL), repeats until a round finds none, removes the two files, and says how many it killed.
pub fn reap(home: &Path, port: &str) -> usize {
    let (mark, decoy) = mark_paths(home, port);
    // with one of the two missing nothing can be told apart (a missing path reads as denied): only the files go
    let killed = if mark.exists() && decoy.exists() { kill_in_sandbox(&mark, &decoy) } else { 0 };
    let _ = std::fs::remove_file(&mark);
    let _ = std::fs::remove_file(&decoy);
    if killed > 0 {
        let line = format!("{}\treap\t{port}\t{killed}\n", chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ"));
        let _ = std::fs::OpenOptions::new().create(true).append(true).open(home.join("wall.log")).and_then(|mut f| std::io::Write::write_all(&mut f, line.as_bytes()));
    }
    killed
}

#[cfg(target_os = "macos")]
mod sys {
    use std::os::raw::{c_char, c_int};
    unsafe extern "C" {
        // libsystem_sandbox, part of libSystem: `int sandbox_check(pid_t, const char *operation, enum sandbox_filter_type, ...)`
        pub fn sandbox_check(pid: libc::pid_t, operation: *const c_char, filter_type: c_int, ...) -> c_int;
        pub static SANDBOX_CHECK_NO_REPORT: c_int;
    }
    pub const SANDBOX_FILTER_NONE: c_int = 0;
    pub const SANDBOX_FILTER_PATH: c_int = 1;
}

#[cfg(target_os = "macos")]
fn kill_in_sandbox(mark: &Path, decoy: &Path) -> usize {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let (Ok(mark), Ok(decoy)) = (CString::new(mark.as_os_str().as_bytes()), CString::new(decoy.as_os_str().as_bytes())) else { return 0 };
    let op = c"file-read-data";
    // SAFETY: read-only queries about other processes; the strings outlive the calls
    let in_turn = |pid: libc::pid_t| unsafe {
        let path = sys::SANDBOX_FILTER_PATH | sys::SANDBOX_CHECK_NO_REPORT;
        sys::sandbox_check(pid, std::ptr::null(), sys::SANDBOX_FILTER_NONE) == 1
            && sys::sandbox_check(pid, op.as_ptr(), path, decoy.as_ptr()) == 1
            && sys::sandbox_check(pid, op.as_ptr(), path, mark.as_ptr()) == 0
    };
    let me = std::process::id() as libc::pid_t;
    let mut killed = std::collections::HashSet::new();
    for _ in 0..50 {
        let found: Vec<libc::pid_t> = all_pids().into_iter().filter(|&p| p > 1 && p != me && in_turn(p)).collect();
        if found.is_empty() {
            break;
        }
        // SAFETY: signals only to processes that are in this turn's sandbox
        unsafe {
            for &p in &found {
                libc::kill(p, libc::SIGSTOP);
            }
            for &p in &found {
                libc::kill(p, libc::SIGKILL);
            }
        }
        killed.extend(found);
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    killed.len()
}

#[cfg(target_os = "macos")]
fn all_pids() -> Vec<libc::pid_t> {
    // SAFETY: the first call sizes the list, the second fills a buffer of the size it is told
    unsafe {
        let n = libc::proc_listallpids(std::ptr::null_mut(), 0);
        if n <= 0 {
            return Vec::new();
        }
        let mut buf = vec![0 as libc::pid_t; n as usize + 64];
        let got = libc::proc_listallpids(buf.as_mut_ptr().cast(), (buf.len() * std::mem::size_of::<libc::pid_t>()) as libc::c_int);
        buf.truncate(got.max(0) as usize);
        buf
    }
}

// Guest turns run only on macOS (`engine::guest_refusal`): there is no wall sandbox to look into elsewhere.
#[cfg(not(target_os = "macos"))]
fn kill_in_sandbox(_mark: &Path, _decoy: &Path) -> usize {
    0
}
