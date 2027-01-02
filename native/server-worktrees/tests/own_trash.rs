//! Topics' own Trash, for the systems that have none: a folder goes in whole but
//! for what can be rebuilt, says where it came from, and is deleted for good only
//! from in there, only when Topics wrote it, after 7 days (or after one, when the
//! disk is short), and never while the clock of the computer has just jumped. What
//! only it holds is written down as it goes in. It goes back where it was,
//! registered in git again, or stays whole in there.
//!
//! @covers WORKTREE-09

use std::cell::Cell;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use tempfile::TempDir;
use topics_server_core::js::{iso_time, now_ms};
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
    clock: OwnTrashClock,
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
        Bench { _dir: dir, trash: base.join("home/removed-folders"), base, repo, wt, head, clock: OwnTrashClock::default() }
    }

    fn put(&self, path: &Path, at: i64) -> Result<(), String> {
        move_to_own_trash(path, &self.trash, OwnTrashLabel { task: Some("card-1".into()), ..Default::default() }, at)
    }

    /// A folder that is no checkout, put in `ago` before `now`.
    fn plain(&self, name: &str, now: i64, ago: i64) {
        let from = self.base.join("worktrees/app").join(name);
        write(from.join("f.txt"), name);
        self.put(&from, now - ago).expect("in the Trash");
    }

    fn expire(&self, now: i64, free_gb: Option<f64>) -> usize {
        expire_own_trash(&self.trash, &self.clock, now, 12.0, &|| free_gb, &|_| None)
    }

    /// A round every half hour for the day before `now`, short of the last half hour: the
    /// round at `now` ends the first hold and deletes what it may.
    fn on_for_almost_a_day(&self, now: i64) {
        for ago in (1..=48).rev() {
            assert_eq!(self.expire(now - ago * 30 * MINUTE, Some(100.0)), 0, "held");
        }
    }

    /// Topics closed and opened again: nothing stays in memory.
    fn restart(&mut self) {
        self.clock = OwnTrashClock::default();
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
    assert_eq!(entry.only_here.as_deref(), Some("file ignorato suo: build/"));
}

/// The pictures and the videos of a run of tests are on no branch, and a card points at them:
/// they go in with the folder, which then waits for a person.
///
/// @covers WORKTREE-09
#[test]
fn what_a_run_of_tests_showed_goes_in_with_the_folder() {
    for name in ["test-results", "playwright-report"] {
        let b = Bench::new();
        fs::remove_dir_all(b.wt.join("build")).expect("rm");
        write(b.repo.join(".git/info/exclude"), &format!("{name}\n"));
        write(b.wt.join(name).join("card/proof.webm"), "seen that day");
        b.put(&b.wt, now_ms()).expect("in the Trash");
        let entry = own_trash_entries(&b.trash).remove(0).1;
        let folder = b.trash.join(&entry.id).join("folder");
        assert_eq!(fs::read_to_string(folder.join(name).join("card/proof.webm")).expect("whole"), "seen that day");
        assert!(!folder.join("node_modules").exists(), "it can be rebuilt");
        assert_eq!(entry.only_here, Some(format!("file ignorato suo: {name}/")));
    }
}

/// The slimming takes `node_modules` without looking inside, and no question about ignored
/// files enters it: a repository in there is found before either.
#[test]
fn a_repository_inside_is_found_before_anything_is_taken_out() {
    let (b, lib) = (Bench::new(), "node_modules/lib");
    fs::remove_dir_all(b.wt.join("build")).expect("rm");
    write(b.wt.join(lib).join("code.rs"), "never published");
    sh(&b.wt.join(lib), &["init", "-q"]);
    sh(&b.wt.join(lib), &["add", "-A"]);
    sh(&b.wt.join(lib), &["commit", "-qm", "never published"]);
    b.put(&b.wt, now_ms()).expect("in the Trash");
    let entry = own_trash_entries(&b.trash).remove(0).1;
    let why = entry.only_here.expect("found");
    assert!(why.starts_with("contiene un repository git: ") && why.contains("lib"), "{why}");
    let inside = b.trash.join(&entry.id).join("folder").join(lib);
    assert_eq!(sh(&inside, &["log", "--format=%s"]), "never published");
}

/// What can be rebuilt is no reason: a folder with nothing of its own still goes in time.
#[test]
fn a_folder_with_only_what_can_be_rebuilt_waits_for_nobody() {
    let b = Bench::new();
    fs::remove_dir_all(b.wt.join("build")).expect("rm");
    write(b.repo.join(".git/info/exclude"), "target\n.next\n");
    write(b.wt.join("target/CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55");
    write(b.wt.join("target/debug/app"), "built");
    write(b.wt.join(".next/build-id"), "built");
    b.put(&b.wt, now_ms()).expect("in the Trash");
    let entry = own_trash_entries(&b.trash).remove(0).1;
    assert_eq!(entry.only_here, None);
    assert!(!b.trash.join(&entry.id).join("folder/target").exists());
}

/// Nobody could tell is an answer like the others: git that does not read the folder, a
/// search that runs out of time, a card written by somebody who did not look.
#[test]
fn a_doubt_about_what_is_only_there_counts_as_something_found() {
    let b = Bench::new();
    write(b.repo.join(".git/worktrees/work/index"), "not an index");
    b.put(&b.wt, now_ms()).expect("in the Trash");
    let (_, entry) = own_trash_entries(&b.trash).remove(0);
    assert_eq!(entry.only_here.as_deref(), Some("git non risponde"));

    let late = nested_repository_inside(&b.repo, std::time::Instant::now()).expect_err("no time at all");
    assert_eq!(late.kind(), std::io::ErrorKind::TimedOut);

    let at = b.trash.join(&entry.id).join("entry.json");
    let mut card: serde_json::Value = serde_json::from_slice(&fs::read(&at).expect("card")).expect("json");
    let mut said = |only_here: Option<serde_json::Value>| {
        let fields = card.as_object_mut().expect("a card");
        fields.remove("only_here");
        fields.extend(only_here.map(|answer| ("only_here".to_owned(), answer)));
        fs::write(&at, card.to_string()).expect("write");
        own_trash_entries(&b.trash).remove(0).1.only_here
    };
    assert!(said(None).is_some(), "silent");
    assert_eq!(said(Some(serde_json::Value::Null)), None, "looked, and found nothing");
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
    let why = move_to_own_trash(&b.wt, elsewhere.path(), OwnTrashLabel::default(), now_ms()).expect_err("refused");
    assert!(why.contains("altro disco"), "{why}");
    assert!(b.wt.join("node_modules/x.js").exists() && b.refs().is_empty());
    assert!(elsewhere.path().read_dir().expect("dir").next().is_none());
}

#[test]
fn seven_days_and_not_before_and_an_entry_dated_ahead_waits() {
    let (b, now) = (Bench::new(), now_ms());
    b.plain("old", now, 7 * DAY + MINUTE);
    b.plain("young", now, 7 * DAY - MINUTE);
    b.plain("ahead", now, -30 * DAY);
    b.on_for_almost_a_day(now);
    assert_eq!(b.expire(now, Some(100.0)), 1);
    assert_eq!(b.left(), ["ahead", "young"]);
}

#[test]
fn on_a_short_disk_the_oldest_go_first_only_until_there_is_room() {
    let (b, now) = (Bench::new(), now_ms());
    for (name, ago) in [("c", 2 * DAY), ("a", 5 * DAY), ("b", 3 * DAY), ("fresh", DAY - MINUTE)] {
        b.plain(name, now, ago);
    }
    b.on_for_almost_a_day(now);
    let free = Cell::new(10.0);
    let filling = || Some(free.replace(free.get() + 1.0));
    assert_eq!(expire_own_trash(&b.trash, &b.clock, now, 12.0, &filling, &|_| None), 2);
    assert_eq!(b.left(), ["c", "fresh"]);
    assert_eq!(b.expire(now, Some(1.0)), 1);
    assert_eq!(b.left(), ["fresh"], "never before 24 hours");
    assert_eq!(b.expire(now + DAY / 2, None), 0, "a disk nobody could measure is not a short one");
}

/// What a person reads before they delete: what the commit does not have or has otherwise,
/// a repository first and as one name, then the heaviest, nothing that can be rebuilt. The index of
/// the project is not touched. With the project gone nobody can tell which files are
/// elsewhere, and all of them count.
#[test]
fn what_waits_for_a_person_names_what_git_does_not_have() {
    let b = Bench::new();
    write(b.repo.join(".git/info/exclude"), "test-results\n");
    write(b.wt.join("test-results/proof.webm"), "p");
    write(b.wt.join("build/video.mp4"), &"v".repeat(500_000));
    write(b.wt.join("build/tool/code.rs"), &"c".repeat(20_000));
    sh(&b.wt.join("build/tool"), &["init", "-q"]);
    for n in 0..12 {
        write(b.wt.join(format!("build/frames/{n:02}.png")), "p");
    }
    sh(&b.wt, &["init", "-q", "--bare", "build/bare"]);
    b.put(&b.wt, now_ms()).expect("in the Trash");
    let id = own_trash_entries(&b.trash).remove(0).1.id;
    let read = || inside_own_trash(&b.trash, &id).expect("read").expect("there");
    let index = fs::read(b.repo.join(".git/index")).expect("the project's own");
    let inside = read();
    let names: Vec<&str> = inside.files.iter().map(|file| file.path.as_str()).collect();
    assert!(names[..2].contains(&"build/tool/") && names[..2].contains(&"build/bare/"), "lighter than the video: {names:?}");
    assert_eq!(names[2..5], ["build/video.mp4", "build/notes.docx", "build/frames/00.png"]);
    assert_eq!((names.len(), inside.count, inside.repositories), (10, 17, 2), "`.gitignore` and `node_modules/` are no loss, a proof is");
    assert!(inside.told_by_git && inside.bytes >= 520_000);

    write(b.trash.join(&id).join("folder/.gitignore"), "written over, and in no commit");
    assert_eq!(read().count, 18, "the commit has it otherwise");
    assert_eq!(fs::read_dir(b.trash.join(&id)).expect("entry").count(), 2, "no index left behind");
    assert_eq!(fs::read(b.repo.join(".git/index")).expect("the project's own"), index);

    fs::rename(&b.repo, b.base.join("moved")).expect("the project is not there");
    let all = read();
    assert_eq!((all.count, all.told_by_git), (18, false));
    assert_eq!(inside_own_trash(&b.trash, "1700000000000-aaaaaa").expect("read"), None);
}

/// A person deletes no more than they were shown: a commit that no branch has stays in the
/// project.
#[test]
fn a_person_deletes_the_files_they_were_shown_and_never_a_commit() {
    let b = Bench::new();
    b.put(&b.wt, now_ms()).expect("in the Trash");
    let id = own_trash_entries(&b.trash).remove(0).1.id;
    sh(&b.repo, &["worktree", "prune"]);
    sh(&b.repo, &["branch", "-D", "topics/own"]);
    assert_eq!(delete_own_trash(&b.trash, &id), Ok(true));
    assert!(b.left().is_empty() && !b.trash.join(&id).exists());
    sh(&b.repo, &["gc", "-q", "--prune=now"]);
    assert_eq!(sh(&b.repo, &["log", "-1", "--format=%s", &b.head]), "work", "the commit is in the project");

    assert_eq!(delete_own_trash(&b.trash, "1700000000000-aaaaaa"), Ok(false));
}

/// A clock put forward by less than a day opens no hold, and makes an entry of an hour a
/// day old: on a short disk it still waits until Topics has been on for a day.
#[test]
fn on_a_short_disk_a_day_is_a_day_of_topics_on() {
    let (b, start) = (Bench::new(), now_ms());
    // Rounds count from when there is a Trash to go through.
    fs::create_dir_all(&b.trash).expect("mkdir");
    b.on_for_almost_a_day(start);
    assert_eq!(b.expire(start, None), 0);
    b.plain("fresh", start, 0);
    assert_eq!(b.expire(start + 30 * MINUTE, Some(1.0)), 0);
    let ahead = start + DAY;
    assert_eq!(b.clock.hold_left(&b.trash, ahead), None, "no hold sees it");
    for half_hour in 0..48 {
        assert_eq!(b.expire(ahead + half_hour * 30 * MINUTE, Some(1.0)), 0, "round {half_hour}");
    }
    assert_eq!(b.expire(ahead + DAY, Some(1.0)), 1);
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
    b.on_for_almost_a_day(now);
    assert_eq!(b.expire(now, Some(100.0)), 1);
    assert_eq!(fs::read_to_string(outside.join("folder/f.txt")).expect("still there"), "mine");
    assert_eq!(b.trash.read_dir().expect("dir").count(), 6, "five that are not Topics' and the note of the last round");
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
    b.on_for_almost_a_day(now);
    assert_eq!(b.expire(now, Some(100.0)), 1);
    assert_eq!((b.refs().as_str(), b.left().len()), ("", 0));
}

/// @covers WORKTREE-09
#[test]
fn a_clock_put_seven_days_ahead_deletes_nothing_and_nothing_is_lost_once_it_is_right_again() {
    let (b, now) = (Bench::new(), now_ms());
    b.plain("one", now, DAY);
    b.plain("two", now, 2 * DAY);
    b.on_for_almost_a_day(now);
    assert_eq!(b.expire(now, Some(100.0)), 0);
    assert_eq!(b.expire(now + 7 * DAY, Some(100.0)), 0, "eight and nine days old, by that clock");
    assert_eq!(b.expire(now + 7 * DAY + 30 * MINUTE, Some(1.0)), 0, "not even on a full disk");
    for half_hour in 0..=48 {
        assert_eq!(b.expire(now + half_hour * 30 * MINUTE, Some(100.0)), 0, "right again, round {half_hour}");
    }
    assert_eq!(b.left(), ["one", "two"]);
}

/// @covers WORKTREE-09
#[test]
fn the_first_round_ever_holds_until_topics_has_been_on_for_a_day() {
    let (b, now) = (Bench::new(), now_ms());
    b.plain("old", now, 8 * DAY);
    for half_hour in 0..48 {
        assert_eq!(b.expire(now + half_hour * 30 * MINUTE, Some(1.0)), 0, "round {half_hour}, disk full");
    }
    assert_eq!(b.expire(now + DAY, Some(100.0)), 1);
}

/// @covers WORKTREE-09
#[test]
fn a_note_of_the_last_round_nobody_can_understand_opens_a_hold() {
    let (mut b, now) = (Bench::new(), now_ms());
    b.plain("old", now, 8 * DAY);
    b.on_for_almost_a_day(now - 30 * MINUTE);
    write(b.trash.join("last-round.json"), "{\"version\":1,\"at\":");
    b.restart();
    assert_eq!(b.expire(now, Some(1.0)), 0);
    assert_eq!(b.left(), ["old"]);
}

/// @covers WORKTREE-09
#[test]
fn a_computer_off_for_ten_days_holds_before_it_deletes() {
    let (mut b, now) = (Bench::new(), now_ms());
    b.plain("two-days", now, 2 * DAY);
    b.on_for_almost_a_day(now);
    assert_eq!(b.expire(now, Some(100.0)), 0);
    b.restart();
    let back = now + 10 * DAY;
    for half_hour in 0..48 {
        assert_eq!(b.expire(back + half_hour * 30 * MINUTE, Some(1.0)), 0, "round {half_hour}");
    }
    assert_eq!(b.expire(back + DAY, Some(100.0)), 1);
}

/// Each start comes after a jump of almost two days: if that started the hold over,
/// the Trash of this computer would never be emptied.
///
/// @covers WORKTREE-09
#[test]
fn eight_starts_of_three_hours_are_enough_for_the_hold_to_end() {
    let (mut b, now) = (Bench::new(), now_ms());
    b.plain("old", now, 10 * DAY);
    for start in 0..8 {
        b.restart();
        for half_hour in 0..=6 {
            let gone = b.expire(now + start * 2 * DAY + half_hour * 30 * MINUTE, Some(100.0));
            assert_eq!(gone, usize::from((start, half_hour) == (7, 6)), "start {start}, round {half_hour}");
        }
    }
}

/// A folder where the note goes: it can be neither read nor written, as on a full disk.
///
/// @covers WORKTREE-09
#[test]
fn the_hold_ends_while_the_server_is_on_even_if_nothing_can_be_written_down() {
    let (b, now) = (Bench::new(), now_ms());
    b.plain("old", now, 8 * DAY);
    fs::create_dir(b.trash.join("last-round.json")).expect("mkdir");
    for half_hour in 0..48 {
        assert_eq!(b.expire(now + half_hour * 30 * MINUTE, Some(100.0)), 0, "round {half_hour}");
    }
    assert_eq!(b.expire(now + DAY, Some(100.0)), 1);
}

fn id_of(b: &Bench, name: &str) -> String {
    own_trash_entries(&b.trash).into_iter().find(|(_, entry)| entry.name == name).expect("an entry").1.id
}

fn forget(b: &Bench) {
    sh(&b.repo, &["worktree", "remove", &b.wt.to_string_lossy()]);
}

/// Git forgot the folder when it left, as the callers ask it to, or still names it.
///
/// @covers WORKTREE-09
#[test]
fn a_folder_taken_out_is_where_it_was_registered_in_git_and_on_its_branch() {
    for forgotten in [true, false] {
        let b = Bench::new();
        b.put(&b.wt, now_ms()).expect("in the Trash");
        if forgotten {
            forget(&b);
        }
        assert_eq!(restore_own_trash(&b.trash, &id_of(&b, "work"), now_ms()), Ok(Some(b.wt.clone())), "forgotten: {forgotten}");
        assert_eq!(fs::read_to_string(b.wt.join("build/notes.docx")).expect("whole"), "only here");
        assert_eq!(sh(&b.wt, &["rev-parse", "--abbrev-ref", "HEAD"]), "topics/own");
        assert_eq!(sh(&b.wt, &["rev-parse", "HEAD"]), b.head);
        assert_eq!(sh(&b.wt, &["status", "--porcelain"]), "");
        assert_eq!(b.refs(), "");
        assert!(b.left().is_empty() && b.trash.read_dir().expect("dir").count() == 1, "only the note of what was given back");
    }
}

/// @covers WORKTREE-09
#[test]
fn a_branch_that_moved_or_is_gone_leaves_the_folder_detached_on_its_commit() {
    for gone in [false, true] {
        let b = Bench::new();
        b.put(&b.wt, now_ms()).expect("in the Trash");
        forget(&b);
        if gone {
            sh(&b.repo, &["branch", "-q", "-D", "topics/own"]);
        } else {
            sh(&b.repo, &["branch", "-q", "-f", "topics/own", "main"]);
        }
        restore_own_trash(&b.trash, &id_of(&b, "work"), now_ms()).expect("back");
        assert_eq!(sh(&b.wt, &["rev-parse", "--abbrev-ref", "HEAD"]), "HEAD", "gone: {gone}");
        assert_eq!(sh(&b.wt, &["rev-parse", "HEAD"]), b.head);
        if !gone {
            assert_eq!(sh(&b.repo, &["rev-parse", "topics/own"]), sh(&b.repo, &["rev-parse", "main"]), "the branch is not moved");
        }
    }
}

/// @covers WORKTREE-09
#[test]
fn a_restore_leaves_alone_what_is_already_there() {
    let (b, now) = (Bench::new(), now_ms());
    b.put(&b.wt, now).expect("in the Trash");
    write(b.wt.join("new.txt"), "somebody's");
    let id = id_of(&b, "work");
    let why = restore_own_trash(&b.trash, &id, now_ms()).expect_err("taken");
    assert!(why.contains("esiste già"), "{why}");
    assert_eq!(fs::read_to_string(b.wt.join("new.txt")).expect("theirs"), "somebody's");
    assert!(b.trash.join(&id).join("folder/build/notes.docx").exists());

    // No checkout: an empty folder there would be replaced without a word.
    b.plain("plain", now, 0);
    let there = b.base.join("worktrees/app/plain");
    fs::create_dir(&there).expect("mkdir");
    let why = restore_own_trash(&b.trash, &id_of(&b, "plain"), now_ms()).expect_err("taken");
    assert!(why.contains("esiste già"), "{why}");
    assert!(there.read_dir().expect("dir").next().is_none());
    fs::remove_dir(&there).expect("rmdir");
    assert_eq!(restore_own_trash(&b.trash, &id_of(&b, "plain"), now_ms()), Ok(Some(there.clone())));
    assert_eq!(fs::read_to_string(there.join("f.txt")).expect("back"), "plain");

    assert_eq!(restore_own_trash(&b.trash, "1700000000000-aaaaaa", now_ms()), Ok(None));
    assert_eq!(restore_own_trash(&b.trash, "../worktrees", now_ms()), Ok(None));
}

/// Git registers the folder and then cannot read the tree of its commit: the last step fails.
///
/// @covers WORKTREE-09
#[test]
fn a_restore_that_fails_half_way_leaves_the_entry_whole() {
    let b = Bench::new();
    b.put(&b.wt, now_ms()).expect("in the Trash");
    forget(&b);
    let id = id_of(&b, "work");
    let folder = b.trash.join(&id).join("folder");
    let pointer = fs::read(folder.join(".git")).expect("pointer");
    let tree = sh(&b.repo, &["rev-parse", &format!("{}^{{tree}}", b.head)]);
    let (object, away) = (b.repo.join(".git/objects").join(&tree[..2]).join(&tree[2..]), b.base.join("tree.away"));
    fs::rename(&object, &away).expect("away");

    let why = restore_own_trash(&b.trash, &id, now_ms()).expect_err("git cannot read the commit");
    assert!(why.contains("intera nel cestino"), "{why}");
    assert!(!b.wt.exists());
    assert_eq!(fs::read_to_string(folder.join("build/notes.docx")).expect("whole"), "only here");
    assert_eq!(fs::read(folder.join(".git")).expect("pointer"), pointer);
    let registered = sh(&b.repo, &["worktree", "list", "--porcelain"]);
    assert_eq!(registered.lines().filter(|line| line.starts_with("worktree ")).count(), 1, "{registered}");
    assert_eq!(b.left(), ["work"]);

    fs::rename(&away, &object).expect("back");
    assert_eq!(restore_own_trash(&b.trash, &id, now_ms()), Ok(Some(b.wt.clone())));
}

/// @covers WORKTREE-09
#[test]
fn what_is_shown_says_when_a_folder_goes_or_why_it_stays() {
    let (b, now) = (Bench::new(), now_ms());
    b.plain("kept", now, 2 * DAY);
    b.plain("going", now, DAY);
    let shown = |off: Option<&str>| {
        list_own_trash(&b.trash, &b.clock, now, off.map(str::to_owned), &|entry| {
            (entry.name == "kept").then(|| OwnTrashHold { by: OwnTrashKeptBy::Card, why: "its card".to_owned() })
        })
    };
    // No round has passed yet: the first one will hold. An entry with time left has its date.
    let held = shown(None);
    assert_eq!((held[0].name.as_str(), held[0].kept_because.as_deref()), ("kept", Some("its card")));
    assert_eq!((held[0].kept_by, held[0].hold_hours), (Some(OwnTrashKeptBy::Card), None));
    assert_eq!((held[1].deleted_at.clone(), held[1].kept_by, held[1].hold_hours), (Some(iso_time(now - DAY + 7 * DAY)), None, None));
    // Its time over, the hold is what keeps it.
    b.plain("over", now, 8 * DAY);
    let over = shown(None).remove(0);
    assert_eq!((over.name.as_str(), over.deleted_at, over.kept_by, over.hold_hours), ("over", None, Some(OwnTrashKeptBy::Clock), Some(24)));
    assert!(over.kept_because.as_deref().is_some_and(|why| why.contains("altre 24 ore")), "{:?}", over.kept_because);
    // Gone again, so that the rounds below have the two to tell about.
    let id = own_trash_entries(&b.trash)[0].1.id.clone();
    fs::remove_dir_all(b.trash.join(id)).expect("removed");

    b.on_for_almost_a_day(now);
    assert_eq!(b.expire(now, Some(100.0)), 0);
    let free = shown(None);
    assert_eq!((free[0].deleted_at.as_deref(), free[1].kept_because.as_deref()), (None, None));
    assert_eq!(free[1].deleted_at, Some(iso_time(now - DAY + 7 * DAY)));
    assert_eq!((free[1].kept_by, free[1].hold_hours), (None, None));
    let off = shown(Some("switched off"));
    assert_eq!((off[1].kept_because.as_deref(), off[1].kept_by, off[1].hold_hours), (Some("switched off"), Some(OwnTrashKeptBy::Off), None));
}

/// A deletion the computer was switched off in the middle of: nobody may take it for a folder.
///
/// @covers WORKTREE-09
#[test]
fn what_a_deletion_left_behind_is_no_entry_and_the_next_round_finishes_it() {
    let (b, now) = (Bench::new(), now_ms());
    b.plain("cut", now, 8 * DAY);
    let id = id_of(&b, "cut");
    let left = b.trash.join(format!("{id}.deleting"));
    fs::rename(b.trash.join(&id), &left).expect("rename");
    write(b.trash.join("mine.deleting/f.txt"), "mine");
    assert!(b.left().is_empty());
    assert_eq!(restore_own_trash(&b.trash, &id, now_ms()), Ok(None));
    assert_eq!(restore_own_trash(&b.trash, &format!("{id}.deleting"), now_ms()), Ok(None));
    assert_eq!(b.expire(now, Some(100.0)), 0, "the first round holds");
    assert!(!left.exists(), "it was on its way out already");
    assert_eq!(fs::read_to_string(b.trash.join("mine.deleting/f.txt")).expect("somebody's"), "mine");
}

/// A file where the entry would be renamed to. Unix: on Windows what refuses the rename
/// is an open file, the case below.
///
/// @covers WORKTREE-09
#[cfg(unix)]
#[test]
fn an_entry_that_cannot_be_taken_out_stays_whole() {
    let (b, now) = (Bench::new(), now_ms());
    b.plain("old", now, 8 * DAY);
    let id = id_of(&b, "old");
    let in_the_way = b.trash.join(format!("{id}.deleting"));
    write(in_the_way.clone(), "in the way");
    b.on_for_almost_a_day(now);
    assert_eq!(b.expire(now, Some(100.0)), 0);
    assert_eq!(b.left(), ["old"]);
    assert_eq!(fs::read_to_string(b.trash.join(&id).join("folder/f.txt")).expect("whole"), "old");
    fs::remove_file(&in_the_way).expect("rm");
    assert_eq!(b.expire(now, Some(100.0)), 1);
}

/// An antivirus or a program holding one file: nothing of the folder goes.
///
/// @covers WORKTREE-09
#[cfg(windows)]
#[test]
fn a_file_held_open_keeps_the_whole_folder_until_it_is_closed() {
    use std::os::windows::fs::OpenOptionsExt;
    let (b, now) = (Bench::new(), now_ms());
    let from = b.base.join("worktrees/app/held");
    write(from.join("a.txt"), "a");
    write(from.join("b.txt"), "b");
    b.put(&from, now - 8 * DAY).expect("in the Trash");
    b.on_for_almost_a_day(now);
    let folder = b.trash.join(id_of(&b, "held")).join("folder");
    // Nobody else may delete or move it while this handle lives.
    let open = fs::OpenOptions::new().read(true).share_mode(0).open(folder.join("b.txt")).expect("open");
    assert_eq!(b.expire(now, Some(100.0)), 0);
    assert!(folder.join("a.txt").exists() && folder.join("b.txt").exists());
    assert_eq!(b.left(), ["held"]);
    drop(open);
    assert_eq!(b.expire(now, Some(100.0)), 1);
    assert!(b.left().is_empty() && !folder.exists());
}

/// @covers WORKTREE-09
#[test]
fn a_night_with_the_computer_off_does_not_count_towards_the_hold() {
    let (mut b, now) = (Bench::new(), now_ms());
    b.plain("old", now, 8 * DAY);
    assert_eq!(b.expire(now, Some(1.0)), 0);
    assert_eq!(b.expire(now + 30 * MINUTE, Some(1.0)), 0);
    b.restart();
    let morning = now + 30 * MINUTE + 14 * 60 * MINUTE;
    // Half an hour was on before the night: twenty three and a half are still due.
    for half_hour in 0..47 {
        assert_eq!(b.expire(morning + half_hour * 30 * MINUTE, Some(1.0)), 0, "round {half_hour}");
    }
    assert_eq!(b.expire(morning + 47 * 30 * MINUTE, Some(100.0)), 1);
}

/// The rounds take up every folder of finished work again: not one a person has just taken out.
///
/// @covers WORKTREE-09
#[test]
fn a_folder_given_back_to_a_person_is_left_alone_for_seven_days() {
    let (b, now) = (Bench::new(), now_ms());
    b.put(&b.wt, now - 8 * DAY).expect("in the Trash");
    forget(&b);
    restore_own_trash(&b.trash, &id_of(&b, "work"), now).expect("back");
    write(b.wt.join("node_modules/x.js"), "x");
    let why = b.put(&b.wt, now + 7 * DAY - MINUTE).expect_err("left alone");
    assert!(why.contains("l'ha ripresa una persona"), "{why}");
    assert!(b.wt.join("node_modules/x.js").exists() && b.wt.join("build/notes.docx").exists(), "not even slimmed");
    assert_eq!((b.left().len(), b.refs().as_str()), (0, ""));
    b.put(&b.wt, now + 7 * DAY).expect("in the Trash again");
}

/// A folder where the note goes: it can be neither written nor read.
///
/// @covers WORKTREE-09
#[test]
fn a_note_of_what_was_given_back_that_cannot_be_kept_stops_neither_way() {
    let (b, now) = (Bench::new(), now_ms());
    b.plain("plain", now, 0);
    fs::create_dir(b.trash.join("given-back.json")).expect("mkdir");
    let from = b.base.join("worktrees/app/plain");
    assert_eq!(restore_own_trash(&b.trash, &id_of(&b, "plain"), now), Ok(Some(from.clone())));
    b.put(&from, now).expect("in the Trash again, where nothing is lost");
}

/// A card opened again works on the same branch in a new checkout, and git gives a branch to one.
///
/// @covers WORKTREE-09
#[test]
fn a_branch_another_checkout_holds_leaves_the_folder_detached() {
    let b = Bench::new();
    b.put(&b.wt, now_ms()).expect("in the Trash");
    forget(&b);
    let other = b.base.join("worktrees/app/other");
    sh(&b.repo, &["worktree", "add", "-q", &other.to_string_lossy(), "topics/own"]);
    assert_eq!(restore_own_trash(&b.trash, &id_of(&b, "work"), now_ms()), Ok(Some(b.wt.clone())));
    assert_eq!(sh(&b.wt, &["rev-parse", "--abbrev-ref", "HEAD"]), "HEAD");
    assert_eq!(sh(&b.wt, &["rev-parse", "HEAD"]), b.head);
    assert_eq!(fs::read_to_string(b.wt.join("build/notes.docx")).expect("whole"), "only here");
    assert_eq!(sh(&other, &["symbolic-ref", "--short", "HEAD"]), "topics/own");
    assert_eq!(sh(&b.repo, &["rev-parse", "topics/own"]), b.head);
}

/// @covers WORKTREE-09
#[test]
fn a_project_that_moved_still_gives_the_folder_back() {
    let b = Bench::new();
    b.put(&b.wt, now_ms()).expect("in the Trash");
    fs::rename(&b.repo, b.base.join("moved")).expect("rename");
    assert_eq!(restore_own_trash(&b.trash, &id_of(&b, "work"), now_ms()), Ok(Some(b.wt.clone())));
    assert_eq!(fs::read_to_string(b.wt.join("build/notes.docx")).expect("whole"), "only here");
    assert!(b.wt.join(".gitignore").exists(), "what git tracks too");
    assert!(b.wt.join(".git").is_file(), "the folder as it was");
    assert!(b.left().is_empty());
}
