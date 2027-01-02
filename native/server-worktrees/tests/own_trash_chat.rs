//! The files of a deleted chat in Topics' own Trash: one entry for each chat, which no round
//! empties, and from which every file goes back where it was.
//!
//! @covers CHAT-DELETE-01, WORKTREE-09

use std::fs;
use std::path::{Path, PathBuf};

use tempfile::TempDir;
use topics_server_core::js::now_ms;
use topics_server_core::Db;
use topics_server_worktrees::api::*;

const HALF_HOUR: i64 = 30 * 60_000;

struct Bench {
    _dir: TempDir,
    base: PathBuf,
    trash: PathBuf,
}

impl Bench {
    fn new() -> Bench {
        let dir = TempDir::new().expect("temp dir");
        let base = canonical_path(dir.path());
        Bench { _dir: dir, trash: base.join("home/removed-folders"), base }
    }

    fn file(&self, rel: &str, text: &str) -> PathBuf {
        let path = self.base.join(rel);
        fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
        fs::write(&path, text).expect("write");
        path
    }

    fn put(&self, path: &Path) -> Result<(), String> {
        move_to_chat_entry(path, &self.trash, "c1", "Summer menu", now_ms())
    }

    /// The one entry there is.
    fn entry(&self) -> OwnTrashEntry {
        let mut entries = own_trash_entries(&self.trash);
        assert_eq!(entries.len(), 1, "{entries:?}");
        entries.remove(0).1
    }

    fn back(&self, id: &str) -> Result<Option<PathBuf>, String> {
        restore_own_trash(&self.trash, id, now_ms())
    }

    /// The rounds of eight days, asked as the server asks; how many entries went.
    fn eight_days(&self, free_gb: f64) -> usize {
        let (db, clock, now) = (Db::new(Some(self.base.join("topics.db")), []), OwnTrashClock::default(), now_ms());
        let round = |at: i64| {
            expire_own_trash(&self.trash, &clock, at, 12.0, &|| Some(free_gb), &|entry| why_entry_stays(&db, &self.trash, entry, at, &SavedMemo::default()))
        };
        (0..=(8 * 48)).map(|n| round(now + n * HALF_HOUR)).sum()
    }
}

fn read(path: &Path) -> String {
    fs::read_to_string(path).unwrap_or_else(|error| panic!("{}: {error}", path.display()))
}

#[test]
fn two_files_with_one_name_share_the_entry_and_both_go_back() {
    let b = Bench::new();
    let (one, two, folder) = (b.file("uploads/a/quote.pdf", "one"), b.file("uploads/b/quote.pdf", "two"), b.base.join("projects/results"));
    b.file("projects/results/a.txt", "result");
    for path in [&one, &two, &folder] {
        b.put(path).expect("in the Trash");
        assert!(!path.exists());
    }
    let entry = b.entry();
    let names: Vec<&str> = entry.contents.iter().map(|held| held.name.as_str()).collect();
    assert_eq!(names, ["quote.pdf", "quote 2.pdf", "results"]);
    assert_eq!((entry.chat.as_deref(), entry.title.as_deref(), entry.files), (Some("c1"), Some("Summer menu"), false));
    let inside = b.trash.join(&entry.id).join("folder");
    assert_eq!((read(&inside.join("quote.pdf")), read(&inside.join("quote 2.pdf"))), ("one".into(), "two".into()));

    // Another chat has an entry of its own.
    let other = b.file("uploads/c/quote.pdf", "three");
    move_to_chat_entry(&other, &b.trash, "c2", "Other", now_ms()).expect("in the Trash");
    assert_eq!(own_trash_entries(&b.trash).len(), 2);

    assert_eq!(b.back(&entry.id), Ok(Some(PathBuf::new())));
    assert_eq!((read(&one), read(&two), read(&folder.join("a.txt"))), ("one".into(), "two".into(), "result".into()));
    assert!(!b.trash.join(&entry.id).exists());
    assert_eq!(b.entry().chat.as_deref(), Some("c2"));
    assert!(!b.trash.join("given-back.json").exists(), "no note of what was taken back");
}

#[test]
fn no_round_deletes_the_files_of_a_chat() {
    let b = Bench::new();
    b.put(&b.file("uploads/quote.pdf", "one")).expect("in the Trash");
    assert_eq!((b.eight_days(100.0), b.eight_days(1.0)), (0, 0));
    let entry = b.entry();
    assert_eq!(read(&b.trash.join(&entry.id).join("folder/quote.pdf")), "one");
    let listed = list_own_trash(&b.trash, &OwnTrashClock::default(), now_ms(), None, &|entry| {
        entry.only_here.clone().map(|why| OwnTrashHold { by: OwnTrashKeptBy::Files, why })
    });
    assert_eq!((listed[0].chat, listed[0].kept_by, listed[0].deleted_at.as_deref()), (true, Some(OwnTrashKeptBy::Files), None));
}

#[test]
fn a_file_whose_place_is_taken_stays_and_is_named() {
    let b = Bench::new();
    let (one, two) = (b.file("uploads/one.txt", "one"), b.file("uploads/two.txt", "two"));
    b.put(&one).expect("in the Trash");
    b.put(&two).expect("in the Trash");
    b.file("uploads/two.txt", "somebody else's");
    let id = b.entry().id;

    let why = b.back(&id).expect_err("one place is taken");
    assert!(why.contains(&*two.to_string_lossy()) && !why.contains(&*one.to_string_lossy()), "{why}");
    assert_eq!((read(&one), read(&two)), ("one".into(), "somebody else's".into()));
    let left = b.entry();
    assert_eq!(left.contents.iter().map(|held| held.name.as_str()).collect::<Vec<_>>(), ["two.txt"]);
    assert_eq!(read(&b.trash.join(&id).join("folder/two.txt")), "two");

    fs::remove_file(&two).expect("rm");
    assert_eq!(b.back(&id), Ok(Some(PathBuf::new())));
    assert_eq!(read(&two), "two");
    assert!(own_trash_entries(&b.trash).is_empty());
}

/// The server died after the card was written and before the file moved.
#[test]
fn a_move_that_never_was_is_passed_over() {
    let b = Bench::new();
    let (gone, stayed) = (b.file("uploads/gone.txt", "gone"), b.file("uploads/stayed.txt", "stayed"));
    b.put(&gone).expect("in the Trash");
    let id = b.entry().id;
    let card = b.trash.join(&id).join("entry.json");
    let mut said: serde_json::Value = serde_json::from_str(&read(&card)).expect("card");
    said["contents"].as_array_mut().expect("contents").push(serde_json::json!({ "name": "stayed.txt", "from": stayed }));
    fs::write(&card, said.to_string()).expect("write");

    // Tried again, it goes in the same entry under its own name, once.
    b.put(&stayed).expect("in the Trash");
    let names: Vec<String> = b.entry().contents.into_iter().map(|held| held.name).collect();
    assert_eq!(names, ["gone.txt", "stayed.txt"]);

    // And with the file still in its place, a restore neither touches it nor stops for it.
    fs::rename(b.trash.join(&id).join("folder/stayed.txt"), &stayed).expect("rename");
    assert_eq!(b.back(&id), Ok(Some(PathBuf::new())));
    assert_eq!((read(&gone), read(&stayed)), ("gone".into(), "stayed".into()));
}

#[test]
fn a_card_cut_short_loses_no_file() {
    let b = Bench::new();
    b.put(&b.file("uploads/one.txt", "one")).expect("in the Trash");
    let id = b.entry().id;
    let at = b.trash.join(&id);
    // The next card, half written beside the one in force.
    fs::write(at.join("entry.json.tmp"), "{\"version\": 1, \"id\"").expect("write");
    assert_eq!(b.entry().contents.len(), 1);

    // A card somebody, or a bad disk, cut short: out of the list, never deleted nor taken over.
    fs::write(at.join("entry.json"), "{\"version\": 1, \"id\"").expect("write");
    b.put(&b.file("uploads/two.txt", "two")).expect("in the Trash");
    assert_ne!(b.entry().id, id);
    assert_eq!((b.eight_days(100.0), b.eight_days(1.0)), (0, 0));
    assert_eq!(read(&at.join("folder/one.txt")), "one");
}

#[cfg(unix)]
#[test]
fn a_link_goes_in_and_back_as_a_link() {
    let b = Bench::new();
    let (target, link) = (b.file("elsewhere/precious.txt", "precious"), b.base.join("uploads/link.txt"));
    fs::create_dir_all(b.base.join("uploads")).expect("mkdir");
    std::os::unix::fs::symlink(&target, &link).expect("link");
    b.put(&link).expect("in the Trash");
    let id = b.entry().id;
    assert!(fs::symlink_metadata(b.trash.join(&id).join("folder/link.txt")).expect("there").is_symlink());
    assert_eq!(read(&target), "precious");
    assert_eq!(b.back(&id), Ok(Some(PathBuf::new())));
    assert_eq!(fs::read_link(&link).expect("a link"), target);
}

#[cfg(target_os = "linux")]
#[test]
fn from_another_disk_a_file_is_copied_and_a_folder_refused() {
    let b = Bench::new();
    let elsewhere = TempDir::new_in("/dev/shm").expect("a memory disk");
    let (file, folder) = (elsewhere.path().join("long.bin"), elsewhere.path().join("results"));
    // More than one read of the comparison.
    let content = "0123456789".repeat(5_000);
    fs::write(&file, &content).expect("write");
    fs::create_dir(&folder).expect("mkdir");
    fs::write(folder.join("a.txt"), "a").expect("write");

    let why = b.put(&folder).expect_err("refused");
    assert!(why.contains("altro disco"), "{why}");
    assert_eq!(read(&folder.join("a.txt")), "a");
    assert!(b.trash.read_dir().expect("dir").next().is_none(), "no entry for what did not go");

    b.put(&file).expect("in the Trash");
    assert!(!file.exists());
    let id = b.entry().id;
    assert_eq!(read(&b.trash.join(&id).join("folder/long.bin")), content);
    assert!(!b.trash.join(&id).join("incoming").exists());
    assert_eq!(b.back(&id), Ok(Some(PathBuf::new())));
    assert_eq!(read(&file), content);
}
