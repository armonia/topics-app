//! `lib/{hook-auth,strip-ctrl,json-body,real-path}.ts`.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

use super::js;

/// The `Host` header names this machine.
pub fn is_loopback_host(host: Option<&str>) -> bool {
    let host = host.unwrap_or("").to_lowercase();
    host.starts_with("localhost") || host.starts_with("127.0.0.1") || host.starts_with("[::1]")
}

/// The request's bearer equals `token`, compared in constant time.
pub fn bearer_matches(authorization: Option<&str>, token: Option<&str>) -> bool {
    let Some(token) = token.filter(|t| !t.is_empty()) else { return false };
    let Some(header) = authorization else { return false };
    let Some((scheme, rest)) = header.split_at_checked(6) else { return false };
    let value = rest.trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    let well_formed = scheme.eq_ignore_ascii_case("bearer")
        && value.len() < rest.len()
        && !value.is_empty()
        && value.bytes().all(|b| b.is_ascii_alphanumeric());
    well_formed && js::same_bytes(value.as_bytes(), token.as_bytes())
}

/// Drops every control character and trims; `None` for what is not a string.
pub fn strip_ctrl(input: &Value) -> Option<String> {
    let text: String = input.as_str()?.chars().filter(|c| !matches!(c, '\0'..='\x1f' | '\x7f')).collect();
    Some(js::trim(&text).to_string())
}

pub fn strip_ctrl_or_null(input: &Value) -> Option<String> {
    strip_ctrl(input).filter(|s| !s.is_empty())
}

/// The JSON body as a plain object; anything else reads as `{}`.
pub fn read_json_object(body: &[u8]) -> Map<String, Value> {
    match serde_json::from_str(&String::from_utf8_lossy(body)) {
        Ok(Value::Object(map)) => map,
        _ => Map::new(),
    }
}

/// Resolves symlinks even when the last entries do not exist yet; `None` for a
/// dangling link or anything that cannot be resolved.
pub fn real_path_for_new_entry(cwd: &Path, input: &str) -> Option<PathBuf> {
    let mut ancestor = js::resolve(cwd, input);
    let mut missing = Vec::new();
    loop {
        match fs::canonicalize(&ancestor) {
            Ok(mut real) => {
                real.extend(missing.iter().rev());
                return Some(real);
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {
                match fs::symlink_metadata(&ancestor) {
                    Ok(_) => return None,
                    Err(stat) if stat.kind() == ErrorKind::NotFound => {}
                    Err(_) => return None,
                }
                missing.push(ancestor.file_name()?.to_os_string());
                if !ancestor.pop() {
                    return None;
                }
            }
            Err(_) => return None,
        }
    }
}
