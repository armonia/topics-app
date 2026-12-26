//! `server/lib/available-memory.ts`: what new work can take on this machine.

use crate::ports::AvailableMemoryDeps;

use super::util::{captures, number_in, re};

const MB: f64 = 1024.0 * 1024.0;

/// `MemAvailable` of /proc/meminfo, in MB.
pub fn parse_linux_memory(text: &str) -> Option<f64> {
    let m = captures(r"(?mR)^MemAvailable:\s+([0-9]+)\s*kB", text)?;
    let kb: f64 = m.get(1)?.as_str().parse().ok()?;
    Some((kb / 1024.0).floor())
}

/// `readFileSync(path, "utf8")`, `None` when absent or unreadable.
pub fn read_text_sync(path: &str) -> Option<String> {
    std::fs::read(path).ok().map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
}

/// The cgroup v2 line of /proc/self/cgroup.
pub fn parse_cgroup_v2_path(text: &str) -> Option<String> {
    let pattern = format!("(?mR)^0::(/[^{}]*)$", super::util::SPACE);
    captures(&pattern, text).and_then(|m| m.get(1)).map(|m| m.as_str().to_string())
}

#[derive(Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Cgroup2Mount {
    pub root: String,
    pub mount_point: String,
}

fn decode_escapes(field: &str) -> String {
    let Some(pattern) = re(r"\\([0-7]{3})") else { return field.to_string() };
    pattern
        .replace_all(field, |c: &regex::Captures| {
            u32::from_str_radix(&c[1], 8).ok().and_then(char::from_u32).map(String::from).unwrap_or_default()
        })
        .into_owned()
}

/// Root and mount point of the cgroup2 filesystem, from /proc/self/mountinfo.
pub fn parse_cgroup2_mount(text: &str) -> Option<Cgroup2Mount> {
    for line in text.split('\n') {
        let Some(sep) = line.find(" - ") else { continue };
        if line[sep + 3..].split(' ').next() != Some("cgroup2") {
            continue;
        }
        let fields: Vec<&str> = line[..sep].split(' ').collect();
        if fields.len() >= 5 {
            return Some(Cgroup2Mount { root: decode_escapes(fields[3]), mount_point: decode_escapes(fields[4]) });
        }
    }
    None
}

fn group_headroom(read: &dyn Fn(&str) -> Option<String>, dir: &str) -> Option<f64> {
    let limit = |file: &str| -> Option<f64> {
        let text = read(&format!("{dir}/{file}"))?;
        let text = crate::jsx::trim(&text);
        (!text.is_empty() && text.bytes().all(|b| b.is_ascii_digit())).then(|| text.parse().ok()).flatten()
    };
    let limits: Vec<f64> = [limit("memory.high"), limit("memory.max")].into_iter().flatten().collect();
    let tightest = limits.into_iter().reduce(f64::min)?;
    let current = limit("memory.current")?;
    let stat = read(&format!("{dir}/memory.stat")).unwrap_or_default();
    let inactive = number_in(r"(?mR)^inactive_file ([0-9]+)$", &stat).unwrap_or(0.0);
    Some((tightest - current + inactive).max(0.0))
}

/// The tightest headroom along this process's cgroup v2 branch, in bytes.
pub fn cgroup_headroom_bytes(read: &dyn Fn(&str) -> Option<String>) -> Option<f64> {
    let own_text = read("/proc/self/cgroup").filter(|t| !t.is_empty());
    let mount_text = read("/proc/self/mountinfo").filter(|t| !t.is_empty());
    let own = own_text.and_then(|t| parse_cgroup_v2_path(&t))?;
    let mount = mount_text.and_then(|t| parse_cgroup2_mount(&t))?;
    let root = if mount.root == "/" { "" } else { mount.root.as_str() };
    if !root.is_empty() && own != root && !own.starts_with(&format!("{root}/")) {
        return None;
    }
    let parts: Vec<&str> = own.get(root.len()..).unwrap_or("").split('/').filter(|p| !p.is_empty()).collect();
    let base = mount.mount_point.strip_suffix('/').unwrap_or(&mount.mount_point);
    (1..=parts.len())
        .rev()
        .filter_map(|depth| group_headroom(read, &format!("{base}/{}", parts[..depth].join("/"))))
        .reduce(f64::min)
}

/// The host's `MemAvailable`, capped by the headroom of the cgroup Topics runs in, in MB.
pub fn read_linux_available_mb(read: &dyn Fn(&str) -> Option<String>) -> Option<f64> {
    let meminfo = read("/proc/meminfo").filter(|t| !t.is_empty())?;
    let host = parse_linux_memory(&meminfo)?;
    Some(match cgroup_headroom_bytes(read) {
        Some(headroom) => host.min((headroom / MB).floor()),
        None => host,
    })
}

/// Free + inactive + speculative + purgeable pages of `vm_stat`, in MB.
pub fn parse_vm_stat(text: &str) -> Option<f64> {
    let size = number_in(r"page size of ([0-9]+) bytes", text)?;
    let pages = |label: &str| number_in(&format!(r"(?mR)^{label}:\s+([0-9]+)\."), text).unwrap_or(f64::NAN);
    let purgeable = pages("Pages purgeable");
    let total = pages("Pages free")
        + pages("Pages inactive")
        + pages("Pages speculative")
        + if purgeable.is_nan() { 0.0 } else { purgeable };
    total.is_finite().then(|| ((total * size) / MB).floor())
}

/// `readAvailableMemoryMb` (and its off-loop twin: here the caller runs it in `spawn_blocking`).
pub fn read_available_memory_mb(deps: &dyn AvailableMemoryDeps) -> Option<f64> {
    match deps.platform() {
        "linux" => read_linux_available_mb(&|path| deps.read(path)),
        "darwin" => deps.read_vm_stat().filter(|t| !t.is_empty()).and_then(|t| parse_vm_stat(&t)),
        "win32" => deps.free_bytes().filter(|b| b.is_finite() && *b > 0.0).map(|b| (b / MB).floor()),
        _ => None,
    }
}
