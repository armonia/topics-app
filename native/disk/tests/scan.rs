use std::fs;
use std::path::{Path, PathBuf};
use topics_disk::{Keep, Options, Round, Session, Watch};

const MB: u64 = 1024 * 1024;

struct Temp(PathBuf);
impl Temp {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("topics-disk-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        // The system's temp folder is a link on macOS.
        Temp(fs::canonicalize(&dir).unwrap())
    }
    fn file(&self, path: &str, size: u64) -> PathBuf {
        let at = self.0.join(path);
        fs::create_dir_all(at.parent().unwrap()).unwrap();
        // Not zeros: a compressing filesystem would store nothing.
        let data: Vec<u8> = (0..size).map(|i| (i.wrapping_mul(2654435761) >> 13) as u8).collect();
        fs::write(&at, data).unwrap();
        fs::File::open(&at).unwrap().sync_all().ok();
        at
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn options(exclude: &[PathBuf]) -> Options<'_> {
    Options { exclude, closed: &[], depth: 1, top: 10 }
}

fn about(value: u64, expected: u64) {
    assert!(value >= expected && value < expected + MB / 2, "{value} is not about {expected}");
}

#[test]
fn weighs_and_ranks_children() {
    let t = Temp::new("rank");
    t.file("small/a", MB);
    t.file("big/b", 3 * MB);
    let node = Session::new().scan(&t.0, &options(&[])).unwrap();
    about(node.bytes, 4 * MB);
    assert_eq!(node.files, 2);
    assert_eq!(node.children.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["big", "small"]);
}

#[test]
fn an_excluded_folder_is_left_to_its_own_scan() {
    let t = Temp::new("exclude");
    t.file("keep/a", MB);
    t.file("other/b", 2 * MB);
    let node = Session::new().scan(&t.0, &options(&[t.0.join("other")])).unwrap();
    about(node.bytes, MB);
}

#[test]
fn a_missing_root_is_not_measured() {
    assert!(Session::new().scan(Path::new("/no/such/folder/here"), &options(&[])).is_none());
}

#[test]
fn a_hard_link_counts_once_and_frees_nothing_alone() {
    let t = Temp::new("link");
    let original = t.file("one/data", 2 * MB);
    fs::create_dir_all(t.0.join("two")).unwrap();
    fs::hard_link(&original, t.0.join("two/data")).unwrap();
    let mut session = Session::new();
    let first = session.scan(&t.0.join("one"), &options(&[])).unwrap();
    let second = session.scan(&t.0.join("two"), &options(&[])).unwrap();
    about(first.bytes + second.bytes, 2 * MB);
    #[cfg(unix)]
    assert_eq!(second.reclaim, 0);
}

#[test]
fn a_closed_folder_is_not_entered_and_is_said() {
    let t = Temp::new("closed");
    t.file("Mine.PhotosLibrary/a", MB);
    t.file("Messages/b", MB);
    t.file("open/c", MB);
    let closed = vec![t.0.join("Messages").to_string_lossy().into_owned(), "*.photoslibrary".to_string()];
    let node = Session::new().scan(&t.0, &Options { exclude: &[], closed: &closed, depth: 1, top: 10 }).unwrap();
    about(node.bytes, MB);
    assert_eq!(node.unreadable, 2);
}

#[cfg(unix)]
#[test]
fn links_that_are_all_inside_the_folder_are_freed_with_it() {
    let t = Temp::new("inside");
    let original = t.file("a/data", 2 * MB);
    fs::hard_link(&original, t.0.join("a/again")).unwrap();
    let node = Session::new().scan(&t.0, &options(&[])).unwrap();
    about(node.bytes, 2 * MB);
    about(node.reclaim, 2 * MB);
}

/// A folder of clones weighs what one copy weighs.
#[cfg(target_os = "macos")]
#[test]
fn a_folder_of_clones_counts_the_data_once() {
    let t = Temp::new("clones");
    let original = t.file("project/data", 8 * MB);
    for i in 0..5 {
        let at = t.0.join(format!("copy-{i}"));
        fs::create_dir_all(&at).unwrap();
        let done = std::process::Command::new("cp").arg("-c").arg(&original).arg(at.join("data")).status().unwrap();
        assert!(done.success(), "cp -c needs APFS");
    }
    let node = Session::new().scan(&t.0, &options(&[])).unwrap();
    assert!(node.bytes >= 8 * MB && node.bytes < 10 * MB, "{} counted for 8 MB of clones", node.bytes);
    let one = Session::new().scan(&t.0.join("copy-0"), &options(&[])).unwrap();
    assert!(one.reclaim < MB, "removing one clone frees {}", one.reclaim);
}

#[cfg(unix)]
#[test]
fn a_folder_that_cannot_be_read_is_said_not_zeroed() {
    use std::os::unix::fs::PermissionsExt;
    let t = Temp::new("locked");
    t.file("locked/a", MB);
    let locked = t.0.join("locked");
    fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
    let open = fs::read_dir(&locked).is_ok(); // root reads anything
    let node = Session::new().scan(&t.0, &options(&[])).unwrap();
    let root_of_locked = Session::new().scan(&locked, &options(&[]));
    fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();
    if !open {
        assert_eq!(node.unreadable, 1);
        assert!(root_of_locked.is_none());
    }
}

/// A watch on `root`, and what a round keeps with it.
struct Watched {
    _state: Temp,
    watch: Watch,
    dir: PathBuf,
}

impl Watched {
    fn new(name: &str, root: &Path) -> Self {
        let state = Temp::new(name);
        let dir = state.0.clone();
        let mut watch = Watch::new(&dir);
        assert_eq!(watch.follow(&[root.to_path_buf()]).len(), 1);
        Watched { _state: state, watch, dir }
    }

    /// One whole round, in a session of its own as each round of the server is.
    fn round(&mut self, root: &Path) -> (topics_disk::Node, Round) {
        let changes = self.watch.hand_over();
        let mut session = Session::new();
        session.begin_round(Some(Keep { dir: self.dir.clone(), changes, watched: vec![root.to_path_buf()] }));
        let node = session.scan(root, &options(&[])).unwrap();
        self.watch.used_up();
        (node, session.round())
    }

    /// Rounds until `good` says the change arrived: events travel on their own thread.
    fn until(&mut self, root: &Path, good: impl Fn(&topics_disk::Node) -> bool) -> (topics_disk::Node, Round) {
        for _ in 0..200 {
            std::thread::sleep(std::time::Duration::from_millis(50));
            let (node, round) = self.round(root);
            if good(&node) {
                return (node, round);
            }
        }
        panic!("the change never arrived");
    }
}

#[test]
fn a_watched_round_reads_only_what_changed() {
    let t = Temp::new("watch");
    t.file("still/deeper/a", MB);
    t.file("busy/b", MB);
    let mut watched = Watched::new("watch-state", &t.0);
    let (_, first) = watched.round(&t.0);
    assert_eq!((first.listed, first.reused), (4, 0));

    // FSEvents may still deliver the writes that made the folder: let them pass.
    std::thread::sleep(std::time::Duration::from_secs(1));
    watched.round(&t.0);
    let (quiet, round) = watched.round(&t.0);
    assert_eq!((round.listed, round.reused), (0, 4));
    about(quiet.bytes, 2 * MB);

    // A file that grows changes no folder's own date: the event is what says it.
    t.file("busy/b", 3 * MB);
    let (grown, round) = watched.until(&t.0, |n| n.bytes >= 4 * MB);
    about(grown.bytes, 4 * MB);
    assert!(round.reused >= 2, "{round:?}");

    fs::remove_dir_all(t.0.join("still")).unwrap();
    let (removed, _) = watched.until(&t.0, |n| n.files == 1);
    about(removed.bytes, 3 * MB);

    fs::rename(t.0.join("busy"), t.0.join("moved")).unwrap();
    watched.until(&t.0, |n| n.children.iter().any(|c| c.name == "moved" && c.bytes >= 3 * MB));
}

#[test]
fn a_reused_round_charges_shared_data_as_a_full_one() {
    let t = Temp::new("replay");
    let original = t.file("one/data", 2 * MB);
    fs::create_dir_all(t.0.join("two")).unwrap();
    fs::hard_link(&original, t.0.join("two/data")).unwrap();
    let mut watched = Watched::new("replay-state", &t.0);
    std::thread::sleep(std::time::Duration::from_secs(1));
    let (first, _) = watched.round(&t.0);
    let (again, round) = watched.round(&t.0);
    assert_eq!(first, again);
    assert!(round.reused > 0, "{round:?}");
    about(again.bytes, 2 * MB);
}

#[test]
fn a_tree_read_in_slices_weighs_the_same_and_is_not_read_twice() {
    let t = Temp::new("slices");
    t.file("a/deep/one", MB);
    t.file("b/two", 2 * MB);
    t.file("skipped/three", MB);
    let skipped = [t.0.join("skipped")];
    let whole = Session::new().scan(&t.0, &options(&skipped)).unwrap();
    let mut session = Session::new();
    session.begin_round(None);
    let mut calls = 1;
    while !session.read(&t.0, &options(&skipped), std::time::Duration::ZERO) {
        calls += 1;
    }
    // Root, a, deep, b: one folder for each call at most.
    assert_eq!(calls, 4);
    let sliced = session.scan(&t.0, &options(&skipped)).unwrap();
    assert_eq!(sliced, whole);
    assert_eq!((session.round().listed, session.round().reused), (4, 0));
}

#[test]
fn what_is_beyond_the_kept_children_is_counted_and_weighed() {
    let t = Temp::new("rest");
    t.file("big/a", 3 * MB);
    t.file("middle/b", 2 * MB);
    t.file("small/c", MB);
    t.file("loose", MB);
    let node = Session::new().scan(&t.0, &Options { exclude: &[], closed: &[], depth: 1, top: 2 }).unwrap();
    assert_eq!(node.children.len(), 2);
    assert_eq!(node.rest_count, 2);
    about(node.rest_bytes, 2 * MB);
    assert_eq!(node.rest_bytes + node.children.iter().map(|c| c.bytes).sum::<u64>(), node.bytes);
}
