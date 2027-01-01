//! Topics' own Trash, for the systems that have none: a folder goes in whole but
//! for what can be rebuilt, says where it came from, and is deleted for good only
//! from in there, only when Topics wrote it, after 7 days (or after one, when the
//! disk is short). The command that puts it back: `scripts/lib/git/topics-trash.test.ts`.
//!
//! @covers WORKTREE-09

use std::cell::Cell;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use tempfile::TempDir;
use topics_server_core::js::now_ms;
use topics_server_worktrees::api::*;

const DAY: i64 = 24 * 3_600_000;
const MINUTE: i64 = 60_000;

fn sh(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "init.defaultBranch=main"])
        .args(args)
        .current_dir(dir)
        .output()
        .expect("git runs");
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

fn write(path: PathBuf, text: &str) {
    fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
    fs::write(path, text).expect("write");
}

/// A repository and its worktree, with a folder that can be rebuilt and an ignored
/// file only the worktree has.
struct Bench {
    _dir: TempDir,
    base: PathBuf,
    repo: PathBuf,
    wt: PathBuf,
    trash: PathBuf,
    head: String,
}

impl Bench {
    fn new() -> Bench {
        let dir = TempDir::new().expect("temp dir");
        let base = canonical_path(dir.path());
        let (repo, wt) = (base.join("repo"), base.join("worktrees/app/work"));
        fs::create_dir(&repo).expect("mkdir");
        sh(&repo, &["init", "-q"]);
        write(repo.join(".gitignore"), "node_modules/\nbuild/\n");
        sh(&repo, &["add", "-A"]);
        sh(&repo, &["commit", "-qm", "base"]);
        fs::create_dir_all(base.join("worktrees/app")).expect("mkdir");
        sh(&repo, &["worktree", "add", "-q", "-b", "topics/own", &wt.to_string_lossy()]);
        sh(&wt, &["commit", "-q", "--allow-empty", "-m", "work"]);
        write(wt.join("node_modules/x.js"), "x");
        write(wt.join("build/notes.docx"), "only here");
        let head = sh(&wt, &["rev-parse", "HEAD"]);
        Bench { _dir: dir, trash: base.join("home/removed-folders"), base, repo, wt, head }
    }

    fn put(&self, path: &Path, at: i64) -> Result<(), String> {
        move_to_own_trash(path, &self.trash, Some("card-1".into()), at)
    }

    /// A folder that is no checkout, put in `ago` before `now`.
    fn plain(&self, name: &str, now: i64, ago: i64) {
        let from = self.base.join("worktrees/app").join(name);
        write(from.join("f.txt"), name);
        self.put(&from, now - ago).expect("in the Trash");
    }

    fn expire(&self, now: i64, free_gb: Option<f64>) -> usize {
        expire_own_trash(&self.trash, now, 12.0, &|| free_gb, &|_| None)
    }

    fn left(&self) -> Vec<String> {
        let mut names: Vec<String> = own_trash_entries(&self.trash).into_iter().map(|(_, entry)| entry.name).collect();
        names.sort();
        names
    }

    fn refs(&self) -> String {
        sh(&self.repo, &["for-each-ref", "refs/topics"])
    }

    fn untouched(&self) {
        assert!(self.wt.join("build/notes.docx").exists());
        assert!(self.trash.read_dir().is_ok_and(|mut names| names.next().is_none()), "nothing left in there");
        assert_eq!(self.refs(), "");
    }
}

#[test]
fn a_folder_goes_in_with_what_only_it_had_and_says_where_it_came_from() {
    let b = Bench::new();
    b.put(&b.wt, 1_798_000_000_000).expect("in the Trash");
    assert!(!b.wt.exists());
    let (since, entry) = own_trash_entries(&b.trash).remove(0);
    let text = |path: &Path| path.to_string_lossy().replace('\\', "/");
    assert_eq!((since, entry.from.as_str(), entry.name.as_str()), (1_798_000_000_000, &*b.wt.to_string_lossy(), "work"));
    assert_eq!(entry.repo.as_deref().map(|repo| text(&canonical_path(Path::new(repo)))), Some(text(&b.repo)));
    assert_eq!((entry.branch.as_deref(), entry.head.as_ref(), entry.task.as_deref()), (Some("topics/own"), Some(&b.head), Some("card-1")));
    let folder = b.trash.join(&entry.id).join("folder");
    assert_eq!(fs::read_to_string(folder.join("build/notes.docx")).expect("whole"), "only here");
    assert!(!folder.join("node_modules").exists(), "it can be rebuilt");
    assert!(entry.bytes > 0);
}

#[test]
fn a_folder_that_cannot_be_moved_stays_and_leaves_no_entry_or_ref() {
    let b = Bench::new();
    // Every system refuses to rename `folder/.`.
    let why = b.put(&b.wt.join("."), now_ms()).expect_err("refused");
    assert!(why.starts_with("non spostata nel cestino di Topics: "), "{why}");
    b.untouched();
}

#[cfg(windows)]
#[test]
fn a_folder_somebody_works_in_stays_whole() {
    let b = Bench::new();
    let open = fs::File::open(b.wt.join("build/notes.docx")).expect("open");
    let why = b.put(&b.wt, now_ms()).expect_err("refused");
    assert!(why.contains("aperto nella cartella"), "{why}");
    drop(open);
    assert!(b.wt.join("node_modules/x.js").exists());
    b.untouched();
}

#[cfg(target_os = "linux")]
#[test]
fn a_trash_on_another_disk_leaves_the_folder_whole() {
    let b = Bench::new();
    let elsewhere = TempDir::new_in("/dev/shm").expect("a memory disk");
    let why = move_to_own_trash(&b.wt, elsewhere.path(), None, now_ms()).expect_err("refused");
    assert!(why.contains("altro disco"), "{why}");
    assert!(b.wt.join("node_modules/x.js").exists() && b.refs().is_empty());
    assert!(elsewhere.path().read_dir().expect("dir").next().is_none());
}

#[test]
fn seven_days_and_not_before_and_a_clock_set_back_waits() {
    let (b, now) = (Bench::new(), now_ms());
    b.plain("old", now, 7 * DAY + MINUTE);
    b.plain("young", now, 7 * DAY - MINUTE);
    b.plain("ahead", now, -30 * DAY);
    assert_eq!(b.expire(now - 60 * DAY, Some(100.0)), 0);
    assert_eq!(b.expire(now, Some(100.0)), 1);
    assert_eq!(b.left(), ["ahead", "young"]);
}

#[test]
fn on_a_short_disk_the_oldest_go_first_only_until_there_is_room() {
    let (b, now) = (Bench::new(), now_ms());
    for (name, ago) in [("c", 2 * DAY), ("a", 5 * DAY), ("b", 3 * DAY), ("fresh", DAY - MINUTE)] {
        b.plain(name, now, ago);
    }
    let free = Cell::new(10.0);
    let filling = || Some(free.replace(free.get() + 1.0));
    assert_eq!(expire_own_trash(&b.trash, now, 12.0, &filling, &|_| None), 2);
    assert_eq!(b.left(), ["c", "fresh"]);
    assert_eq!(b.expire(now, Some(1.0)), 1);
    assert_eq!(b.left(), ["fresh"], "never before 24 hours");
    assert_eq!(b.expire(now + 2 * DAY, None), 0, "a disk nobody could measure is not a short one");
}

#[cfg(unix)]
#[test]
fn only_what_topics_put_there_goes_and_no_link_is_followed() {
    use std::os::unix::fs::symlink;
    let (b, now) = (Bench::new(), now_ms());
    let outside = b.base.join("outside");
    write(outside.join("folder/f.txt"), "mine");
    b.plain("with-link", now, 8 * DAY);
    let id = own_trash_entries(&b.trash).remove(0).1.id;
    symlink(&outside, b.trash.join(&id).join("folder/link")).expect("link");
    let card = fs::read_to_string(b.trash.join(&id).join("entry.json")).expect("card");
    let renamed = |to: &str| card.replace(&id, to);
    // A card that names another entry, no card, a name of somebody's.
    write(b.trash.join("1700000000000-aaaaaa/entry.json"), &card);
    fs::create_dir(b.trash.join("1700000000000-aaaaaa/folder")).expect("mkdir");
    fs::create_dir_all(b.trash.join("1700000000000-bbbbbb/folder")).expect("mkdir");
    write(b.trash.join("mine/entry.json"), &renamed("mine"));
    fs::create_dir(b.trash.join("mine/folder")).expect("mkdir");
    // These lead to what looks like an entry in every way: only being a link says no.
    write(outside.join("entry.json"), &renamed("1700000000000-cccccc"));
    symlink(&outside, b.trash.join("1700000000000-cccccc")).expect("link");
    write(b.trash.join("1700000000000-dddddd/entry.json"), &renamed("1700000000000-dddddd"));
    symlink(&outside, b.trash.join("1700000000000-dddddd/folder")).expect("link");
    assert_eq!(b.expire(now, Some(100.0)), 1);
    assert_eq!(fs::read_to_string(outside.join("folder/f.txt")).expect("still there"), "mine");
    assert_eq!(b.trash.read_dir().expect("dir").count(), 5);
}

#[cfg(unix)]
#[test]
fn a_trash_that_is_itself_a_link_is_neither_filled_nor_emptied() {
    let (b, now) = (Bench::new(), now_ms());
    b.plain("old", now, 8 * DAY);
    let real = b.base.join("elsewhere");
    fs::rename(&b.trash, &real).expect("rename");
    std::os::unix::fs::symlink(&real, &b.trash).expect("link");
    assert_eq!(b.expire(now, Some(100.0)), 0);
    assert!(b.put(&b.wt, now).is_err() && b.wt.exists());
    assert_eq!(real.read_dir().expect("dir").count(), 1);
}

#[test]
fn the_commit_is_held_until_the_folder_goes_for_good() {
    let (b, now) = (Bench::new(), now_ms());
    b.put(&b.wt, now - 8 * DAY).expect("in the Trash");
    // What the callers do next: git forgets the folder, and the branch may go.
    sh(&b.repo, &["worktree", "remove", &b.wt.to_string_lossy()]);
    sh(&b.repo, &["branch", "-D", "topics/own"]);
    assert!(sh(&b.repo, &["for-each-ref", "--contains", &b.head, "refs/topics"]).contains("archive/trash/"));
    assert_eq!(b.expire(now, Some(100.0)), 1);
    assert_eq!((b.refs().as_str(), b.trash.read_dir().expect("dir").count()), ("", 0));
}
