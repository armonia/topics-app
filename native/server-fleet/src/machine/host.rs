//! What `node:os` answers, per system. Nothing here spawns a process.

use super::cpu::CoreTimes;

/// `process.platform`.
pub fn platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

/// `os.arch()`.
pub fn arch() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        "x86" => "ia32",
        other => other,
    }
}

/// `os.hostname()`. A debug build takes the name a test gives, so that two
/// servers on one computer are two computers.
#[cfg(unix)]
pub fn hostname() -> String {
    #[cfg(debug_assertions)]
    if let Ok(name) = std::env::var("TOPICS_BENCH_HOSTNAME") {
        return name;
    }
    let mut buffer = [0u8; 257];
    // Safety: the length passed leaves the last byte as the terminator.
    let failed = unsafe { libc::gethostname(buffer.as_mut_ptr().cast(), buffer.len() - 1) } != 0;
    let end = buffer.iter().position(|b| *b == 0).unwrap_or(0);
    if failed {
        String::new()
    } else {
        String::from_utf8_lossy(&buffer[..end]).into_owned()
    }
}

#[cfg(windows)]
pub fn hostname() -> String {
    use windows_sys::Win32::System::SystemInformation::{ComputerNamePhysicalDnsHostname, GetComputerNameExW};
    let mut buffer = [0u16; 256];
    let mut length = buffer.len() as u32;
    // Safety: `length` is the size of `buffer`.
    let done = unsafe { GetComputerNameExW(ComputerNamePhysicalDnsHostname, buffer.as_mut_ptr(), &mut length) } != 0;
    if done {
        String::from_utf16_lossy(&buffer[..(length as usize).min(buffer.len())])
    } else {
        String::new()
    }
}

/// `os.cpus().map(c => c.times)`.
#[cfg(target_os = "linux")]
pub fn cpu_times() -> Option<Vec<CoreTimes>> {
    let stat = std::fs::read_to_string("/proc/stat").ok()?;
    let cores = stat.lines().filter(|l| l.strip_prefix("cpu").is_some_and(|r| r.starts_with(|c: char| c.is_ascii_digit())));
    Some(
        cores
            .map(|line| {
                let n: Vec<f64> = line.split_whitespace().skip(1).map(|v| v.parse().unwrap_or(0.0)).collect();
                let at = |i: usize| n.get(i).copied().unwrap_or(0.0);
                // user nice system idle iowait irq, as libuv reads them.
                CoreTimes { user: at(0), nice: at(1), sys: at(2), idle: at(3), irq: at(5) }
            })
            .collect(),
    )
}

#[cfg(target_os = "macos")]
pub fn cpu_times() -> Option<Vec<CoreTimes>> {
    extern "C" {
        static mach_task_self_: u32;
        fn mach_host_self() -> u32;
        fn host_processor_info(host: u32, flavor: i32, cpus: *mut u32, info: *mut *mut i32, count: *mut u32) -> i32;
        fn vm_deallocate(task: u32, address: usize, size: usize) -> i32;
        fn mach_port_deallocate(task: u32, name: u32) -> i32;
    }
    const PROCESSOR_CPU_LOAD_INFO: i32 = 2;
    const STATES: usize = 4;
    let (mut cpus, mut info, mut count) = (0u32, std::ptr::null_mut::<i32>(), 0u32);
    // Safety: the kernel fills `info` with `count` integers that are freed below.
    unsafe {
        let host = mach_host_self();
        let status = host_processor_info(host, PROCESSOR_CPU_LOAD_INFO, &mut cpus, &mut info, &mut count);
        mach_port_deallocate(mach_task_self_, host);
        if status != 0 || info.is_null() {
            return None;
        }
        let values = std::slice::from_raw_parts(info, count as usize);
        // user, system, idle, nice.
        let cores = values.chunks_exact(STATES).map(|c| CoreTimes { user: f64::from(c[0] as u32), sys: f64::from(c[1] as u32), idle: f64::from(c[2] as u32), nice: f64::from(c[3] as u32), irq: 0.0 }).collect();
        vm_deallocate(mach_task_self_, info as usize, count as usize * std::mem::size_of::<i32>());
        Some(cores)
    }
}

/// One entry per core, each an equal share of the machine's counters: only the
/// sum and the core count are read.
#[cfg(windows)]
pub fn cpu_times() -> Option<Vec<CoreTimes>> {
    use windows_sys::Win32::Foundation::FILETIME;
    use windows_sys::Win32::System::Threading::GetSystemTimes;
    let zero = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
    let (mut idle, mut kernel, mut user) = (zero, zero, zero);
    // Safety: three valid output pointers.
    if unsafe { GetSystemTimes(&mut idle, &mut kernel, &mut user) } == 0 {
        return None;
    }
    let ticks = |t: FILETIME| (u64::from(t.dwHighDateTime) << 32 | u64::from(t.dwLowDateTime)) as f64;
    let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1);
    let share = |v: f64| v / cores as f64;
    // Kernel time includes idle time.
    let one = CoreTimes { user: share(ticks(user)), sys: share(ticks(kernel) - ticks(idle)), idle: share(ticks(idle)), nice: 0.0, irq: 0.0 };
    Some(vec![one; cores])
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
pub fn cpu_times() -> Option<Vec<CoreTimes>> {
    None
}

/// Total and free physical memory (`os.totalmem`, `os.freemem`).
#[cfg(target_os = "linux")]
pub fn memory_bytes() -> Option<(f64, f64)> {
    let text = std::fs::read_to_string("/proc/meminfo").ok()?;
    let kb = |name: &str| text.lines().find_map(|l| l.strip_prefix(name)?.split_whitespace().next()?.parse::<f64>().ok());
    Some((kb("MemTotal:")? * 1024.0, kb("MemAvailable:").unwrap_or(0.0) * 1024.0))
}

#[cfg(target_os = "macos")]
pub fn memory_bytes() -> Option<(f64, f64)> {
    let mut total = 0u64;
    let mut size = std::mem::size_of::<u64>();
    // Safety: `size` is the size of `total`.
    let failed = unsafe { libc::sysctlbyname(c"hw.memsize".as_ptr(), (&raw mut total).cast(), &mut size, std::ptr::null_mut(), 0) } != 0;
    // Free memory is read by the dispatcher's gate on this system, not here.
    (!failed).then_some((total as f64, 0.0))
}

#[cfg(windows)]
pub fn memory_bytes() -> Option<(f64, f64)> {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    // Safety: a zeroed structure with its length set is what the call expects.
    unsafe {
        let mut status: MEMORYSTATUSEX = std::mem::zeroed();
        status.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
        (GlobalMemoryStatusEx(&mut status) != 0).then_some((status.ullTotalPhys as f64, status.ullAvailPhys as f64))
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
pub fn memory_bytes() -> Option<(f64, f64)> {
    None
}

#[cfg(target_os = "linux")]
pub fn uptime_seconds() -> f64 {
    std::fs::read_to_string("/proc/uptime").ok().and_then(|t| t.split_whitespace().next()?.parse().ok()).unwrap_or(0.0)
}

#[cfg(target_os = "macos")]
pub fn uptime_seconds() -> f64 {
    let mut boot = libc::timeval { tv_sec: 0, tv_usec: 0 };
    let mut size = std::mem::size_of::<libc::timeval>();
    // Safety: `size` is the size of `boot`.
    let failed = unsafe { libc::sysctlbyname(c"kern.boottime".as_ptr(), (&raw mut boot).cast(), &mut size, std::ptr::null_mut(), 0) } != 0;
    if failed {
        return 0.0;
    }
    (topics_server_core::js::now_ms() / 1000 - boot.tv_sec as i64).max(0) as f64
}

#[cfg(windows)]
pub fn uptime_seconds() -> f64 {
    // Safety: no arguments.
    unsafe { windows_sys::Win32::System::SystemInformation::GetTickCount64() as f64 / 1000.0 }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
pub fn uptime_seconds() -> f64 {
    0.0
}

/// `os.loadavg()`; zeros where the system has none.
pub fn load_averages() -> [f64; 3] {
    #[cfg(unix)]
    {
        let mut loads = [0f64; 3];
        // Safety: room for the three values asked.
        if unsafe { libc::getloadavg(loads.as_mut_ptr(), 3) } == 3 {
            return loads;
        }
    }
    [0.0; 3]
}

/// The one minute load; Windows reports none.
#[cfg(unix)]
pub fn load_average() -> Option<f64> {
    let mut loads = [0f64; 3];
    // Safety: room for the three values asked.
    (unsafe { libc::getloadavg(loads.as_mut_ptr(), 3) } >= 1).then_some(loads[0])
}

#[cfg(not(unix))]
pub fn load_average() -> Option<f64> {
    None
}

/// `readVolume`: free gigabytes and used percent of the volume `path` is, or
/// will be, born on. `None` when nothing can be read: not measured, never zero.
#[cfg(unix)]
pub fn volume(path: &std::path::Path) -> Option<(f64, Option<f64>)> {
    use std::os::unix::ffi::OsStrExt;
    let found = path.ancestors().find(|p| p.exists())?;
    let name = std::ffi::CString::new(found.as_os_str().as_bytes()).ok()?;
    // Safety: `name` is terminated and `stat` is filled only on success.
    let stat = unsafe {
        let mut stat = std::mem::zeroed::<libc::statvfs>();
        (libc::statvfs(name.as_ptr(), &mut stat) == 0).then_some(stat)?
    };
    #[allow(clippy::unnecessary_cast)]
    let (size, available, blocks) = (stat.f_frsize as f64, stat.f_bavail as f64, stat.f_blocks as f64);
    let total = size * blocks;
    let pct = (total > 0.0).then(|| ((total - available * size) / total * 100.0).round());
    Some((size * available / 1e9, pct))
}

#[cfg(not(unix))]
pub fn volume(_: &std::path::Path) -> Option<(f64, Option<f64>)> {
    None
}

fn private_v4(ip: std::net::Ipv4Addr) -> bool {
    let [p, q, ..] = ip.octets();
    p == 10 || p == 127 || (p == 172 && (16..=31).contains(&q)) || (p == 192 && q == 168) || (p == 169 && q == 254) || (p == 100 && (64..=127).contains(&q))
}

/// The global IPv4 addresses of this machine's interfaces: what a provider
/// lists as the server's address.
#[cfg(unix)]
pub fn public_addresses() -> Vec<String> {
    let mut out = Vec::new();
    let mut list: *mut libc::ifaddrs = std::ptr::null_mut();
    // Safety: the list is read until its null end and freed once.
    unsafe {
        if libc::getifaddrs(&mut list) != 0 {
            return out;
        }
        let mut next = list;
        while let Some(entry) = next.as_ref() {
            if let Some(address) = entry.ifa_addr.as_ref() {
                if i32::from(address.sa_family) == libc::AF_INET {
                    let v4 = &*entry.ifa_addr.cast::<libc::sockaddr_in>();
                    let ip = std::net::Ipv4Addr::from(v4.sin_addr.s_addr.to_ne_bytes());
                    if !private_v4(ip) {
                        out.push(ip.to_string());
                    }
                }
            }
            next = entry.ifa_next;
        }
        libc::freeifaddrs(list);
    }
    out
}

#[cfg(not(unix))]
pub fn public_addresses() -> Vec<String> {
    Vec::new()
}
