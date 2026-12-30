use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};
use topics_disk::{Counts, Marks, Node, Plan, Root, Round, Watch};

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

fn plan(roots: &[&Path]) -> Plan {
    Plan {
        roots: roots.iter().map(|r| Root { path: r.to_path_buf(), ..Root::default() }).collect(),
        depth: 1,
        top: 10,
        ..Plan::default()
    }
}

/// One round over one root.
fn weigh(plan: Plan) -> Option<Node> {
    Round::new(plan).finish().remove(0)
}

fn scan(root: &Path) -> Option<Node> {
    weigh(plan(&[root]))
}

fn about(value: u64, expected: u64) {
    assert!(value >= expected && value < expected + MB / 2, "{value} is not about {expected}");
}

#[test]
fn weighs_and_ranks_children() {
    let t = Temp::new("rank");
    t.file("small/a", MB);
    t.file("big/b", 3 * MB);
    let node = scan(&t.0).unwrap();
    about(node.bytes, 4 * MB);
    assert_eq!(node.files, 2);
    assert_eq!(node.children.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["big", "small"]);
}

#[test]
fn an_excluded_folder_is_left_to_its_own_scan() {
    let t = Temp::new("exclude");
    t.file("keep/a", MB);
    t.file("other/b", 2 * MB);
    let mut excluding = plan(&[&t.0]);
    excluding.roots[0].exclude = vec![t.0.join("other")];
    let node = weigh(excluding).unwrap();
    about(node.bytes, MB);
}

#[test]
fn a_missing_root_is_not_measured() {
    assert!(scan(Path::new("/no/such/folder/here")).is_none());
}

#[test]
fn a_hard_link_counts_once_and_frees_nothing_alone() {
    let t = Temp::new("link");
    let original = t.file("one/data", 2 * MB);
    fs::create_dir_all(t.0.join("two")).unwrap();
    fs::hard_link(&original, t.0.join("two/data")).unwrap();
    let mut both = Round::new(plan(&[&t.0.join("one"), &t.0.join("two")])).finish();
    let second = both.pop().unwrap().unwrap();
    let first = both.pop().unwrap().unwrap();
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
    let node = weigh(Plan { closed, ..plan(&[&t.0]) }).unwrap();
    about(node.bytes, MB);
    assert_eq!(node.unreadable, 2);
}

#[cfg(unix)]
#[test]
fn links_that_are_all_inside_the_folder_are_freed_with_it() {
    let t = Temp::new("inside");
    let original = t.file("a/data", 2 * MB);
    fs::hard_link(&original, t.0.join("a/again")).unwrap();
    let node = scan(&t.0).unwrap();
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
    let node = scan(&t.0).unwrap();
    assert!(node.bytes >= 8 * MB && node.bytes < 10 * MB, "{} counted for 8 MB of clones", node.bytes);
    let one = scan(&t.0.join("copy-0")).unwrap();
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
    let node = scan(&t.0).unwrap();
    let root_of_locked = scan(&locked);
    fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();
    if !open {
        assert_eq!(node.unreadable, 1);
        assert!(root_of_locked.is_none());
    }
}

/// A server's watch and the rounds it asks for, state and all.
struct Watched {
    tree: PathBuf,
    state: Temp,
    watch: Watch,
}

impl Watched {
    fn new(name: &str, tree: &Path) -> Self {
        let mut watch = Watch::default();
        assert_eq!(watch.follow(&[tree.to_path_buf()]), 1);
        Watched { tree: tree.to_path_buf(), state: Temp::new(name), watch }
    }

    fn round(&mut self) -> (Node, Counts) {
        // Through the file, as the process of a round receives them.
        let file = self.state.0.join("marks");
        self.watch.take().save(&file).unwrap();
        let mut asked = plan(&[&self.tree]);
        asked.roots[0].reuse = true;
        asked.state = Some(self.state.0.clone());
        asked.marks = Marks::load(&file);
        let mut round = Round::new(asked);
        let node = round.finish().remove(0).unwrap();
        self.watch.done();
        (node, round.counts())
    }

    /// Rounds until `good` says the change arrived: events travel on their own thread.
    fn until(&mut self, good: impl Fn(&Node) -> bool) -> (Node, Counts) {
        for _ in 0..200 {
            std::thread::sleep(Duration::from_millis(50));
            let (node, counts) = self.round();
            if good(&node) {
                return (node, counts);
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
    let (_, first) = watched.round();
    assert_eq!((first.listed, first.reused), (4, 0));

    // FSEvents may still deliver the writes that made the folder: let them pass.
    std::thread::sleep(Duration::from_secs(1));
    watched.round();
    let (quiet, counts) = watched.round();
    assert_eq!((counts.listed, counts.reused), (0, 4));
    about(quiet.bytes, 2 * MB);

    // A file that grows changes no folder's own date: the event is what says it.
    t.file("busy/b", 3 * MB);
    let (grown, counts) = watched.until(|n| n.bytes >= 4 * MB);
    about(grown.bytes, 4 * MB);
    assert!(counts.reused >= 2, "{counts:?}");

    // Sorts before and after what was there: the old state is still matched by name.
    t.file("aaa/c", MB);
    t.file("zzz/d", MB);
    let (added, _) = watched.until(|n| n.files == 4);
    about(added.bytes, 6 * MB);

    fs::remove_dir_all(t.0.join("still")).unwrap();
    let (removed, _) = watched.until(|n| n.files == 3);
    about(removed.bytes, 5 * MB);

    fs::rename(t.0.join("busy"), t.0.join("moved")).unwrap();
    watched.until(|n| n.children.iter().any(|c| c.name == "moved" && c.bytes >= 3 * MB));
}

#[test]
fn marks_stay_until_a_round_says_it_is_done() {
    let t = Temp::new("unfinished");
    t.file("a/b", MB);
    let mut watched = Watched::new("unfinished-state", &t.0);
    watched.round();
    std::thread::sleep(Duration::from_secs(1));
    watched.round();
    t.file("a/b", 3 * MB);
    std::thread::sleep(Duration::from_secs(1));
    // A round that was stopped: it took the marks and never said done.
    watched.watch.take();
    let (node, _) = watched.round();
    about(node.bytes, 3 * MB);
}

#[test]
fn a_reused_round_charges_shared_data_as_a_full_one() {
    let t = Temp::new("replay");
    let original = t.file("one/data", 2 * MB);
    fs::create_dir_all(t.0.join("two")).unwrap();
    fs::hard_link(&original, t.0.join("two/data")).unwrap();
    let mut watched = Watched::new("replay-state", &t.0);
    let (first, _) = watched.round();
    std::thread::sleep(Duration::from_secs(1));
    watched.round();
    let (again, counts) = watched.round();
    assert_eq!(counts.listed, 0);
    assert_eq!(first, again);
    about(again.bytes, 2 * MB);
}

#[test]
fn a_state_that_makes_no_sense_is_read_again_from_the_disk() {
    let t = Temp::new("broken");
    t.file("a/deep/one", MB);
    t.file("b/two", MB);
    let state = Temp::new("broken-state");
    let mut asked = plan(&[&t.0]);
    asked.roots[0].reuse = true;
    asked.state = Some(state.0.clone());
    let whole = weigh(asked.clone()).unwrap();
    let file = fs::read_dir(&state.0).unwrap().next().unwrap().unwrap().path();
    let bytes = fs::read(&file).unwrap();
    for length in 0..bytes.len() {
        fs::write(&file, &bytes[..length]).unwrap();
        assert_eq!(weigh(asked.clone()).unwrap(), whole, "cut at {length}");
    }
}

/// Calls `steps` slices of one folder each, then ends as a killed process does.
fn cut_after(asked: &Plan, steps: usize) -> Counts {
    let mut round = Round::new(asked.clone());
    for _ in 0..steps {
        round.step(Duration::ZERO);
    }
    round.counts()
}

#[test]
fn a_cut_round_goes_on_from_where_it_was() {
    let t = Temp::new("resume");
    let shared = t.file("one/a/data", 2 * MB);
    t.file("one/b/more", MB);
    t.file("two/c", MB);
    fs::hard_link(&shared, t.0.join("two/data")).unwrap();
    let (one, two) = (t.0.join("one"), t.0.join("two"));
    let whole = Round::new(plan(&[&one, &two])).finish();

    // one, a, b, and out of each; two. Every place a round can be cut at.
    for steps in 1..=8 {
        let state = Temp::new("resume-state");
        let mut asked = plan(&[&one, &two]);
        asked.state = Some(state.0.clone());
        let began = SystemTime::now() - Duration::from_secs(5);
        let first = cut_after(&asked, steps);
        asked.since = Some(began);
        // Cut again at once: what the first had read is not lost.
        cut_after(&asked, 1);
        let mut round = Round::new(asked.clone());
        assert_eq!(round.finish(), whole, "cut after {steps}");
        assert_eq!(round.counts(), Counts { listed: 4 - first.listed, reused: first.listed }, "cut after {steps}");
        // What an older round left says nothing.
        asked.since = Some(SystemTime::now() + Duration::from_secs(60));
        let mut round = Round::new(asked);
        assert_eq!(round.finish(), whole);
        assert_eq!(round.counts().reused, 0);
    }
}

#[test]
fn a_tree_walked_in_slices_weighs_the_same() {
    let t = Temp::new("slices");
    t.file("a/deep/one", MB);
    t.file("b/two", 2 * MB);
    t.file("skipped/three", MB);
    let mut asked = plan(&[&t.0]);
    asked.roots[0].exclude = vec![t.0.join("skipped")];
    let whole = weigh(asked.clone()).unwrap();
    let mut round = Round::new(asked);
    let mut calls = 0;
    let node = loop {
        calls += 1;
        let mut step = round.step(Duration::ZERO);
        if step.done {
            break step.finished.pop().unwrap().1.unwrap();
        }
    };
    // Root, a, deep, b: opened and closed, one for each call.
    assert!(calls >= 8, "{calls}");
    assert_eq!(node, whole);
}

#[test]
fn what_is_beyond_the_kept_children_is_counted_and_weighed() {
    let t = Temp::new("rest");
    t.file("big/a", 3 * MB);
    t.file("middle/b", 2 * MB);
    t.file("small/c", MB);
    t.file("loose", MB);
    let node = weigh(Plan { top: 2, ..plan(&[&t.0]) }).unwrap();
    assert_eq!(node.children.len(), 2);
    assert_eq!(node.rest_count, 2);
    about(node.rest_bytes, 2 * MB);
    assert_eq!(node.rest_bytes + node.children.iter().map(|c| c.bytes).sum::<u64>(), node.bytes);
}

#[test]
fn a_state_that_cannot_be_written_does_not_leave_the_old_one_standing() {
    let t = Temp::new("full");
    t.file("a/one", MB);
    let state = Temp::new("full-state");
    let mut asked = plan(&[&t.0]);
    asked.state = Some(state.0.clone());
    weigh(asked.clone()).unwrap();
    let saved = fs::read_dir(&state.0).unwrap().next().unwrap().unwrap().path();
    // A folder where the new state would be written.
    fs::create_dir(saved.with_extension("writing")).unwrap();
    weigh(asked).unwrap();
    assert!(!saved.exists());
}
