//! `server/services/worktree-platform.ts`: the Windows rules, tested anywhere.

/// Windows caps a path at 260 characters unless git is told otherwise.
pub fn worktree_git_args<'a>(args: &[&'a str], windows: bool) -> Vec<&'a str> {
    let mut out = if windows { vec!["-c", "core.longpaths=true"] } else { Vec::new() };
    out.extend_from_slice(args);
    out
}

/// On Windows a folder that cannot be removed has a process inside: it stays.
pub fn removal_means_alive(code: Option<&str>, text: &str, windows: bool) -> bool {
    const BUSY: [&str; 4] = ["device or resource busy", "permission denied", "being used by another process", "access is denied"];
    let text = text.to_lowercase();
    windows && (matches!(code, Some("EBUSY" | "EPERM")) || BUSY.iter().any(|busy| text.contains(busy)))
}

/// The same question about a failed removal of our own.
pub(super) fn io_means_alive(error: &std::io::Error) -> bool {
    // ERROR_ACCESS_DENIED, ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION: the text is in the language of the system.
    cfg!(windows) && matches!(error.raw_os_error(), Some(5 | 32 | 33))
}
