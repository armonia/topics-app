//! JavaScript arithmetic and string behaviour the area relies on.

pub use topics_server_js::round as js_round;

pub use topics_server_js::to_fixed;

pub use topics_server_js::string_to_number as js_number;


pub use topics_server_js::js_trim;

/// `path.join` of POSIX: empty parts dropped, `.`, `..` and repeated slashes resolved.
pub fn node_join(parts: &[&str]) -> String {
    let joined = parts.iter().filter(|p| !p.is_empty()).copied().collect::<Vec<_>>().join("/");
    if joined.is_empty() {
        return ".".into();
    }
    let absolute = joined.starts_with('/');
    let trailing = joined.ends_with('/');
    let mut out: Vec<&str> = Vec::new();
    for part in joined.split('/') {
        match part {
            "" | "." => {}
            ".." => match out.last() {
                Some(&last) if last != ".." => {
                    out.pop();
                }
                _ if !absolute => out.push(".."),
                _ => {}
            },
            other => out.push(other),
        }
    }
    let mut path = out.join("/");
    if path.is_empty() && !absolute {
        path.push('.');
    }
    if trailing && !path.is_empty() {
        path.push('/');
    }
    if absolute {
        path.insert(0, '/');
    }
    path
}

pub fn now_ms() -> f64 {
    topics_server_core::js::now_ms() as f64
}

/// Creates a directory and its missing parents with `mode` (ignored on Windows).
pub fn make_dirs(path: &std::path::Path, mode: u32) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, mode);
    let _ = mode;
    builder.create(path)
}

/// `writeFileSync(path, data, {mode})`: the mode applies only when the file is created.
pub fn write_with_mode(path: &std::path::Path, data: &[u8], mode: u32, exclusive: bool) -> std::io::Result<()> {
    use std::io::Write;
    let mut options = std::fs::OpenOptions::new();
    options.write(true);
    if exclusive {
        options.create_new(true);
    } else {
        options.create(true).truncate(true);
    }
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, mode);
    let _ = mode;
    options.open(path)?.write_all(data)
}

pub fn chmod(path: &std::path::Path, mode: u32) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
    }
    #[cfg(not(unix))]
    {
        let _ = (path, mode);
        Ok(())
    }
}

pub fn lock<T>(mutex: &std::sync::Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}
