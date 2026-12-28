//! What a round and a watch hold in memory, counted by the allocator itself.
//!
//! The bar: a disk of 2.4 million folders, a round under 300 MB (125 bytes a
//! folder, all included) and a watching server that grows by no more than 5 MB.

use std::alloc::{GlobalAlloc, Layout, System};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use topics_disk::{Marks, Plan, Root, Round, Seen};

struct Counting;
static HELD: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let now = HELD.fetch_add(layout.size(), Ordering::SeqCst) + layout.size();
        PEAK.fetch_max(now, Ordering::SeqCst);
        System.alloc(layout)
    }
    unsafe fn dealloc(&self, at: *mut u8, layout: Layout) {
        HELD.fetch_sub(layout.size(), Ordering::SeqCst);
        System.dealloc(at, layout)
    }
}

#[global_allocator]
static COUNTING: Counting = Counting;

/// One measure at a time: the count is the process's.
static ALONE: Mutex<()> = Mutex::new(());

/// The most held at once while `work` ran, beyond what was held before it, and what it kept.
fn measured<T>(work: impl FnOnce() -> T) -> (usize, usize, T) {
    let before = HELD.load(Ordering::SeqCst);
    PEAK.store(before, Ordering::SeqCst);
    let out = work();
    (PEAK.load(Ordering::SeqCst) - before, HELD.load(Ordering::SeqCst).saturating_sub(before), out)
}

/// `outer` folders of a hundred folders each: more folders, the same width below.
fn tree(name: &str, outer: usize) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("topics-disk-memory-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    for a in 0..outer {
        for b in 0..100 {
            fs::create_dir_all(dir.join(format!("{a:04}/a-folder-with-a-name-of-some-length-{b:04}"))).unwrap();
        }
    }
    fs::canonicalize(dir).unwrap()
}

/// Peak memory of a whole round, then of a round that reuses its state.
fn rounds(tree: &Path) -> (usize, usize) {
    let state = tree.with_extension("state");
    let plan = |reuse| Plan {
        roots: vec![Root { path: tree.to_path_buf(), exclude: Vec::new(), reuse }],
        depth: 2,
        top: 20,
        state: Some(state.clone()),
        ..Plan::default()
    };
    let (whole, _, first) = measured(|| Round::new(plan(false)).finish());
    let (again, _, second) = measured(|| {
        let mut round = Round::new(plan(true));
        let nodes = round.finish();
        assert_eq!(round.counts().listed, 0, "the state was not used");
        nodes
    });
    assert_eq!(first, second);
    fs::remove_dir_all(&state).unwrap();
    (whole, again)
}

#[test]
fn a_round_holds_no_folder_in_memory() {
    let _alone = ALONE.lock().unwrap_or_else(|e| e.into_inner());
    let (few, many) = (tree("few", 60), tree("many", 240));
    let (small, large) = (rounds(&few), rounds(&many));
    let added = 180.0 * 101.0;
    let per_folder = (large.0.saturating_sub(small.0) as f64 / added, large.1.saturating_sub(small.1) as f64 / added);
    fs::remove_dir_all(few).unwrap();
    fs::remove_dir_all(many).unwrap();
    println!("peak {small:?} -> {large:?} bytes; per folder: whole {:.1}, reused {:.1}", per_folder.0, per_folder.1);
    // Kept listings were about 900 bytes a folder.
    assert!(per_folder.0 < 10.0, "whole round: {:.1} bytes a folder", per_folder.0);
    assert!(per_folder.1 < 10.0, "reused round: {:.1} bytes a folder", per_folder.1);
    assert!(large.0 < 16_000_000 && large.1 < 16_000_000, "{large:?}");
}

/// On Windows every file is remembered, so the set must stay small for 18.5 million.
#[test]
fn remembering_every_file_takes_few_bytes_a_file() {
    let _alone = ALONE.lock().unwrap_or_else(|e| e.into_inner());
    const FILES: u64 = 2_000_000;
    let (peak, _, seen) = measured(|| {
        let mut seen = Seen::default();
        // NTFS ids: a record number, and a small sequence number above it.
        for record in 0..FILES {
            assert!(seen.insert((7, (record % 40 + 1) << 48 | record)));
        }
        seen
    });
    drop(seen);
    let per_file = peak as f64 / FILES as f64;
    println!("{per_file:.2} bytes a file");
    assert!(per_file < 8.0, "{per_file:.1} bytes a file");
}

#[test]
fn the_marks_of_a_watch_stay_small_however_much_changes() {
    let _alone = ALONE.lock().unwrap_or_else(|e| e.into_inner());
    let mut most = 0;
    let (_, _, marks) = measured(|| {
        let mut marks = Marks::default();
        let before = HELD.load(Ordering::SeqCst);
        for i in 0..400_000u32 {
            marks.mark_written(&PathBuf::from(format!("/somewhere/deep/folder-{i}/file")));
            most = most.max(HELD.load(Ordering::SeqCst).saturating_sub(before));
        }
        marks
    });
    drop(marks);
    println!("{most} bytes at most");
    // Two sets at once: the live one, and the one a round took.
    assert!(most < 2_500_000, "{most} bytes");
}
