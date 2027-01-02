//! What a process has read and written on the disk, as the kernel counts it.

use std::io::Write;

use topics_server_metering::machine::fleet::proc_disk_bytes;

/// @covers RES-ATTR-14
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn a_process_says_what_it_has_written_on_the_disk() {
    const WRITTEN: usize = 4 << 20;
    let pid = i64::from(std::process::id());
    let before = proc_disk_bytes(pid).expect("no disk counter for this process");
    // Beside the test binary: a temp folder may live in memory, where no write reaches a disk.
    let path = std::env::current_exe().unwrap().with_extension("proc-disk");
    let mut file = std::fs::File::create(&path).unwrap();
    file.write_all(&vec![7u8; WRITTEN]).unwrap();
    file.sync_all().unwrap();
    let after = proc_disk_bytes(pid).unwrap();
    std::fs::remove_file(&path).unwrap();
    assert!(after - before >= WRITTEN as f64, "{before} -> {after}");
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
#[test]
fn a_system_that_does_not_count_says_nothing() {
    assert_eq!(proc_disk_bytes(i64::from(std::process::id())), None);
}
