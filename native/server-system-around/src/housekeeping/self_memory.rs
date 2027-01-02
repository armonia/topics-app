//! What the server itself holds and spent, for the line of a stall
//! (`readSelfMemory` of `lib/loop-lag-sampler.ts`). What a system does not say
//! stays `None`, which the line prints as unknown.

use super::loop_health::LagSample;

#[cfg(target_os = "macos")]
const MB: f64 = 1_048_576.0;

/// The load is the caller's to add.
#[allow(unused_mut)]
pub fn read() -> LagSample {
    let mut sample = LagSample::default();
    #[cfg(unix)]
    unix(&mut sample);
    #[cfg(target_os = "macos")]
    mac(&mut sample);
    #[cfg(target_os = "linux")]
    linux(&mut sample);
    sample
}

#[cfg(unix)]
fn unix(sample: &mut LagSample) {
    // SAFETY: the kernel fills the struct given.
    let usage = unsafe {
        let mut usage: libc::rusage = std::mem::zeroed();
        if libc::getrusage(libc::RUSAGE_SELF, &mut usage) != 0 {
            return;
        }
        usage
    };
    let ms = |t: libc::timeval| t.tv_sec as f64 * 1000.0 + t.tv_usec as f64 / 1000.0;
    sample.cpu_ms = Some(ms(usage.ru_utime) + ms(usage.ru_stime));
    sample.disk_faults = Some(usage.ru_majflt as f64);
}

#[cfg(target_os = "macos")]
fn mac(sample: &mut LagSample) {
    const TASK_VM_INFO: i32 = 22;
    extern "C" {
        static mach_task_self_: u32;
        fn task_info(task: u32, flavor: i32, info: *mut u64, count: *mut u32) -> i32;
    }
    // SAFETY: each call fills a struct of the flavor and of the size it is given.
    unsafe {
        let mut usage: libc::rusage_info_v4 = std::mem::zeroed();
        let pointer = std::ptr::addr_of_mut!(usage).cast::<libc::rusage_info_t>();
        if libc::proc_pid_rusage(libc::getpid(), libc::RUSAGE_INFO_V4, pointer) == 0 {
            sample.footprint_mb = Some(usage.ri_phys_footprint as f64 / MB);
            sample.resident_mb = Some(usage.ri_resident_size as f64 / MB);
            sample.disk_faults = Some(usage.ri_pageins as f64);
            // In ticks of the processor's clock, not in nanoseconds.
            #[allow(deprecated)]
            let mut base = libc::mach_timebase_info { numer: 0, denom: 0 };
            #[allow(deprecated)]
            if libc::mach_timebase_info(&mut base) == 0 && base.denom != 0 {
                sample.runnable_ms = Some(usage.ri_runnable_time as f64 * f64::from(base.numer) / f64::from(base.denom) / 1e6);
            }
        }
        // `task_vm_info`: the compressed bytes are at 120, and only the task itself may ask.
        let mut info = [0_u64; 120];
        let mut count = (std::mem::size_of_val(&info) / 4) as u32;
        if task_info(mach_task_self_, TASK_VM_INFO, info.as_mut_ptr(), &mut count) == 0 {
            sample.compressed_mb = Some(info[15] as f64 / MB);
        }
    }
}

#[cfg(target_os = "linux")]
fn linux(sample: &mut LagSample) {
    let Ok(status) = std::fs::read_to_string("/proc/self/status") else { return };
    let mb = |name: &str| status.lines().find_map(|l| l.strip_prefix(name)?.trim().strip_suffix("kB")?.trim().parse::<f64>().ok()).map(|kb| kb / 1024.0);
    sample.resident_mb = mb("VmRSS:");
    sample.footprint_mb = sample.resident_mb.map(|resident| resident + mb("VmSwap:").unwrap_or(0.0));
}

#[cfg(all(test, unix))]
mod tests {
    use crate::housekeeping::loop_health::loop_lag_line;

    /// @covers LOOPLAG-01
    #[test]
    fn the_line_of_a_stall_says_the_memory_of_this_process() {
        let before = super::read();
        let line = loop_lag_line(0, 5_000.0, 1_000.0, &super::read(), &before).unwrap();
        let held = line.split("footprint=").nth(1).and_then(|rest| rest.split("MB").next()).unwrap();
        assert!(held.parse::<f64>().is_ok_and(|mb| mb >= 1.0), "{line}");
        for unknown in ["resident=?", "disk-faults=?", "cpu=?"] {
            assert!(!line.contains(unknown), "{line}");
        }
        if cfg!(target_os = "macos") {
            assert!(!line.contains('?'), "{line}");
        }
    }
}
