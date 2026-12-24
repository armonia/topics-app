//! The readings of this machine that `GET /api/version` reports:
//! `server/lib/available-memory.ts`, `cpu-busy.ts`, `worktree-disk.ts`, and what
//! `os.hostname()` and `os.cpus()` give Bun.

use std::path::Path;

const MB: u64 = 1024 * 1024;

/// `MemAvailable` of /proc/meminfo, in MB.
pub fn parse_meminfo(text: &str) -> Option<u64> {
    let line = text.lines().find_map(|l| l.strip_prefix("MemAvailable:"))?;
    let kb: u64 = line.trim().strip_suffix("kB")?.trim().parse().ok()?;
    Some(kb / 1024)
}

/// Reclaimable memory from `vm_stat`, in MB.
pub fn parse_vm_stat(text: &str) -> Option<u64> {
    let size: u64 = text.split("page size of ").nth(1)?.split_whitespace().next()?.parse().ok()?;
    let pages = |label: &str| -> Option<u64> {
        let rest = text.lines().find_map(|l| l.strip_prefix(label)?.strip_prefix(':'))?;
        rest.trim().strip_suffix('.')?.parse().ok()
    };
    let total = pages("Pages free")? + pages("Pages inactive")? + pages("Pages speculative")? + pages("Pages purgeable").unwrap_or(0);
    Some(total * size / MB)
}

/// Root and mount point of cgroup2, from /proc/self/mountinfo.
fn cgroup2_mount(text: &str) -> Option<(String, String)> {
    let unescape = |field: &str| {
        let mut out = field.to_string();
        for (code, c) in [("\\040", " "), ("\\011", "\t"), ("\\012", "\n"), ("\\134", "\\")] {
            out = out.replace(code, c);
        }
        out
    };
    text.lines().find_map(|line| {
        let (left, right) = line.split_once(" - ")?;
        if right.split(' ').next() != Some("cgroup2") {
            return None;
        }
        let fields: Vec<&str> = left.split(' ').collect();
        Some((unescape(fields.get(3)?), unescape(fields.get(4)?)))
    })
}

/// What one group may still take, in bytes; `None` when it sets no limit.
fn group_headroom(read: &dyn Fn(&str) -> Option<String>, dir: &str) -> Option<u64> {
    let figure = |file: &str| -> Option<u64> { read(&format!("{dir}/{file}"))?.trim().parse().ok() };
    let limit = [figure("memory.high"), figure("memory.max")].into_iter().flatten().min()?;
    let current = figure("memory.current")?;
    let inactive = read(&format!("{dir}/memory.stat")).and_then(|t| t.lines().find_map(|l| l.strip_prefix("inactive_file ")?.parse::<u64>().ok()));
    Some(limit.saturating_add(inactive.unwrap_or(0)).saturating_sub(current))
}

/// The tightest headroom along this process's cgroup v2 branch.
fn cgroup_headroom(read: &dyn Fn(&str) -> Option<String>) -> Option<u64> {
    let own = read("/proc/self/cgroup")?.lines().find_map(|l| l.strip_prefix("0::").filter(|p| p.starts_with('/')).map(String::from))?;
    let (root, mount) = cgroup2_mount(&read("/proc/self/mountinfo")?)?;
    let root = if root == "/" { String::new() } else { root };
    if !root.is_empty() && own != root && !own.starts_with(&format!("{root}/")) {
        return None;
    }
    let parts: Vec<&str> = own.get(root.len()..)?.split('/').filter(|p| !p.is_empty()).collect();
    let base = mount.strip_suffix('/').unwrap_or(&mount);
    (1..=parts.len()).filter_map(|depth| group_headroom(read, &format!("{base}/{}", parts[..depth].join("/")))).min()
}

/// The host's `MemAvailable`, capped by the headroom of the cgroup Topics runs in.
pub fn linux_available_mb(read: &dyn Fn(&str) -> Option<String>) -> Option<u64> {
    let host = parse_meminfo(&read("/proc/meminfo")?)?;
    Some(cgroup_headroom(read).map_or(host, |h| host.min(h / MB)))
}

/// Memory this machine can still give to new work, in MB; `None` where there is no reliable figure.
pub fn available_memory_mb() -> Option<u64> {
    #[cfg(target_os = "linux")]
    {
        linux_available_mb(&|path| std::fs::read_to_string(path).ok())
    }
    #[cfg(target_os = "macos")]
    {
        parse_vm_stat(&vm_stat()?)
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
        // SAFETY: a plain struct of integers, its size set as the call asks.
        let mut status: MEMORYSTATUSEX = unsafe { std::mem::zeroed() };
        status.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
        let ok = unsafe { GlobalMemoryStatusEx(&mut status) } != 0;
        Some(status.ullAvailPhys / MB).filter(|_| ok && status.ullAvailPhys > 0)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        None
    }
}

/// `vm_stat` with the 2 s deadline Bun gives it.
#[cfg(target_os = "macos")]
fn vm_stat() -> Option<String> {
    use std::io::Read;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};
    let mut child = Command::new("vm_stat").stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(5)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    // A dozen lines: they fit the pipe, so the child never waited for us.
    let mut text = String::new();
    child.stdout.take()?.read_to_string(&mut text).ok()?;
    Some(text)
}

/// Busy and total time of every core since boot, in one unit.
#[derive(Clone, Copy, Debug)]
pub struct CpuCounters {
    pub busy: u64,
    pub total: u64,
}

/// The `cpu` line of /proc/stat as `os.cpus()` adds it: user, nice, system, idle, irq (not iowait, softirq, steal).
pub fn parse_proc_stat(text: &str) -> Option<CpuCounters> {
    let line = text.lines().find(|l| l.starts_with("cpu "))?;
    let f: Vec<u64> = line.split_whitespace().skip(1).map_while(|v| v.parse().ok()).collect();
    let (idle, irq) = (*f.get(3)?, *f.get(5)?);
    let total = f.first()? + f.get(1)? + f.get(2)? + idle + irq;
    (total > 0).then_some(CpuCounters { busy: total - idle, total })
}

pub fn cpu_counters() -> Option<CpuCounters> {
    #[cfg(target_os = "linux")]
    {
        parse_proc_stat(&std::fs::read_to_string("/proc/stat").ok()?)
    }
    #[cfg(target_os = "macos")]
    {
        // `HOST_CPU_LOAD_INFO`: user, system, idle, nice ticks of all cores together.
        extern "C" {
            fn mach_host_self() -> u32;
            fn host_statistics(host: u32, flavor: i32, info: *mut u32, count: *mut u32) -> i32;
        }
        let mut ticks = [0u32; 4];
        let mut count = 4u32;
        // SAFETY: flavor 3 writes `count` 32-bit ticks, and the buffer holds four.
        let ok = unsafe { host_statistics(mach_host_self(), 3, ticks.as_mut_ptr(), &mut count) } == 0;
        let [user, system, idle, nice] = ticks.map(u64::from);
        let total = user + system + idle + nice;
        (ok && total > 0).then_some(CpuCounters { busy: total - idle, total })
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::FILETIME;
        use windows_sys::Win32::System::Threading::GetSystemTimes;
        let zero = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
        let (mut idle, mut kernel, mut user) = (zero, zero, zero);
        // SAFETY: three out-structs of two integers each.
        let ok = unsafe { GetSystemTimes(&mut idle, &mut kernel, &mut user) } != 0;
        let ticks = |t: FILETIME| (u64::from(t.dwHighDateTime) << 32) | u64::from(t.dwLowDateTime);
        // The kernel time includes the idle time.
        let total = ticks(kernel) + ticks(user);
        (ok && total > 0).then(|| CpuCounters { busy: total.saturating_sub(ticks(idle)), total })
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        None
    }
}

/// Free space of the volume `path` is (or will be born) on, in GB of 1e9 bytes.
pub fn free_gb(path: &Path) -> Option<f64> {
    path.ancestors().find_map(free_bytes).map(|bytes| bytes / 1e9)
}

fn free_bytes(path: &Path) -> Option<f64> {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        let name = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
        // SAFETY: a NUL-terminated path and a zeroed out-struct.
        let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
        if unsafe { libc::statvfs(name.as_ptr(), &mut stat) } != 0 {
            return None;
        }
        #[allow(clippy::unnecessary_cast)] // the widths differ per system
        Some(stat.f_frsize as f64 * stat.f_bavail as f64)
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
        let name: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
        let mut available = 0u64;
        // SAFETY: a NUL-terminated path; the two totals are not asked.
        let ok = unsafe { GetDiskFreeSpaceExW(name.as_ptr(), &mut available, std::ptr::null_mut(), std::ptr::null_mut()) } != 0;
        ok.then_some(available as f64)
    }
}

pub fn hostname() -> String {
    #[cfg(unix)]
    {
        let mut buffer = [0u8; 256];
        // SAFETY: the buffer and its length.
        if unsafe { libc::gethostname(buffer.as_mut_ptr().cast(), buffer.len()) } != 0 {
            return String::new();
        }
        let end = buffer.iter().position(|b| *b == 0).unwrap_or(buffer.len());
        String::from_utf8_lossy(&buffer[..end]).into_owned()
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::SystemInformation::{ComputerNamePhysicalDnsHostname, GetComputerNameExW};
        let mut buffer = [0u16; 256];
        let mut len = buffer.len() as u32;
        // SAFETY: the buffer and its length in characters.
        if unsafe { GetComputerNameExW(ComputerNamePhysicalDnsHostname, buffer.as_mut_ptr(), &mut len) } == 0 {
            return String::new();
        }
        String::from_utf16_lossy(&buffer[..(len as usize).min(buffer.len())])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn linux_memory_is_capped_by_the_cgroup() {
        let files = |path: &str| {
            let text = match path {
                "/proc/meminfo" => "MemTotal: 9 kB\nMemAvailable:    4096000 kB\n",
                "/proc/self/cgroup" => "0::/system.slice/topics.service\n",
                "/proc/self/mountinfo" => "29 23 0:26 / /sys/fs/cgroup rw shared:4 - cgroup2 cgroup2 rw\n",
                "/sys/fs/cgroup/system.slice/memory.max" => "max\n",
                "/sys/fs/cgroup/system.slice/topics.service/memory.high" => "2097152000\n",
                "/sys/fs/cgroup/system.slice/topics.service/memory.current" => "1048576000\n",
                _ => return None,
            };
            Some(text.to_string())
        };
        assert_eq!(linux_available_mb(&files), Some(1000));
    }

    #[test]
    fn vm_stat_and_proc_stat() {
        let text = "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 64.\nPages inactive:  64.\nPages speculative: 64.\n";
        assert_eq!(parse_vm_stat(text), Some(3));
        let cpu = parse_proc_stat("cpu  10 0 10 70 99 10 5 5\ncpu0 1 2\n").unwrap();
        assert_eq!((cpu.busy, cpu.total), (30, 100));
    }

    #[test]
    fn this_machine_answers() {
        assert!(!hostname().is_empty());
        assert!(free_gb(&std::env::temp_dir().join("not/yet/there")).is_some_and(|gb| gb > 0.0));
        assert!(cpu_counters().is_some());
    }
}
