//! The trial build names who holds the memory (`src/heap_profile.rs`). Its own process: the
//! allocator is one per binary.
#![cfg(unix)]

use topics_server_rs::heap_profile::{self, Profiled};

#[global_allocator]
static ALLOCATOR: Profiled<std::alloc::System> = Profiled(std::alloc::System);

fn held() -> usize {
    let report = heap_profile::report();
    report.lines().find_map(|line| line.strip_prefix("held ")).and_then(|n| n.parse().ok()).expect("a total")
}

const MB: usize = 1024 * 1024;

/// @covers RUSTSRV-14
#[test]
fn what_is_held_is_told_and_what_is_freed_is_forgotten() {
    // Off, as the program starts: nothing is noted.
    let before = vec![1u8; 8 * MB];
    assert_eq!(held(), 0);
    heap_profile::switch(true);

    // Small pieces on several threads, and one that grows: together some 96 MB.
    let pieces: Vec<Vec<Box<[u8; 1024]>>> = (0..4)
        .map(|_| std::thread::spawn(|| (0..16 * 1024).map(|_| Box::new([7u8; 1024])).collect::<Vec<_>>()))
        .collect::<Vec<_>>()
        .into_iter()
        .map(|t| t.join().expect("thread"))
        .collect();
    let mut grown: Vec<u8> = Vec::new();
    for _ in 0..32 * MB / 4096 {
        grown.extend_from_slice(&[3u8; 4096]);
    }
    let now = held();
    assert!((80 * MB..115 * MB).contains(&now), "{} MB told of some 96 held", now / MB);

    // Each stack has addresses, and the largest is first.
    let report = heap_profile::report();
    let weights: Vec<usize> = report.lines().skip(4).filter_map(|l| l.split(' ').next()?.parse().ok()).collect();
    assert!(weights.len() > 1 && weights.windows(2).all(|w| w[0] >= w[1]), "{weights:?}");
    assert!(report.lines().nth(4).is_some_and(|l| l.split(' ').count() > 6), "{report}");

    drop((pieces, grown, before));
    assert!(held() < 4 * MB, "{} MB told after everything is freed", held() / MB);
}
