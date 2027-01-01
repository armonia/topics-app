//! The cases of `server/services/topics-trash.test.ts`, on real git and real removals.

use std::cell::Cell;
use std::process::Command;

use super::*;

const HOUR: i64 = 3_600_000;
const DAY: i64 = 24 * HOUR;
const NOW: i64 = 1_800_000_000_000;

struct Bench {
    base: PathBuf,
    repo: PathBuf,
    wt: PathBuf,
    dir: PathBuf,
}

impl Drop for Bench {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.base);
    }
}

fn run(cwd: &Path, args: &[&str]) -> String {
    let mut all = vec!["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"];
    all.extend(args);
    let out = Command::new("git").current_dir(cwd).args(all).output().expect("git");
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

fn bench(name: &str) -> Bench {
    let base = std::env::temp_dir().join(format!("topics-trash-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(base.join("worktrees/proj")).expect("base");
    let base = base.canonicalize().expect("base");
    let (repo, wt, dir) = (base.join("repo"), base.join("worktrees/proj/wt"), base.join("home/removed-folders"));
    run(&base, &["init", "-q", "-b", "main", "repo"]);
    std::fs::write(repo.join(".gitignore"), "node_modules/\nbuild/\n").expect("ignore");
    std::fs::write(repo.join("a.txt"), "a\n").expect("file");
    run(&repo, &["add", "-A"]);
    run(&repo, &["commit", "-q", "-m", "base"]);
    run(&repo, &["worktree", "add", "-q", "-b", "topics/own", &wt.to_string_lossy(), "main"]);
    for folder in ["node_modules", "build"] {
        std::fs::create_dir(wt.join(folder)).expect("folder");
    }
    std::fs::write(wt.join("node_modules/x.js"), "x").expect("x");
    std::fs::write(wt.join("build/notes.docx"), "only here").expect("notes");
    Bench { base, repo, wt, dir }
}

fn put(dir: &Path, path: &Path, origin: &Origin, now_ms: i64) -> Result<TrashEntry, String> {
    move_to_topics_trash(path, origin, &Move { dir, now_ms, device_of: &device_of, rename: &|a, b| std::fs::rename(a, b) })
}

impl Bench {
    fn origin(&self) -> Origin {
        Origin { task: Some("card-1".into()), ..origin_of(&self.wt) }
    }
    fn refs(&self) -> String {
        run(&self.repo, &["for-each-ref", "refs/topics"])
    }
    fn entry(&self, name: &str, ago: i64) {
        let from = self.base.join("worktrees/proj").join(name);
        std::fs::create_dir(&from).expect("folder");
        std::fs::write(from.join("f.txt"), name).expect("f");
        put(&self.dir, &from, &Origin::default(), NOW - ago).expect("moved");
    }
    fn left(&self) -> Vec<String> {
        let mut names: Vec<String> = list_topics_trash(&self.dir).into_iter().map(|e| e.name).collect();
        names.sort();
        names
    }
}

#[test]
fn a_folder_goes_in_without_what_can_be_rebuilt_and_says_where_it_came_from() {
    let b = bench("in");
    let head = run(&b.wt, &["rev-parse", "HEAD"]);
    let entry = put(&b.dir, &b.wt, &b.origin(), NOW).expect("moved");
    assert!(!b.wt.exists());
    assert_eq!(entry.repo.as_deref(), Some(&*b.repo.to_string_lossy()));
    assert_eq!((entry.branch.as_deref(), entry.head.as_deref(), entry.task.as_deref()), (Some("topics/own"), Some(&*head), Some("card-1")));
    let folder = b.dir.join(&entry.id).join("folder");
    assert_eq!(std::fs::read_to_string(folder.join("build/notes.docx")).expect("kept"), "only here");
    assert!(!folder.join("node_modules").exists());
    assert!(b.refs().contains(&trash_ref(&entry.id)), "{}", b.refs());
}

#[test]
fn another_disk_or_a_failed_rename_leaves_the_folder_and_nothing_behind() {
    let b = bench("stays");
    let disks = Cell::new(0);
    let two = |_: &Path| {
        disks.set(disks.get() + 1);
        Ok(disks.get())
    };
    let other = move_to_topics_trash(&b.wt, &b.origin(), &Move { dir: &b.dir, now_ms: NOW, device_of: &two, rename: &|a, c| std::fs::rename(a, c) });
    assert!(other.expect_err("refused").contains("altro disco"));
    assert!(b.wt.join("node_modules/x.js").exists());
    let busy = |_: &Path, _: &Path| Err(std::io::Error::other("EBUSY"));
    let failed = move_to_topics_trash(&b.wt, &b.origin(), &Move { dir: &b.dir, now_ms: NOW, device_of: &device_of, rename: &busy });
    assert!(failed.expect_err("refused").contains("EBUSY"));
    assert!(b.wt.join("build/notes.docx").exists());
    assert_eq!((std::fs::read_dir(&b.dir).expect("dir").count(), b.refs()), (0, String::new()));
}

#[test]
fn seven_days_and_not_before_and_a_clock_set_back_only_waits() {
    let b = bench("days");
    for (name, ago) in [("old", 7 * DAY + 60_000), ("young", 7 * DAY - 60_000), ("ahead", -30 * DAY)] {
        b.entry(name, ago);
    }
    let room = || Some(100.0);
    assert_eq!(expire_topics_trash(&b.dir, NOW - 60 * DAY, 12.0, &room, &|_| None), 0);
    assert_eq!(expire_topics_trash(&b.dir, NOW, 12.0, &room, &|_| None), 1);
    assert_eq!(b.left(), ["ahead", "young"]);
}

#[test]
fn a_short_disk_takes_the_oldest_until_there_is_room_and_never_before_a_day() {
    let b = bench("short");
    for (name, ago) in [("c", 2 * DAY), ("a", 5 * DAY), ("b", 3 * DAY), ("fresh", DAY - 60_000)] {
        b.entry(name, ago);
    }
    let free = Cell::new(10.0);
    let filling = || {
        free.set(free.get() + 1.0);
        Some(free.get() - 1.0)
    };
    assert_eq!(expire_topics_trash(&b.dir, NOW, 12.0, &filling, &|_| None), 2);
    assert_eq!(b.left(), ["c", "fresh"]);
    assert_eq!(expire_topics_trash(&b.dir, NOW, 12.0, &|| Some(1.0), &|_| None), 1);
    assert_eq!(b.left(), ["fresh"]);
    assert_eq!(expire_topics_trash(&b.dir, NOW + 2 * DAY, 12.0, &|| None, &|_| None), 0, "a disk nobody measured is not short");
}

#[cfg(unix)]
#[test]
fn only_what_topics_put_there_goes_and_no_link_is_followed() {
    use std::os::unix::fs::symlink;
    let b = bench("links");
    let outside = b.base.join("outside");
    std::fs::create_dir_all(outside.join("folder")).expect("outside");
    std::fs::write(outside.join("folder/f.txt"), "mine").expect("f");
    b.entry("with-link", 8 * DAY);
    let entry = list_topics_trash(&b.dir).remove(0);
    symlink(&outside, b.dir.join(&entry.id).join("folder/link")).expect("link");
    let card = |id: &str| serde_json::to_string(&TrashEntry { id: id.into(), ..entry.clone() }).expect("card");
    // A card that names another entry, one without a card, links in place of an entry or its folder, a person's folder.
    std::fs::create_dir_all(b.dir.join("1700000000000-aaaaaa/folder")).expect("a");
    std::fs::write(b.dir.join("1700000000000-aaaaaa/entry.json"), card(&entry.id)).expect("a");
    std::fs::create_dir_all(b.dir.join("1700000000000-bbbbbb/folder")).expect("b");
    std::fs::write(outside.join("entry.json"), card("1700000000000-cccccc")).expect("c");
    symlink(&outside, b.dir.join("1700000000000-cccccc")).expect("c");
    std::fs::create_dir(b.dir.join("1700000000000-dddddd")).expect("d");
    std::fs::write(b.dir.join("1700000000000-dddddd/entry.json"), card("1700000000000-dddddd")).expect("d");
    symlink(&outside, b.dir.join("1700000000000-dddddd/folder")).expect("d");
    std::fs::create_dir_all(b.dir.join("mine/folder")).expect("mine");
    std::fs::write(b.dir.join("mine/entry.json"), card("mine")).expect("mine");
    assert_eq!(expire_topics_trash(&b.dir, NOW, 12.0, &|| Some(100.0), &|_| None), 1);
    assert_eq!(std::fs::read_to_string(outside.join("folder/f.txt")).expect("untouched"), "mine");
    assert_eq!(std::fs::read_dir(&b.dir).expect("dir").count(), 5);
    // A Trash that is itself a link is neither filled nor emptied.
    let real = b.base.join("elsewhere");
    std::fs::rename(&b.dir, &real).expect("move");
    symlink(&real, &b.dir).expect("link");
    assert_eq!(expire_topics_trash(&b.dir, NOW, 12.0, &|| Some(1.0), &|_| None), 0);
    assert!(put(&b.dir, &b.wt, &b.origin(), NOW).is_err() && b.wt.exists());
}

#[test]
fn an_entry_gone_for_good_holds_its_commit_no_longer() {
    let b = bench("ref");
    put(&b.dir, &b.wt, &b.origin(), NOW - 8 * DAY).expect("moved");
    assert!(!b.refs().is_empty());
    assert_eq!(expire_topics_trash(&b.dir, NOW, 12.0, &|| Some(100.0), &|_| None), 1);
    assert_eq!((b.refs(), std::fs::read_dir(&b.dir).expect("dir").count()), (String::new(), 0));
}

#[test]
fn the_card_of_a_folder_is_read_through_its_topic_or_its_latest_attempt() {
    let db = Connection::open_in_memory().expect("db");
    db.execute_batch(
        "CREATE TABLE worktrees (id TEXT, abs_path TEXT); CREATE TABLE topics (id TEXT, worktree_id TEXT);
         CREATE TABLE tasks (id TEXT, assigned_topic_id TEXT);
         CREATE TABLE task_attempts (task_id TEXT, worktree_id TEXT, state TEXT, created_at TEXT);
         INSERT INTO worktrees VALUES ('w1', '/a'), ('w2', '/b');
         INSERT INTO topics VALUES ('t', 'w1'); INSERT INTO tasks VALUES ('card-9', 't'), ('card-2', NULL);
         INSERT INTO task_attempts VALUES ('card-2', 'w2', 'running', '1');",
    )
    .expect("rows");
    assert_eq!(task_of_folder(&db, "/a").as_deref(), Some("card-9"));
    assert_eq!(task_of_folder(&db, "/b").as_deref(), Some("card-2"));
    assert_eq!(task_of_folder(&db, "/c"), None);
}
