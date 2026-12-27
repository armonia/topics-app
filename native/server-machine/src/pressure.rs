//! How much room the machine has, read from the system: no process is started.
//!
//! Memory is what `availableMemGB` of `server/services/dispatch-capacity.ts`
//! measures (Bun runs `vm_stat` on macOS; the same counters come from the
//! kernel here), CPU is the busy share between two readings of the tick counters
//! (`server/lib/machine-cpu.ts`).

use std::time::{SystemTime, UNIX_EPOCH};

use crate::heavy_slot::{Machine, Pressure};

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

/// (busy, total) ticks since boot, over every core.
type Ticks = (u64, u64);

const MIN_SPAN_MS: i64 = 1_000;

#[derive(Default)]
pub struct CpuSampler {
    base: Option<(Ticks, i64)>,
    last: Option<f64>,
}

impl CpuSampler {
    pub fn sample(&mut self, ticks: Option<Ticks>, at: i64) -> Option<f64> {
        let Some(ticks) = ticks.filter(|t| t.1 > 0) else { return self.last };
        let Some((base, since)) = self.base else {
            self.base = Some((ticks, at));
            return self.last;
        };
        if at - since < MIN_SPAN_MS {
            return self.last;
        }
        self.base = Some((ticks, at));
        match (ticks.0.checked_sub(base.0), ticks.1.checked_sub(base.1)) {
            (Some(busy), Some(total)) if total > 0 => {
                self.last = Some((busy as f64 / total as f64 * 100.0).round().clamp(0.0, 100.0));
                self.last
            }
            _ => self.last,
        }
    }
}

/// The real machine.
#[derive(Default)]
pub struct System {
    cpu: CpuSampler,
}

impl Machine for System {
    fn now(&self) -> i64 {
        now_ms()
    }

    fn pressure(&mut self) -> Pressure {
        // `heavy-slot-default.ts`: a test on a loaded machine measures the queue, not the load.
        if std::env::var("TOPICS_HEAVY_SLOT_PRESSURE").is_ok_and(|v| v == "off") {
            return Pressure::default();
        }
        let ticks = platform::cpu_ticks();
        Pressure {
            load_per_core: load1().filter(|load| *load > 0.0).map(|load| load / cores() as f64),
            available_mem_gb: platform::available_mem_bytes().map(|b| b as f64 / 1e9),
            cpu_pct: self.cpu.sample(ticks, now_ms()),
        }
    }

    fn alive(&self, pid: i64) -> bool {
        platform::pid_alive(pid)
    }
}

pub fn cores() -> usize {
    std::thread::available_parallelism().map_or(1, |n| n.get())
}

/// The load of the last minute; Windows has none.
fn load1() -> Option<f64> {
    #[cfg(unix)]
    {
        let mut load = [0f64; 1];
        // SAFETY: the buffer holds the one figure asked for.
        (unsafe { libc::getloadavg(load.as_mut_ptr(), 1) } == 1).then_some(load[0])
    }
    #[cfg(not(unix))]
    None
}

#[cfg(unix)]
pub fn unix_pid_alive(pid: i64) -> bool {
    let Ok(pid) = libc::pid_t::try_from(pid) else { return false };
    // SAFETY: signal 0 sends nothing, it only checks.
    let sent = unsafe { libc::kill(pid, 0) };
    sent == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

#[cfg(target_os = "linux")]
mod platform {
    pub use super::linux::{available_mem_bytes, cpu_ticks};
    pub use super::unix_pid_alive as pid_alive;
}

#[cfg(target_os = "linux")]
mod linux {
    use super::Ticks;

    const MB: u64 = 1024 * 1024;

    fn read(path: &str) -> Option<String> {
        std::fs::read_to_string(path).ok()
    }

    pub fn cpu_ticks() -> Option<Ticks> {
        let stat = read("/proc/stat")?;
        let line = stat.lines().next()?.strip_prefix("cpu ")?;
        let f: Vec<u64> = line.split_whitespace().filter_map(|v| v.parse().ok()).collect();
        // user, nice, system, idle, iowait, irq: what `os.cpus()` counts leaves iowait out.
        let busy = f.first()? + f.get(1)? + f.get(2)? + f.get(5)?;
        Some((busy, busy + f.get(3)?))
    }

    /// The host's `MemAvailable`, capped by the headroom of this process's cgroup.
    pub fn available_mem_bytes() -> Option<u64> {
        available_mb(&read).map(|mb| mb * MB).or_else(free_bytes)
    }

    /// `os.freemem()`, the fallback of the Bun server.
    fn free_bytes() -> Option<u64> {
        let meminfo = read("/proc/meminfo")?;
        meminfo_kb(&meminfo, "MemFree:").map(|kb| kb * 1024)
    }

    fn meminfo_kb(text: &str, key: &str) -> Option<u64> {
        text.lines().find_map(|l| l.strip_prefix(key))?.split_whitespace().next()?.parse().ok()
    }

    pub(super) fn available_mb(read: &dyn Fn(&str) -> Option<String>) -> Option<u64> {
        let host = meminfo_kb(&read("/proc/meminfo")?, "MemAvailable:")? / 1024;
        Some(cgroup_headroom(read).map_or(host, |h| host.min(h / MB)))
    }

    fn unescape(field: &str) -> String {
        let mut out = String::new();
        let mut rest = field;
        while let Some(at) = rest.find('\\') {
            out.push_str(&rest[..at]);
            match rest.get(at + 1..at + 4).and_then(|o| u8::from_str_radix(o, 8).ok()) {
                Some(byte) => {
                    out.push(char::from(byte));
                    rest = &rest[at + 4..];
                }
                None => {
                    out.push('\\');
                    rest = &rest[at + 1..];
                }
            }
        }
        out.push_str(rest);
        out
    }

    /// The tightest room along this process's cgroup v2 branch.
    fn cgroup_headroom(read: &dyn Fn(&str) -> Option<String>) -> Option<u64> {
        let own = read("/proc/self/cgroup")?;
        let own = own.lines().find_map(|l| l.strip_prefix("0::"))?.to_owned();
        let mounts = read("/proc/self/mountinfo")?;
        let (root, mount) = mounts.lines().find_map(|line| {
            let (before, after) = line.split_once(" - ")?;
            if after.split(' ').next()? != "cgroup2" {
                return None;
            }
            let fields: Vec<&str> = before.split(' ').collect();
            Some((unescape(fields.get(3)?), unescape(fields.get(4)?)))
        })?;
        let root = if root == "/" { String::new() } else { root };
        if !root.is_empty() && own != root && !own.starts_with(&format!("{root}/")) {
            return None;
        }
        let parts: Vec<&str> = own.get(root.len()..)?.split('/').filter(|p| !p.is_empty()).collect();
        let base = mount.strip_suffix('/').unwrap_or(&mount);
        (1..=parts.len()).filter_map(|depth| group_headroom(read, &format!("{base}/{}", parts[..depth].join("/")))).min()
    }

    fn group_headroom(read: &dyn Fn(&str) -> Option<String>, dir: &str) -> Option<u64> {
        let limit = |file: &str| read(&format!("{dir}/{file}")).and_then(|t| t.trim().parse::<u64>().ok());
        let cap = [limit("memory.high"), limit("memory.max")].into_iter().flatten().min()?;
        let current = limit("memory.current")?;
        let stat = read(&format!("{dir}/memory.stat")).unwrap_or_default();
        let inactive: u64 = stat.lines().find_map(|l| l.strip_prefix("inactive_file ")).and_then(|v| v.parse().ok()).unwrap_or(0);
        Some((cap + inactive).saturating_sub(current))
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::Ticks;
    pub use super::unix_pid_alive as pid_alive;

    /// `struct vm_statistics64` of `<mach/vm_statistics.h>`.
    #[repr(C, align(8))]
    #[derive(Default)]
    struct VmStatistics64 {
        free_count: u32,
        active_count: u32,
        inactive_count: u32,
        wire_count: u32,
        zero_fill_count: u64,
        reactivations: u64,
        pageins: u64,
        pageouts: u64,
        faults: u64,
        cow_faults: u64,
        lookups: u64,
        hits: u64,
        purges: u64,
        purgeable_count: u32,
        speculative_count: u32,
        decompressions: u64,
        compressions: u64,
        swapins: u64,
        swapouts: u64,
        compressor_page_count: u32,
        throttled_count: u32,
        external_page_count: u32,
        internal_page_count: u32,
        total_uncompressed_pages_in_compressor: u64,
    }

    const HOST_VM_INFO64: i32 = 4;
    const HOST_CPU_LOAD_INFO: i32 = 3;

    extern "C" {
        fn mach_host_self() -> u32;
        fn host_page_size(host: u32, size: *mut usize) -> i32;
        fn host_statistics(host: u32, flavor: i32, info: *mut i32, count: *mut u32) -> i32;
        fn host_statistics64(host: u32, flavor: i32, info: *mut i32, count: *mut u32) -> i32;
    }

    /// One port for the life of the process: each `mach_host_self` adds a reference.
    fn host() -> u32 {
        static HOST: std::sync::OnceLock<u32> = std::sync::OnceLock::new();
        // SAFETY: no arguments, returns a port name.
        *HOST.get_or_init(|| unsafe { mach_host_self() })
    }

    pub fn cpu_ticks() -> Option<Ticks> {
        // user, system, idle, nice.
        let mut ticks = [0u32; 4];
        let mut count = 4u32;
        // SAFETY: the buffer holds `count` integers.
        let rc = unsafe { host_statistics(host(), HOST_CPU_LOAD_INFO, ticks.as_mut_ptr().cast(), &mut count) };
        let busy = u64::from(ticks[0]) + u64::from(ticks[1]) + u64::from(ticks[3]);
        (rc == 0).then(|| (busy, busy + u64::from(ticks[2])))
    }

    /// The four figures of `vm_stat` Bun adds up: free (without the speculative
    /// pages, as `vm_stat` prints it), speculative, purgeable and file-backed.
    pub fn available_mem_bytes() -> Option<u64> {
        let mut vm = VmStatistics64::default();
        let mut count = (std::mem::size_of::<VmStatistics64>() / 4) as u32;
        let mut page = 0usize;
        // SAFETY: the buffer holds `count` integers; `page` is one `vm_size_t`.
        let ok = unsafe {
            host_statistics64(host(), HOST_VM_INFO64, (&mut vm as *mut VmStatistics64).cast(), &mut count) == 0 && host_page_size(host(), &mut page) == 0
        };
        let pages = u64::from(vm.free_count) + u64::from(vm.purgeable_count) + u64::from(vm.external_page_count);
        ok.then(|| pages * page as u64)
    }
}

#[cfg(windows)]
mod platform {
    use super::Ticks;
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ACCESS_DENIED, FILETIME, STILL_ACTIVE};
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    use windows_sys::Win32::System::Threading::{GetExitCodeProcess, GetSystemTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

    pub fn cpu_ticks() -> Option<Ticks> {
        let zero = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
        let (mut idle, mut kernel, mut user) = (zero, zero, zero);
        // SAFETY: three out parameters of the right type.
        if unsafe { GetSystemTimes(&mut idle, &mut kernel, &mut user) } == 0 {
            return None;
        }
        let wide = |f: FILETIME| u64::from(f.dwHighDateTime) << 32 | u64::from(f.dwLowDateTime);
        // Kernel time includes the idle time.
        let total = wide(kernel) + wide(user);
        Some((total.saturating_sub(wide(idle)), total))
    }

    pub fn available_mem_bytes() -> Option<u64> {
        // SAFETY: a plain struct of integers, sized before the call.
        let mut status: MEMORYSTATUSEX = unsafe { std::mem::zeroed() };
        status.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
        // SAFETY: `dwLength` is set as the call requires.
        (unsafe { GlobalMemoryStatusEx(&mut status) } != 0).then_some(status.ullAvailPhys)
    }

    pub fn pid_alive(pid: i64) -> bool {
        let Ok(pid) = u32::try_from(pid) else { return false };
        // SAFETY: the handle is closed below; a refused open is read from the last error.
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return GetLastError() == ERROR_ACCESS_DENIED;
            }
            let mut code = 0u32;
            let read = GetExitCodeProcess(handle, &mut code);
            CloseHandle(handle);
            read != 0 && code == STILL_ACTIVE as u32
        }
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
mod platform {
    pub use super::unix_pid_alive as pid_alive;
    pub fn cpu_ticks() -> Option<super::Ticks> {
        None
    }
    pub fn available_mem_bytes() -> Option<u64> {
        None
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    #[test]
    fn the_cgroup_caps_the_host_figure() {
        let read = |path: &str| -> Option<String> {
            Some(match path {
                "/proc/meminfo" => "MemTotal: 100 kB\nMemAvailable:    8388608 kB\n",
                "/proc/self/cgroup" => "0::/system.slice/topics.service\n",
                "/proc/self/mountinfo" => "30 1 0:26 / /sys/fs/cgroup rw - cgroup2 cgroup2 rw\n",
                "/sys/fs/cgroup/system.slice/topics.service/memory.high" => "2147483648\n",
                "/sys/fs/cgroup/system.slice/topics.service/memory.max" => "max\n",
                "/sys/fs/cgroup/system.slice/topics.service/memory.current" => "1073741824\n",
                "/sys/fs/cgroup/system.slice/topics.service/memory.stat" => "inactive_file 1048576\n",
                _ => return None,
            }
            .to_owned())
        };
        assert_eq!(super::linux::available_mb(&read), Some(1025));
    }
}
