//! The copies of the layout a boot leaves on disk, counted on the real server.
#![cfg(unix)]

#[allow(dead_code)]
mod support;

use std::time::{Duration, Instant};

use support::Server;

/// One owner takes the copy: with two, the 24 copies kept cover one hour instead
/// of two.
/// @covers RUNTIME-14
#[test]
fn a_boot_takes_one_copy_of_the_layout() {
    let mut server = Server::new("layout-copy", false);
    server.start();
    let copies = || std::fs::read_dir(server.root.join("topics/ui-state-backups")).map_or(0, |dir| dir.flatten().filter(|e| e.path().extension().is_some_and(|x| x == "json")).count());
    let deadline = Instant::now() + Duration::from_secs(15);
    while copies() < 2 && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(100));
    }
    assert_eq!(copies(), 1, "{}", server.log());
}
