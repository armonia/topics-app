//! Which process of this machine holds the lease (`primary-lease-instance.ts`):
//! a nonce per process, left with the pid in a file of the data folder.

use std::path::Path;
use std::sync::OnceLock;

use serde_json::json;
use topics_server_core::js;

use super::fsx;

pub const LEASE_HOLDER_FILE: &str = "primary-lease-holder.json";

/// A random UUID v4, minted once per process.
pub fn process_nonce() -> &'static str {
    static NONCE: OnceLock<String> = OnceLock::new();
    NONCE.get_or_init(random_uuid)
}

pub fn random_uuid() -> String {
    let mut b = [0u8; 16];
    if getrandom::fill(&mut b).is_err() {
        // No random source: time and pid still tell two processes apart.
        b[..8].copy_from_slice(&js::now_ms().to_le_bytes());
        b[8..12].copy_from_slice(&std::process::id().to_le_bytes());
    }
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let hex: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}

#[cfg(unix)]
pub fn is_process_alive(pid: i64) -> bool {
    let Ok(pid) = libc::pid_t::try_from(pid) else { return false };
    // SAFETY: signal 0 only asks whether the process exists.
    if unsafe { libc::kill(pid, 0) } == 0 {
        return true;
    }
    // EPERM: the process exists and belongs to somebody else.
    std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

#[cfg(windows)]
pub fn is_process_alive(pid: i64) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ACCESS_DENIED, STILL_ACTIVE};
    use windows_sys::Win32::System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    let Ok(pid) = u32::try_from(pid) else { return false };
    // SAFETY: the handle is checked and closed; `code` is a valid out pointer.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return GetLastError() == ERROR_ACCESS_DENIED;
        }
        let mut code = 0;
        let asked = GetExitCodeProcess(handle, &mut code);
        CloseHandle(handle);
        asked != 0 && code == STILL_ACTIVE as u32
    }
}

/// The nonce the previous process of this folder held, only once it is gone.
pub fn predecessor_nonce(file: &Path, alive: &dyn Fn(i64) -> bool, self_pid: i64) -> Option<String> {
    let raw = fsx::read_json(file)?;
    let nonce = raw.get("nonce")?.as_str().filter(|n| !n.is_empty())?;
    let pid = fsx::integer(raw.get("pid")?)?;
    (pid == self_pid || !alive(pid)).then(|| nonce.to_string())
}

/// Best effort: a failure costs the next restart a wait, never this process its lease.
pub fn record_lease_holder(file: &Path, nonce: &str, pid: i64, log: &dyn Fn(&str)) {
    let written = file
        .parent()
        .map_or(Ok(()), std::fs::create_dir_all)
        .and_then(|()| fsx::write_atomic(file, js::stringify(&json!({ "nonce": nonce, "pid": pid })).as_bytes()));
    if let Err(error) = written {
        log(&format!("[primary-lease] could not write {LEASE_HOLDER_FILE}: the next restart waits like a stranger ({error})"));
    }
}
