//! JavaScript arithmetic and string behaviour the area relies on.

/// `Math.round`: half goes up, also for negative numbers.
pub fn js_round(n: f64) -> f64 {
    let floor = n.floor();
    if n - floor >= 0.5 {
        floor + 1.0
    } else {
        floor
    }
}

/// `Number.prototype.toFixed`: an exact tie goes away from zero (Rust goes to even).
pub fn to_fixed(n: f64, digits: usize) -> String {
    if !n.is_finite() {
        return topics_server_core::js::number(n);
    }
    let scale = 10f64.powi(digits as i32);
    let magnitude = n.abs();
    // A tie is exact only when the number is a multiple of 2^-(digits+1).
    let binary = magnitude * 2f64.powi(digits as i32 + 1);
    let tie = binary.fract() == 0.0 && (magnitude * scale).fract() == 0.5;
    let text = if tie { format!("{:.*}", digits, ((magnitude * scale).floor() + 1.0) / scale) } else { format!("{magnitude:.digits$}") };
    if n < 0.0 {
        format!("-{text}")
    } else {
        text
    }
}

/// `Number(string)`.
pub fn js_number(text: &str) -> f64 {
    let t = text.trim_matches(is_js_space);
    if t.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [("0x", 16), ("0X", 16), ("0b", 2), ("0B", 2), ("0o", 8), ("0O", 8)] {
        if let Some(digits) = t.strip_prefix(prefix) {
            if digits.is_empty() {
                return f64::NAN;
            }
            return digits.chars().try_fold(0.0, |total, c| c.to_digit(radix).map(|d| total * f64::from(radix) + f64::from(d))).unwrap_or(f64::NAN);
        }
    }
    match t {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    // Rust also reads "inf" and "nan", which JavaScript does not.
    if !t.chars().all(|c| c.is_ascii_digit() || matches!(c, '.' | 'e' | 'E' | '+' | '-')) {
        return f64::NAN;
    }
    t.parse().unwrap_or(f64::NAN)
}

/// The white space `String.prototype.trim` removes.
pub fn is_js_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

pub fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_space)
}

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
