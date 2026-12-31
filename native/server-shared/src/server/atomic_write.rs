//! `scripts/lib/state/atomic-write.ts`: a temp next to the file, then a rename, so a
//! reader sees the old file or the new one, never a truncated one.

use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use topics_server_core::js;

static SEQ: AtomicU64 = AtomicU64::new(0);

/// `<file>.tmp.<pid>.<epochMs>.<seq>`: the usage store's cleanup reads it.
pub fn atomic_temp_path(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(format!(".tmp.{}.{}.{}", std::process::id(), js::now_ms(), SEQ.fetch_add(1, Ordering::Relaxed) + 1));
    PathBuf::from(name)
}

fn create(tmp: &Path, data: &[u8], mode: Option<u32>) -> io::Result<()> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    if let Some(mode) = mode {
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, mode);
    }
    options.open(tmp)?.write_all(data)?;
    // Whatever the umask: the file is never visible with other bits.
    #[cfg(unix)]
    if let Some(mode) = mode {
        std::fs::set_permissions(tmp, std::os::unix::fs::PermissionsExt::from_mode(mode))?;
    }
    #[cfg(not(unix))]
    let _ = mode;
    Ok(())
}

pub fn write_file_atomic(path: &Path, data: &[u8], mode: Option<u32>) -> io::Result<()> {
    let tmp = atomic_temp_path(path);
    let done = create(&tmp, data, mode).and_then(|()| std::fs::rename(&tmp, path));
    if done.is_err() {
        // Never created, or already renamed.
        let _ = std::fs::remove_file(&tmp);
    }
    done
}
