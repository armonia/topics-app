//! The Rust build folders are one of the entries of Disk space. Uses only what every
//! catalogue has, so that on a server without the entry it fails instead of not compiling.

use topics_server_fleet::api::nodes::SPACE_ENTRIES;

/// @covers SYSTEM-DISK-09
#[test]
fn disk_space_lists_the_rust_build_folders() {
    let rust = SPACE_ENTRIES.iter().find(|e| e.label == "Rust").expect("no Rust entry in Disk space");
    assert_eq!((rust.id, rust.regenerates, rust.shown_only), ("rust-builds", true, None));
    assert_eq!(rust.command, Some(&["cargo", "clean", "--profile", "dev"][..]));
}
