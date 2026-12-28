//! Who started a live process, as its own environment says. The half of
//! `server/lib/detached-lineage.ts` that every crate needs: the runner of the
//! checks writes the mark, the metering and the orphan round read it.

const MARKER: &[u8] = b"TOPICS_SESSION_KEY=";

/// The env variable every check run of the server carries.
pub const CHECK_RUN_ENV: &str = "TOPICS_CHECK_RUN";

/// The marker in a NUL separated environment block.
pub fn session_key_in_env(block: &[u8]) -> Option<String> {
    let value = block.split(|b| *b == 0).find_map(|entry| entry.strip_prefix(MARKER))?;
    (!value.is_empty()).then(|| String::from_utf8_lossy(value).into_owned())
}

/// The environment block of a live process of ours: Linux and macOS.
fn read_env_block(pid: i64) -> Option<Vec<u8>> {
    #[cfg(target_os = "linux")]
    return std::fs::read(format!("/proc/{pid}/environ")).ok();
    #[cfg(target_os = "macos")]
    {
        let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, i32::try_from(pid).ok()?];
        let mut buffer = vec![0u8; 256 * 1024];
        let mut size = buffer.len();
        // SAFETY: the kernel writes at most `size` bytes into the buffer.
        let failed = unsafe { libc::sysctl(mib.as_mut_ptr(), 3, buffer.as_mut_ptr().cast(), &mut size, std::ptr::null_mut(), 0) } != 0;
        // argc, path, argv and environment, all NUL separated: only the environment has the marker.
        (!failed).then(|| buffer.get(4..size).map(<[u8]>::to_vec)).flatten()
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = pid;
        None
    }
}

/// `TOPICS_SESSION_KEY` of a live process of ours.
pub fn read_env_session_key(pid: i64) -> Option<String> {
    read_env_block(pid).and_then(|block| session_key_in_env(&block))
}

/// Who started a process, when it was Topics: `"check"` or `"agent"`.
pub fn origin_in_env(block: &[u8]) -> Option<&'static str> {
    let check = |entry: &[u8]| entry.strip_prefix(CHECK_RUN_ENV.as_bytes()).is_some_and(|rest| rest.starts_with(b"="));
    if block.split(|b| *b == 0).any(check) {
        return Some("check");
    }
    session_key_in_env(block).map(|_| "agent")
}

/// Who started a live process, as far as its own environment says.
pub fn read_env_origin(pid: i64) -> Option<&'static str> {
    read_env_block(pid).and_then(|block| origin_in_env(&block))
}
