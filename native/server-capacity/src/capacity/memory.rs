//! The memory of the machine: `vm_stat` and `sysctl` on macOS, the kernel's own
//! files on Linux.
//!
//! What counts as available is only what can be handed over without the disk:
//! free, speculative, purgeable and file-backed pages. Inactive pages do not
//! count: most are anonymous and go through the compressor or the swap.

use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use regex::Regex;
use serde::Serialize;
use topics_server_core::Recent;

use super::num;
use crate::js_compat::SPACE;
use crate::ports::{CapacityMachine, CapacityRules, MemReading};

/// Absolute paths: under launchd the PATH has no `/usr/sbin`, and a bare
/// `sysctl` read nothing on every sample.
pub const VM_STAT_BIN: &str = "/usr/bin/vm_stat";
pub const SYSCTL_BIN: &str = "/usr/sbin/sysctl";

const COMMAND_TIMEOUT: Duration = Duration::from_secs(2);

/// How long one synchronous reading answers everybody. Every agent waiting for a
/// heavy slot asks about once a second, each with a `vm_stat` of its own.
const SHARED_READING: Duration = Duration::from_secs(2);

/// One `vm_stat` answer. `None` = the line is missing.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VmStat {
    #[serde(rename = "availGB")]
    pub avail_gb: Option<f64>,
    pub page_size: Option<f64>,
    pub compressor_pages: Option<f64>,
    pub free_pages: Option<f64>,
    /// Cumulative since boot.
    pub swapins: Option<f64>,
    pub swapouts: Option<f64>,
}

pub fn parse_vm_stat(out: &str) -> VmStat {
    let number = |pattern: &str| {
        let found = Regex::new(pattern).ok()?.captures(out)?;
        num::finite(found.get(1)?.as_str().parse().ok())
    };
    let line = |name: &str| number(&format!("{name}:[{SPACE}]+([0-9]+)"));
    let page_size = number("page size of ([0-9]+) bytes").filter(|size| *size != 0.0);
    let free_pages = line("Pages free");
    // One line unreadable and the sum would be a silent understatement.
    let pages = [free_pages, line("Pages speculative"), line("Pages purgeable"), line("File-backed pages")];
    let sum = pages.into_iter().try_fold(0.0, |sum, pages| Some(sum + pages?));
    VmStat {
        avail_gb: page_size.zip(sum).map(|(size, pages)| (pages * size) / 1e9),
        page_size,
        compressor_pages: line("Pages occupied by compressor"),
        free_pages,
        swapins: line("Swapins"),
        swapouts: line("Swapouts"),
    }
}

/// The kernel counts in MiB; every other reading here is decimal GB.
fn mib_to_gb(mib: f64) -> f64 {
    (mib * 1_048_576.0) / 1e9
}

/// Free GB on the volume of `path`; `None` when it cannot be read.
pub fn free_disk_gb(machine: &dyn CapacityMachine, path: &str) -> Option<f64> {
    machine.disk_blocks(path).map(|(size, available)| (size * available) / 1e9)
}

/// The synchronous reading, for when no fresh sample is plugged in.
pub fn available_mem_gb(machine: &dyn CapacityMachine) -> Option<f64> {
    match machine.platform() {
        "linux" => machine.linux_available_mb().map(mib_to_gb),
        "darwin" => {
            machine.record_spawn("vmStat", "capacityFallback");
            machine.read_vm_stat().filter(|out| !out.is_empty()).and_then(|out| parse_vm_stat(&out).avail_gb)
        }
        _ => None,
    }
}

/// [`available_mem_gb`] for the doors many callers knock on at once.
pub fn shared_available_mem_gb(last: &Recent<f64>, machine: &dyn CapacityMachine) -> Option<f64> {
    last.get(SHARED_READING, || available_mem_gb(machine))
}

/// Platforms whose local memory the dispatcher measures.
pub fn local_memory_measurable(platform: &str) -> bool {
    platform == "darwin" || platform == "linux"
}

/// The probe of the memory window, off the async threads. `None` off the two
/// measured platforms or when `vm_stat` fails. On Linux the swap fields stay
/// empty: the swap verdict is calibrated on the macOS compressor.
pub async fn probe_vm(machine: Arc<dyn CapacityMachine>, rules: &dyn CapacityRules) -> Option<MemReading> {
    if machine.platform() == "linux" {
        return Some(MemReading {
            avail_gb: Some(mib_to_gb(machine.linux_available_mb()?)),
            swapins: None,
            compressor_pages: None,
            page_size: None,
            swap_used_mb: None,
            swap_total_mb: None,
            pressure_level: None,
            free_mb: None,
            load1: machine.load1(),
        });
    }
    if machine.platform() != "darwin" {
        return None;
    }
    let run = |argv: &'static [&'static str]| {
        let machine = machine.clone();
        tokio::task::spawn_blocking(move || {
            machine.record_spawn(if argv[0] == VM_STAT_BIN { "vmStat" } else { "other" }, "memorySample");
            machine.read_command(argv).filter(|out| !out.is_empty())
        })
    };
    let (vm, swap, pressure) =
        tokio::join!(run(&[VM_STAT_BIN]), run(&[SYSCTL_BIN, "-n", "vm.swapusage"]), run(&[SYSCTL_BIN, "-n", "kern.memorystatus_vm_pressure_level"]));
    let (swap, pressure) = (swap.ok().flatten(), pressure.ok().flatten());
    let parsed = parse_vm_stat(&vm.ok().flatten()?);
    Some(MemReading {
        avail_gb: parsed.avail_gb,
        swapins: parsed.swapins,
        compressor_pages: parsed.compressor_pages,
        page_size: parsed.page_size,
        swap_used_mb: swap.as_deref().and_then(|out| rules.swap_used_mb(out)),
        swap_total_mb: swap.as_deref().and_then(|out| rules.swap_total_mb(out)),
        pressure_level: pressure.as_deref().and_then(|out| rules.pressure_level(out)),
        free_mb: parsed.free_pages.zip(parsed.page_size).map(|(pages, size)| (pages * size) / 1_048_576.0),
        load1: machine.load1(),
    })
}

/// A command's stdout, killed after two seconds: `None` on any failure.
pub fn read_command(argv: &[&str]) -> Option<String> {
    run_bounded(argv, COMMAND_TIMEOUT).filter(|(_, ok)| *ok).map(|(out, _)| out)
}

/// `vm_stat` whatever its exit code, as `spawnSync` gives it.
pub fn read_vm_stat_sync() -> Option<String> {
    run_bounded(&[VM_STAT_BIN], COMMAND_TIMEOUT).map(|(out, _)| out)
}

/// The output and whether the command ended well within `timeout`.
fn run_bounded(argv: &[&str], timeout: Duration) -> Option<(String, bool)> {
    let (bin, args) = argv.split_first()?;
    let mut child = Command::new(bin).args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    let mut pipe = child.stdout.take()?;
    let reader = thread::spawn(move || {
        let mut bytes = Vec::new();
        // What was read before a broken pipe is still the output.
        let _ = pipe.read_to_end(&mut bytes);
        bytes
    });
    let deadline = Instant::now() + timeout;
    let ended = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.success(),
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(5)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break false;
            }
        }
    };
    let bytes = reader.join().ok()?;
    Some((String::from_utf8_lossy(&bytes).into_owned(), ended))
}

#[cfg(test)]
mod tests {
    use super::super::testing::{Machine, Rules};
    use super::*;

    const HEADER: &str = "Mach Virtual Memory Statistics: (page size of 16384 bytes)\n";
    const HEALTHY: &str = "Pages free: 49689.\nPages active: 714234.\nPages inactive: 695839.\nPages speculative: 36974.\n\
        Pages purgeable: 26839.\nFile-backed pages: 705344.\nPages occupied by compressor: 316162.";
    const LOADED: &str = "Pages free: 4877.\nPages active: 900000.\nPages inactive: 586288.\nPages speculative: 876.\n\
        Pages purgeable: 5000.\nFile-backed pages: 100000.\nPages stored in compressor: 1712833.\nPages occupied by compressor: 610054.\nSwapouts: 258707.";

    fn available(body: &str) -> Option<f64> {
        parse_vm_stat(&format!("{HEADER}{body}")).avail_gb
    }

    #[test]
    fn available_is_what_costs_no_disk() {
        assert!((available(HEALTHY).unwrap() - 13.4).abs() < 0.05);
        // The inactive pages alone would have said 9.7 GB on the night the machine froze.
        assert!(available(LOADED).unwrap() < 2.0);
        assert!((available("Pages free: 65536.\nPages speculative: 65536.\nPages purgeable: 65536.\nFile-backed pages: 65536.").unwrap() - 4.295).abs() < 0.001);
    }

    #[test]
    fn an_unreadable_answer_is_not_an_understatement() {
        assert_eq!(parse_vm_stat("not vm_stat").avail_gb, None);
        assert_eq!(parse_vm_stat("Pages free: 100.\nPages inactive: 50.").avail_gb, None);
        assert_eq!(available("Pages free: 65536.\nPages speculative: 65536.\nPages purgeable: 65536."), None);
        assert_eq!(parse_vm_stat("page size of 0 bytes").page_size, None);
    }

    #[test]
    fn the_compressor_is_the_physical_line_not_the_stored_one() {
        let parsed = parse_vm_stat(&format!("{HEADER}{LOADED}"));
        assert_eq!((parsed.compressor_pages, parsed.swapouts), (Some(610_054.0), Some(258_707.0)));
        assert_eq!(parse_vm_stat("nothing").swapouts, None);
    }

    #[test]
    fn linux_reads_the_kernel_and_other_platforms_say_they_do_not_know() {
        let machine = |platform: &'static str| Machine { platform, linux_mb: Some(8000.0), vm_stat: Some(format!("{HEADER}{HEALTHY}")), ..Machine::default() };
        assert_eq!(available_mem_gb(&machine("linux")), Some(8.388608));
        assert!(available_mem_gb(&machine("darwin")).unwrap() > 13.0);
        assert_eq!(available_mem_gb(&machine("win32")), None);
        assert!(local_memory_measurable("darwin") && local_memory_measurable("linux") && !local_memory_measurable("win32"));
    }

    #[test]
    fn a_burst_of_askers_starts_one_vm_stat() {
        let machine = Machine { platform: "darwin", vm_stat: Some(format!("{HEADER}{HEALTHY}")), ..Machine::default() };
        let last = Recent::new();
        let read: Vec<_> = (0..20).map(|_| shared_available_mem_gb(&last, &machine)).collect();
        assert!(read.iter().all(|gb| gb.is_some() && *gb == available_mem_gb(&machine)));
        // One for the burst, twenty for the line above.
        assert_eq!(machine.asked.lock().unwrap().len(), 1 + 20);
    }

    #[tokio::test]
    async fn the_probe_runs_every_binary_by_absolute_path_and_keeps_the_swap() {
        let machine = Arc::new(Machine {
            platform: "darwin",
            vm_stat: Some(format!("{HEADER}Pages free: 7040.\nPages occupied by compressor: 656466.\nSwapins: 23380813.")),
            swap: Some("total = 15360.00M  used = 13993.56M  free = 1366.44M  (encrypted)".into()),
            level: Some("2\n".into()),
            ..Machine::default()
        });
        let got = probe_vm(machine.clone(), &Rules).await.unwrap();
        assert_eq!((got.swap_used_mb, got.swap_total_mb, got.swapins), (Some(13993.56), Some(15360.0), Some(23_380_813.0)));
        assert_eq!((got.pressure_level, got.free_mb, got.avail_gb), (Some(2.0), Some(110.0), None));
        let mut asked = machine.asked.lock().unwrap().clone();
        asked.sort();
        assert_eq!(asked, ["/usr/bin/vm_stat", "/usr/sbin/sysctl", "/usr/sbin/sysctl"]);
    }

    #[tokio::test]
    async fn a_mute_swap_is_empty_and_a_mute_vm_stat_is_no_sample() {
        let mute_swap = Machine { platform: "darwin", vm_stat: Some("page size of 16384 bytes".into()), ..Machine::default() };
        assert_eq!(probe_vm(Arc::new(mute_swap), &Rules).await.unwrap().swap_total_mb, None);
        assert_eq!(probe_vm(Arc::new(Machine { platform: "darwin", ..Machine::default() }), &Rules).await, None);
        assert_eq!(probe_vm(Arc::new(Machine { platform: "win32", linux_mb: Some(1.0), ..Machine::default() }), &Rules).await, None);
        let linux = probe_vm(Arc::new(Machine { platform: "linux", linux_mb: Some(8000.0), ..Machine::default() }), &Rules).await.unwrap();
        assert_eq!((linux.avail_gb, linux.swap_used_mb), (Some(8.388608), None));
    }

    #[test]
    fn a_command_that_fails_or_hangs_reads_as_nothing() {
        assert_eq!(read_command(&["/no/such/binary"]), None);
        assert_eq!(read_command(&[]), None);
        let (quick, failing, slow): (&[&str], &[&str], &[&str]) = if cfg!(windows) {
            (&["cmd", "/C", "echo hi"], &["cmd", "/C", "exit 3"], &["ping", "-n", "6", "127.0.0.1"])
        } else {
            (&["sh", "-c", "echo hi"], &["sh", "-c", "exit 3"], &["sleep", "5"])
        };
        assert_eq!(read_command(quick).unwrap().trim(), "hi");
        assert_eq!(read_command(failing), None);
        let started = Instant::now();
        assert!(!run_bounded(slow, Duration::from_millis(200)).unwrap().1);
        assert!(started.elapsed() < Duration::from_secs(3));
    }
}
