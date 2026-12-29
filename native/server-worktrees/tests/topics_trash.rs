//! The cases of Bun's `topics-trash.test.ts`: a folder goes in whole but for what
//! can be rebuilt, says where it came from, and is deleted for good only from in
//! there, only when Topics wrote it, after 7 days (or after one, when the disk is
//! short). Real git and real removals, all under a temporary folder.

use std::cell::Cell;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::Value;
use topics_server_core::{js, Db};
use topics_server_worktrees::api::{
    expire_topics_trash, folder_trash, list_topics_trash, move_to_topics_trash, ExpireDeps, FolderOrigin, MoveDeps, Moved,
};

const HOUR: i64 = 3_600_000;
const DAY: i64 = 24 * HOUR;

fn git(cwd: &Path, args: &[&str]) -> (bool, String) {
    let mut command = Command::new("git");
    command.arg("-C").arg(cwd).args(["-c", "user.name=t", "-c", "user.email=t@t"]).args(args);
    for (name, _) in std::env::vars_os() {
        if name.to_str().is_some_and(|n| n.starts_with("GIT_")) {
            command.env_remove(name);
        }
    }
    let out = command.output().expect("git");
    (out.status.success(), String::from_utf8_lossy(&out.stdout).trim().to_string())
}

struct Bench {
    _temp: tempfile::TempDir,
    root: PathBuf,
    repo: PathBuf,
    wt: PathBuf,
    dir: PathBuf,
    head: String,
}

impl Bench {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(temp.path()).unwrap();
        let (repo, wt, dir) = (root.join("repo"), root.join("worktrees/proj/wt"), root.join("home/removed-folders"));
        fs::create_dir_all(root.join("worktrees/proj")).unwrap();
        git(&root, &["init", "-q", "-b", "main", "repo"]);
        fs::write(repo.join(".gitignore"), "node_modules/\nbuild/\n").unwrap();
        fs::write(repo.join("a.txt"), "a\n").unwrap();
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-q", "-m", "base"]);
        assert!(git(&repo, &["worktree", "add", "-q", "-b", "topics/own", wt.to_str().unwrap(), "main"]).0);
        git(&wt, &["commit", "-q", "--allow-empty", "-m", "work"]);
        let head = git(&wt, &["rev-parse", "HEAD"]).1;
        for d in ["node_modules", "build"] {
            fs::create_dir(wt.join(d)).unwrap();
        }
        fs::write(wt.join("node_modules/x.js"), "x").unwrap();
        fs::write(wt.join("build/notes.docx"), "only here").unwrap();
        Self { _temp: temp, root, repo, wt, dir, head }
    }

    fn origin(&self) -> FolderOrigin {
        FolderOrigin { repo: Some(self.repo.display().to_string()), branch: Some("topics/own".into()), task: Some("card-1".into()), worktree_id: None }
    }

    fn move_at(&self, now_ms: i64) -> Result<Moved, String> {
        move_to_topics_trash(&self.wt, &self.origin(), &MoveDeps { now_ms, ..MoveDeps::real(self.dir.clone()) })
    }

    fn expire(&self, now_ms: i64, free: Option<f64>) -> usize {
        expire_topics_trash(&ExpireDeps { dir: self.dir.clone(), now_ms, floor_gb: 12.0, free_gb: &|| free })
    }

    /// An entry as Topics leaves it, put in `ago` ms before `now`.
    fn entry(&self, name: &str, now: i64, ago: i64) {
        let from = self.root.join("worktrees/proj").join(name);
        fs::create_dir(&from).unwrap();
        fs::write(from.join("f.txt"), name).unwrap();
        move_to_topics_trash(&from, &FolderOrigin::default(), &MoveDeps { now_ms: now - ago, ..MoveDeps::real(self.dir.clone()) }).expect("moved");
    }

    fn left(&self) -> Vec<String> {
        let mut names: Vec<String> = list_topics_trash(&self.dir).into_iter().map(|e| e.card.name).collect();
        names.sort();
        names
    }

    fn refs(&self) -> String {
        git(&self.repo, &["for-each-ref", "refs/topics"]).1
    }

    fn names(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        names.sort();
        names
    }
}

#[test]
fn the_folder_goes_in_without_what_can_be_rebuilt_and_says_where_it_came_from() {
    let b = Bench::new();
    let at = 1_798_106_400_000;
    let moved = b.move_at(at).expect("moved");
    assert!(!b.wt.exists());
    let entries = list_topics_trash(&b.dir);
    let (card, folder) = (&entries[0].card, &entries[0].folder);
    assert_eq!(
        (card.from.as_str(), card.name.as_str(), card.repo.as_deref(), card.branch.as_deref(), card.head.as_deref(), card.task.as_deref()),
        (b.wt.to_str().unwrap(), "wt", b.repo.to_str(), Some("topics/own"), Some(b.head.as_str()), Some("card-1"))
    );
    assert_eq!((card.at.as_str(), card.bytes, folder), (js::iso_time(at).as_str(), moved.bytes, &moved.target));
    assert_eq!(fs::read_to_string(folder.join("build/notes.docx")).unwrap(), "only here");
    assert!(!folder.join("node_modules").exists());
    assert!(b.refs().contains(&b.head));
}

#[test]
fn another_disk_the_folder_stays_whole_and_nothing_is_copied() {
    let b = Bench::new();
    let device = |p: &Path| Ok(if p == b.wt { 1 } else { 2 });
    let deps = MoveDeps { device_of: &device, ..MoveDeps::real(b.dir.clone()) };
    let error = move_to_topics_trash(&b.wt, &b.origin(), &deps).unwrap_err();
    assert!(error.contains("altro disco"), "{error}");
    assert!(b.wt.join("node_modules/x.js").exists());
    assert!(Bench::names(&b.dir).is_empty() && b.refs().is_empty());
}

#[test]
fn a_rename_that_fails_leaves_the_folder_and_no_entry_or_ref_behind() {
    let b = Bench::new();
    let rename = |_: &Path, _: &Path| Err(std::io::Error::other("EBUSY"));
    let deps = MoveDeps { rename: &rename, ..MoveDeps::real(b.dir.clone()) };
    let error = move_to_topics_trash(&b.wt, &b.origin(), &deps).unwrap_err();
    assert!(error.contains("EBUSY"), "{error}");
    assert!(b.wt.join("build/notes.docx").exists());
    assert!(Bench::names(&b.dir).is_empty() && b.refs().is_empty());
}

#[test]
fn seven_days_and_not_before_and_a_clock_set_back_only_makes_it_wait() {
    let b = Bench::new();
    let now = js::now_ms();
    b.entry("old", now, 7 * DAY + 60_000);
    b.entry("young", now, 7 * DAY - 60_000);
    b.entry("ahead", now, -30 * DAY);
    assert_eq!(b.expire(now - 60 * DAY, Some(100.0)), 0);
    assert_eq!(b.expire(now, Some(100.0)), 1);
    assert_eq!(b.left(), ["ahead", "young"]);
}

#[test]
fn a_short_disk_takes_the_oldest_first_only_until_there_is_room_and_never_before_a_day() {
    let b = Bench::new();
    let now = js::now_ms();
    for (name, ago) in [("c", 2 * DAY), ("a", 5 * DAY), ("b", 3 * DAY), ("fresh", DAY - 60_000)] {
        b.entry(name, now, ago);
    }
    let free = Cell::new(10.0);
    let rising = || {
        free.set(free.get() + 1.0);
        Some(free.get() - 1.0)
    };
    assert_eq!(expire_topics_trash(&ExpireDeps { dir: b.dir.clone(), now_ms: now, floor_gb: 12.0, free_gb: &rising }), 2);
    assert_eq!(b.left(), ["c", "fresh"]);
    assert_eq!(b.expire(now, Some(1.0)), 1);
    assert_eq!(b.left(), ["fresh"]);
    // A disk nobody could measure is not a short one.
    assert_eq!(b.expire(now + 2 * DAY, None), 0);
}

#[cfg(unix)]
#[test]
fn only_what_topics_put_there_goes_no_link_is_followed() {
    use std::os::unix::fs::symlink;
    let b = Bench::new();
    let now = js::now_ms();
    let outside = b.root.join("outside");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("keep.txt"), "mine").unwrap();
    b.entry("with-link", now, 8 * DAY);
    let entry = list_topics_trash(&b.dir).remove(0);
    symlink(&outside, entry.folder.join("link")).unwrap();
    let card: Value = serde_json::from_slice(&fs::read(b.dir.join(&entry.card.id).join("entry.json")).unwrap()).unwrap();
    let named = |id: &str| {
        let mut card = card.clone();
        card["id"] = Value::from(id);
        card.to_string()
    };
    let make = |name: &str| fs::create_dir_all(b.dir.join(name)).unwrap();
    // An entry whose card names another one, one with no card, links in place of
    // an entry or its folder, somebody's folder.
    make("1700000000000-aaaaaa/folder");
    fs::write(b.dir.join("1700000000000-aaaaaa/entry.json"), card.to_string()).unwrap();
    make("1700000000000-bbbbbb/folder");
    // The link leads to what looks like an entry in every way.
    fs::create_dir(outside.join("folder")).unwrap();
    fs::write(outside.join("folder/f.txt"), "mine").unwrap();
    fs::write(outside.join("entry.json"), named("1700000000000-cccccc")).unwrap();
    symlink(&outside, b.dir.join("1700000000000-cccccc")).unwrap();
    make("1700000000000-dddddd");
    fs::write(b.dir.join("1700000000000-dddddd/entry.json"), named("1700000000000-dddddd")).unwrap();
    symlink(&outside, b.dir.join("1700000000000-dddddd/folder")).unwrap();
    make("mine/folder");
    fs::write(b.dir.join("mine/entry.json"), named("mine")).unwrap();
    assert_eq!(b.expire(now, Some(100.0)), 1);
    assert_eq!(Bench::names(&outside), ["entry.json", "folder", "keep.txt"]);
    assert_eq!(fs::read_to_string(outside.join("folder/f.txt")).unwrap(), "mine");
    assert_eq!(
        Bench::names(&b.dir),
        ["1700000000000-aaaaaa", "1700000000000-bbbbbb", "1700000000000-cccccc", "1700000000000-dddddd", "mine"]
    );
}

#[cfg(unix)]
#[test]
fn a_trash_that_is_itself_a_link_is_neither_filled_nor_emptied() {
    let b = Bench::new();
    let now = js::now_ms();
    b.entry("old", now, 8 * DAY);
    let real = b.root.join("elsewhere");
    fs::rename(&b.dir, &real).unwrap();
    std::os::unix::fs::symlink(&real, &b.dir).unwrap();
    assert_eq!(b.expire(now, Some(100.0)), 0);
    assert_eq!(Bench::names(&real).len(), 1);
    assert!(b.move_at(now).is_err());
    assert!(b.wt.exists());
}

#[test]
fn once_it_has_gone_for_good_its_commit_is_no_longer_held() {
    let b = Bench::new();
    b.move_at(js::now_ms() - 8 * DAY).expect("moved");
    assert!(git(&b.repo, &["worktree", "remove", b.wt.to_str().unwrap()]).0);
    assert!(!git(&b.repo, &["for-each-ref", "--contains", &b.head, "refs/topics"]).1.is_empty());
    assert_eq!(b.expire(js::now_ms(), Some(100.0)), 1);
    assert!(b.refs().is_empty() && Bench::names(&b.dir).is_empty());
}

#[test]
fn with_no_trash_of_the_system_the_door_puts_it_in_topics_own_with_the_card_of_its_row() {
    let b = Bench::new();
    let file = b.root.join("topics.db");
    let db = rusqlite::Connection::open(&file).unwrap();
    db.execute_batch(
        "CREATE TABLE topics (id TEXT, worktree_id TEXT);
         CREATE TABLE tasks (id TEXT, status TEXT, archived INTEGER, assigned_topic_id TEXT);
         INSERT INTO topics VALUES ('t', 'wt-1');
         INSERT INTO tasks VALUES ('card-9', 'done', 0, 't');",
    )
    .unwrap();
    drop(db);
    // The e2e server never fills the Trash of whoever runs it: the same answer as
    // a system without one.
    let home = b.root.join("home").display().to_string();
    let door = folder_trash(Some(Db::new(Some(file), [])), move |name| match name {
        "TOPICS_E2E" => Some("1".into()),
        "TOPICS_HOME" => Some(home.clone()),
        _ => None,
    });
    let origin = FolderOrigin { task: None, worktree_id: Some("wt-1".into()), ..b.origin() };
    let weighs = door(&b.wt, &origin).expect("moved");
    let card = list_topics_trash(&b.dir).remove(0).card;
    assert_eq!((card.from.as_str(), card.task.as_deref(), weighs), (b.wt.to_str().unwrap(), Some("card-9"), Some(card.bytes)));
}
