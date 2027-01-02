//! How many files the server may hold open.
//!
//! Every chat, terminal, database connection and watched folder takes some. A program the Mac opens from the Finder
//! starts at 256 and most Linux services at 1,024, while the system allows far more to whoever asks. Bun asked by
//! itself as it started, so the server on it never had to; past the limit nothing opens any more, the database first.

/// What `scripts/start-prod.sh` asks for too.
#[cfg(unix)]
const WANTED: libc::rlim_t = 65_536;

/// Raises the limit as far as [`WANTED`] and the system allow, never lowers it. Answers what it is now.
#[cfg(unix)]
pub fn raise_limit() -> std::io::Result<u64> {
    let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    // SAFETY: the system fills a struct of ours.
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    let wanted = WANTED.min(limit.rlim_max);
    if limit.rlim_cur < wanted {
        let raised = libc::rlimit { rlim_cur: wanted, rlim_max: limit.rlim_max };
        // SAFETY: the system reads a struct of ours.
        if unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &raised) } != 0 {
            return Err(std::io::Error::last_os_error());
        }
        limit.rlim_cur = wanted;
    }
    Ok(limit.rlim_cur as u64)
}
