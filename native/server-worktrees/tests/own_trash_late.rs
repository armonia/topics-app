//! Who goes on working in a folder after it went in Topics' own Trash (WORKTREE-09). Not
//! on Windows: it refuses to move a folder somebody works in.
#![cfg(unix)]

use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, Command, Stdio};

use topics_server_core::{js, Db};
use topics_server_worktrees::api::*;

const HALF_HOUR: i64 = 30 * 60_000;

/// A process at work in a folder, wherever the folder is by then: it runs there what it is told.
struct Worker(Child);

impl Worker {
    fn in_folder(at: &Path) -> Worker {
        let mut shell = Command::new("sh");
        Worker(shell.current_dir(at).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().expect("sh"))
    }

    fn runs(&mut self, command: &str) {
        writeln!(self.0.stdin.as_mut().expect("stdin"), "{command} && echo done").expect("told");
        let mut said = String::new();
        BufReader::new(self.0.stdout.as_mut().expect("stdout")).read_line(&mut said).expect("heard");
        assert_eq!(said, "done\n", "{command}");
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// On Linux a folder goes in with whoever works in it. What they write there afterwards is
/// nowhere else: neither seven days nor a full disk delete it. An old date does not hide a
/// file that has just come. What can be rebuilt holds nothing, nor does a link made or removed
/// elsewhere to a file that was there, which is how a guard of the disk joins equal files.
///
/// @covers WORKTREE-09
#[test]
fn work_that_arrives_after_the_folder_went_in_keeps_it() {
    let base = tempfile::TempDir::new().expect("temp dir");
    let (from, trash) = (base.path().join("work"), base.path().join("home/removed-folders"));
    fs::create_dir(&from).expect("mkdir");
    fs::write(from.join("before.txt"), "x").expect("write");
    let mut worker = Worker::in_folder(&from);
    let now = js::now_ms();
    move_to_own_trash(&from, &trash, OwnTrashLabel::default(), now).expect("it goes in with the process");
    let (db, entry) = (Db::new(Some(base.path().join("topics.db")), []), own_trash_entries(&trash).remove(0).1);
    let held = |entry: &OwnTrashEntry, at: i64| why_entry_stays(&db, &trash, entry, at, &SavedMemo::default());
    let said = || held(&entry, now).map(|held| (held.by, held.why));
    // A round every half hour for eight days; how many entries went.
    let eight_days = |free_gb: f64| {
        let clock = OwnTrashClock::default();
        let round = |at: i64| expire_own_trash(&trash, &clock, at, 12.0, &|| Some(free_gb), &|entry| held(entry, at));
        (0..=(8 * 48)).map(|n| round(now + n * HALF_HOUR)).sum::<usize>()
    };
    assert_eq!(said(), None);

    worker.runs("mkdir node_modules .next && echo 1 > node_modules/i.js && echo 1 > .next/cache");
    assert_eq!(said(), None, "it can be rebuilt");
    let link = base.path().join("elsewhere.txt");
    fs::hard_link(trash.join(&entry.id).join("folder/before.txt"), &link).expect("linked");
    assert_eq!(said(), None, "a link made elsewhere");
    fs::remove_file(link).expect("rm");
    assert_eq!(said(), None, "and removed");

    // The system dates a file by its last tick, a few milliseconds back.
    std::thread::sleep(std::time::Duration::from_millis(30));
    for (command, reason) in [
        ("echo late > notes.md", "un file arrivato dopo la cartella: notes.md"),
        ("touch -t 202001010000 notes.md", "1 file in più di quando è entrata"),
        ("cp -p notes.md copy.md", "2 file in più di quando è entrata"),
        ("rm notes.md", "1 file in più di quando è entrata"),
    ] {
        worker.runs(command);
        assert_eq!(said(), Some((OwnTrashKeptBy::Files, reason.to_owned())), "{command}");
    }
    assert_eq!((eight_days(100.0), eight_days(1.0)), (0, 0));
    assert_eq!(fs::read_to_string(trash.join(&entry.id).join("folder/copy.md")).expect("whole"), "late\n");

    worker.runs("rm copy.md");
    assert_eq!((said(), eight_days(100.0)), (None, 1), "nothing of theirs is left");
}
