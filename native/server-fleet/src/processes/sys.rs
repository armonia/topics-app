//! Signals, the only thing here that differs between systems.

/// The signals the server sends.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Signal {
    Term,
    Kill,
}

/// `process.kill(pid, signal)`: a negative pid is a process group.
#[cfg(unix)]
pub fn signal(pid: i64, signal: Signal) -> bool {
    let number = match signal {
        Signal::Term => libc::SIGTERM,
        Signal::Kill => libc::SIGKILL,
    };
    // 0 would signal the server's own group and -1 everything it may signal.
    match libc::pid_t::try_from(pid) {
        // SAFETY: kill(2) takes plain integers.
        Ok(pid) if pid != 0 && pid != -1 => unsafe { libc::kill(pid, number) == 0 },
        _ => false,
    }
}

/// `process.kill(pid, 0)`.
#[cfg(unix)]
pub fn reachable(pid: i64) -> bool {
    match libc::pid_t::try_from(pid) {
        // SAFETY: kill(2) takes plain integers; signal 0 only checks.
        Ok(pid) => unsafe { libc::kill(pid, 0) == 0 },
        Err(_) => false,
    }
}

#[cfg(windows)]
fn with_process(pid: i64, access: u32, act: impl FnOnce(windows_sys::Win32::Foundation::HANDLE) -> bool) -> bool {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::OpenProcess;
    let Ok(pid) = u32::try_from(pid) else { return false };
    // SAFETY: the handle is checked before use and closed once.
    unsafe {
        let handle = OpenProcess(access, 0, pid);
        if handle.is_null() {
            return false;
        }
        let done = act(handle);
        CloseHandle(handle);
        done
    }
}

/// Windows has no groups addressed by a negative pid and no polite signal:
/// both end the one process, as Node's `process.kill` does.
#[cfg(windows)]
pub fn signal(pid: i64, _signal: Signal) -> bool {
    use windows_sys::Win32::System::Threading::{TerminateProcess, PROCESS_TERMINATE};
    // SAFETY: the handle comes from OpenProcess with the right to terminate.
    pid > 0 && with_process(pid, PROCESS_TERMINATE, |handle| unsafe { TerminateProcess(handle, 1) != 0 })
}

#[cfg(windows)]
pub fn reachable(pid: i64) -> bool {
    use windows_sys::Win32::System::Threading::{GetExitCodeProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    const STILL_ACTIVE: u32 = 259;
    with_process(pid, PROCESS_QUERY_LIMITED_INFORMATION, |handle| {
        let mut code = 0;
        // SAFETY: `code` outlives the call.
        unsafe { GetExitCodeProcess(handle, &mut code) != 0 && code == STILL_ACTIVE }
    })
}
