//! The process table and `simctl` of a Mac, for `simulator_boot.rs`.

use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use regex::Regex;

use crate::queues::simulator_boot::{SimulatorBootWatch, SimulatorRow, SimulatorSystem};

const READ_TIMEOUT: Duration = Duration::from_secs(20);

/// `ps` prints an age as `[[dd-]hh:]mm:ss`.
pub fn parse_etime(text: &str) -> i64 {
    let (days, clock) = text.split_once('-').unwrap_or(("0", text));
    let seconds = clock.split(':').fold(0, |n, part| n * 60 + part.parse::<i64>().unwrap_or(0));
    seconds + days.parse::<i64>().unwrap_or(0) * 86_400
}

pub fn parse_simulator_rows(out: &str) -> Vec<SimulatorRow> {
    static LINE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*(\d+)\s+(\d+)\s+([\d.,]+)\s+([\d:-]+)\s+(.*)$").expect("ps line pattern"));
    out.lines()
        .filter_map(|line| {
            let m = LINE.captures(line)?;
            let cpu_pct = m[3].replace(',', ".").parse().ok()?;
            Some(SimulatorRow { pid: m[1].parse().ok()?, ppid: m[2].parse().ok()?, cpu_pct, age_sec: parse_etime(&m[4]), command: m[5].to_string() })
        })
        .collect()
}

/// A command's output, or `None` when it fails or takes too long.
fn read(program: &str, args: &[&str]) -> Option<String> {
    let mut child = Command::new(program).args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    let mut out = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        out.read_to_end(&mut bytes).ok().map(|_| String::from_utf8_lossy(&bytes).into_owned())
    });
    let until = Instant::now() + READ_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return reader.join().ok().flatten().filter(|_| status.success()),
            Ok(None) if Instant::now() < until => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

pub struct MacSimulators;

impl SimulatorSystem for MacSimulators {
    fn now_ms(&self) -> i64 {
        SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
    }

    fn rows(&self) -> Option<Vec<SimulatorRow>> {
        read("/bin/ps", &["-axww", "-o", "pid=,ppid=,%cpu=,etime=,command="]).map(|out| parse_simulator_rows(&out))
    }

    fn udids_named(&self, name: &str) -> Vec<String> {
        let listed = read("/usr/bin/xcrun", &["simctl", "list", "devices", "-j"]).and_then(|out| serde_json::from_str::<serde_json::Value>(&out).ok());
        let Some(runtimes) = listed.as_ref().and_then(|v| v["devices"].as_object()) else { return Vec::new() };
        let devices = runtimes.values().filter_map(|v| v.as_array()).flatten();
        devices.filter(|d| d["name"] == name).filter_map(|d| d["udid"].as_str().map(str::to_string)).collect()
    }

    fn background(&self, pid: i64) {
        let pid = pid.to_string();
        let child = Command::new("/usr/sbin/taskpolicy").args(["-b", "-p", &pid]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn();
        if let Ok(mut child) = child {
            std::thread::spawn(move || child.wait());
        }
    }
}

/// The watch on this Mac, one for the process. Elsewhere there is no simulator to follow.
pub fn machine_simulator_watch() -> Option<&'static Arc<SimulatorBootWatch<MacSimulators>>> {
    static WATCH: LazyLock<Option<Arc<SimulatorBootWatch<MacSimulators>>>> =
        LazyLock::new(|| cfg!(target_os = "macos").then(|| Arc::new(SimulatorBootWatch::new(MacSimulators))));
    WATCH.as_ref()
}
