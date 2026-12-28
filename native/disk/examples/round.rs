//! What a round costs on this machine: time, CPU and memory, first whole and then
//! with only what changed. The peak is this process's, which is what the process
//! of a round takes on a server, less its runtime.
//!
//!     cargo run --release --example round -- <folder>...

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use topics_disk::{Plan, Root, Round, Watch};

/// CPU seconds and peak resident megabytes of this process.
#[cfg(unix)]
fn usage() -> Option<(f64, f64)> {
    let mut u: libc::rusage = unsafe { std::mem::zeroed() };
    if unsafe { libc::getrusage(libc::RUSAGE_SELF, &mut u) } != 0 {
        return None;
    }
    let seconds = |t: libc::timeval| t.tv_sec as f64 + t.tv_usec as f64 / 1e6;
    // Bytes on macOS, kilobytes elsewhere.
    let unit = if cfg!(target_os = "macos") { 1.0 } else { 1024.0 };
    Some((seconds(u.ru_utime) + seconds(u.ru_stime), u.ru_maxrss as f64 * unit / 1e6))
}

#[cfg(not(unix))]
fn usage() -> Option<(f64, f64)> {
    None
}

fn round(label: &str, watch: &mut Watch, roots: &[PathBuf], state: &Path) {
    let cpu_before = usage().map_or(0.0, |u| u.0);
    let start = Instant::now();
    let plan = Plan {
        roots: roots
            .iter()
            .map(|root| Root {
                path: root.clone(),
                exclude: roots.iter().filter(|r| *r != root && r.starts_with(root)).cloned().collect(),
                reuse: watch.covers(root),
            })
            .collect(),
        depth: 2,
        top: 20,
        state: Some(state.to_path_buf()),
        marks: watch.take().clone(),
        ..Plan::default()
    };
    let mut walk = Round::new(plan);
    let (mut bytes, mut files) = (0u64, 0u64);
    for node in walk.finish().into_iter().flatten() {
        bytes += node.bytes;
        files += node.files;
    }
    watch.done();
    let took = start.elapsed().as_secs_f64();
    let counts = walk.counts();
    let on_disk: u64 = std::fs::read_dir(state).map_or(0, |d| d.flatten().filter_map(|e| e.metadata().ok()).map(|m| m.len()).sum());
    print!("{label}: {took:.2} s, {:.1} GB in {files} files, {} folders read, {} reused, state {:.1} MB", bytes as f64 / 1e9, counts.listed, counts.reused, on_disk as f64 / 1e6);
    match usage() {
        Some((cpu, peak)) => println!(", CPU {:.2} s, peak RAM {peak:.0} MB", cpu - cpu_before),
        None => println!(" (CPU and RAM: read them in the task manager)"),
    }
}

fn main() {
    let roots: Vec<PathBuf> = std::env::args_os().skip(1).filter_map(|a| std::fs::canonicalize(a).ok()).collect();
    if roots.is_empty() {
        eprintln!("usage: round <folder>...");
        std::process::exit(2);
    }
    topics_disk::lower_priority();
    let state = std::env::temp_dir().join(format!("topics-disk-round-{}", std::process::id()));
    let mut watch = Watch::default();
    println!("watching {} trees", watch.follow(&roots));
    round("whole", &mut watch, &roots, &state);
    std::thread::sleep(Duration::from_secs(5));
    round("changed only", &mut watch, &roots, &state);
    let _ = std::fs::remove_dir_all(state);
}
