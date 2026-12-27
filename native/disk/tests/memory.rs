//! What a round holds in memory for each folder. A disk has millions of them:
//! the round is bounded by what it keeps per folder, so that is what is measured.
//!
//! One test in this file: the count is of every allocation of the process.

use std::alloc::{GlobalAlloc, Layout, System};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
use topics_disk::{Entry, Keep, Options, Round, Session, Source, Watch};

struct Counting;
static LIVE: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let live = LIVE.fetch_add(layout.size(), Relaxed) + layout.size();
        PEAK.fetch_max(live, Relaxed);
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, at: *mut u8, layout: Layout) {
        LIVE.fetch_sub(layout.size(), Relaxed);
        unsafe { System.dealloc(at, layout) }
    }
}

#[global_allocator]
static ALLOCATOR: Counting = Counting;

/// 2.4 million folders, as the disk that showed the problem: 24 x 100 x 1000.
const WIDTHS: [u64; 3] = [24, 100, 1000];
const FOLDERS: u64 = 1 + 24 + 24 * 100 + 24 * 100 * 1000;
/// The cache this replaced took about 900.
const MOST_BYTES_A_FOLDER: f64 = 20.0;

/// A tree made up as it is read. Each folder holds one file of its own and one
/// whose data is shared, so what is remembered grows with the folders too.
struct Made;

impl Source for Made {
    fn volume_of(&self, _path: &Path) -> Option<u64> {
        Some(1)
    }

    fn read_dir(&self, path: &Path, _volume: u64) -> io::Result<Vec<Entry>> {
        let level = path.components().count() - 2;
        let entry = |name: String, dir: bool, shared: Option<(u64, u64)>| Entry {
            name: name.into(),
            dir,
            skip: false,
            bytes: 4096,
            reclaim: 4096,
            shared,
            own: 0,
            links: 1,
        };
        // A different id for every folder, close together as file ids are.
        let id = path.components().skip(2).zip(WIDTHS).fold(0, |id, (name, width)| {
            id * (width + 1) + 1 + name.as_os_str().to_str().and_then(|n| n[1..].parse::<u64>().ok()).unwrap_or(0)
        });
        let mut out = vec![entry("own".into(), false, None), entry("shared".into(), false, Some((1, id)))];
        for i in 0..WIDTHS.get(level).copied().unwrap_or(0) {
            out.push(entry(format!("d{i:04}"), true, None));
        }
        Ok(out)
    }
}

/// The most the round held beyond what was there before it.
fn measured(watch: &mut Watch, state: &Path, root: &Path) -> (usize, Round) {
    let changes = watch.hand_over();
    let before = LIVE.load(Relaxed);
    PEAK.store(before, Relaxed);
    let mut session = Session::reading(Box::new(Made));
    session.begin_round(Some(Keep { dir: state.to_path_buf(), changes, watched: vec![root.to_path_buf()] }));
    let node = session.scan(root, &Options { exclude: &[], closed: &[], depth: 2, top: 20 }).unwrap();
    assert_eq!(node.files, 2 * FOLDERS);
    let round = session.round();
    (PEAK.load(Relaxed) - before, round)
}

#[test]
fn a_round_of_millions_of_folders_holds_a_few_bytes_for_each() {
    let state = std::env::temp_dir().join(format!("topics-disk-memory-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&state);
    let mut watch = Watch::new(&state);
    let root = PathBuf::from("/made");
    // The whole round, then one that takes every folder from the file it left.
    let whole = measured(&mut watch, &state, &root);
    watch.used_up();
    let again = measured(&mut watch, &state, &root);
    let _ = std::fs::remove_dir_all(&state);
    assert_eq!((whole.1.listed, again.1.listed, again.1.reused), (FOLDERS, 0, FOLDERS));
    for (label, (peak, _)) in [("whole", whole), ("reused", again)] {
        let each = peak as f64 / FOLDERS as f64;
        println!("{label}: {:.1} MB at most, {each:.2} bytes a folder", peak as f64 / 1e6);
        assert!(each < MOST_BYTES_A_FOLDER, "{label}: {each:.1} bytes a folder");
    }
}
