//! The boundary and the writes, on a home made here (`server/routes/home-files*.test.ts`).

use std::fs;
use std::path::PathBuf;

use super::*;

struct Fixture {
    base: PathBuf,
    home: Home,
}

impl Fixture {
    fn new(name: &str) -> Self {
        let base = std::env::temp_dir().join(format!("home-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(base.join("home")).unwrap();
        fs::create_dir_all(base.join("outside")).unwrap();
        let base = crate::paths::real(&base).unwrap();
        let home = Home { root: base.join("home"), secrets_dir: base.join("home/app/.topics-secrets") };
        Self { base, home }
    }

    fn at(&self, path: &str) -> String {
        self.home.root.join(path).to_string_lossy().into_owned()
    }

    fn put(&self, path: &str, text: &str) -> String {
        let full = self.home.root.join(path);
        fs::create_dir_all(full.parent().unwrap()).unwrap();
        fs::write(full, text).unwrap();
        self.at(path)
    }

    fn read(&self, path: &str) -> String {
        fs::read_to_string(self.home.root.join(path)).unwrap()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.base);
    }
}

fn code<T: std::fmt::Debug>(result: Result<T>) -> &'static str {
    result.expect_err("refused").code
}

/// @covers HOME-FILE-01
#[test]
fn outside_the_home_nothing_is_listed_read_written_or_moved() {
    let f = Fixture::new("outside");
    let outside = f.base.join("outside").to_string_lossy().into_owned();
    let file = format!("{outside}/a.txt");
    fs::write(&file, "theirs").unwrap();
    f.put("mine.txt", "mine");
    for path in [outside.as_str(), "relative", &f.at("../outside")] {
        assert_eq!(code(f.home.list(path, false)), "outside_home", "{path}");
    }
    assert_eq!(code(f.home.text(&file, false)), "outside_home");
    assert_eq!(code(f.home.write(&file, "x", "0-0-0")), "outside_home");
    assert_eq!(code(f.home.move_entry(&f.at("mine.txt"), &format!("{outside}/b.txt"))), "outside_home");
    assert_eq!(code(f.home.copy(&file, &f.at("in.txt"))), "outside_home");
    // The home itself is not an entry of itself.
    assert_eq!(code(f.home.trashable(&f.at(""))), "outside_home");
    assert_eq!(fs::read_to_string(&file).unwrap(), "theirs");
}

/// @covers HOME-FILE-03
#[cfg(unix)]
#[test]
fn a_link_that_leads_out_is_listed_and_nothing_behind_it_is_reachable() {
    let f = Fixture::new("links");
    fs::write(f.base.join("outside/key.txt"), "theirs").unwrap();
    std::os::unix::fs::symlink(f.base.join("outside"), f.home.root.join("out")).unwrap();
    std::os::unix::fs::symlink(f.base.join("nowhere"), f.home.root.join("broken")).unwrap();
    let listed = f.home.list(&f.at(""), false).unwrap();
    let entry = |name: &str| listed["entries"].as_array().unwrap().iter().find(|e| e["name"] == name).unwrap().clone();
    assert_eq!((entry("out")["kind"].as_str(), entry("out")["outside"].as_bool()), (Some("link"), Some(true)));
    assert_eq!(entry("broken")["kind"], "link");
    assert_eq!(code(f.home.list(&f.at("out"), false)), "outside_home");
    assert_eq!(code(f.home.text(&f.at("out/key.txt"), true)), "outside_home");
    // Moved as a link: what it leads to is never touched.
    f.home.move_entry(&f.at("out"), &f.at("renamed")).unwrap();
    assert_eq!(fs::read_to_string(f.base.join("outside/key.txt")).unwrap(), "theirs");
}

#[test]
fn files_with_keys_are_listed_and_their_content_waits_for_a_gesture() {
    let f = Fixture::new("secrets");
    let env = f.put(".env", "A=1");
    // An innocent name: what it says tells.
    let note = f.put("note.txt", "Wi-Fi password: Tr0ub4dor99");
    let plain = f.put("plain.txt", "the twelve bowls");
    let listed = f.home.list(&f.at(""), false).unwrap();
    let secret = |name: &str| listed["entries"].as_array().unwrap().iter().find(|e| e["name"] == name).unwrap()["secret"].as_bool();
    assert_eq!((secret(".env"), secret("plain.txt")), (Some(true), None));
    for path in [&env, &note] {
        assert_eq!(code(f.home.text(path, false)), "secret_file");
        assert_eq!(code(f.home.bytes(path)), "secret_file");
        assert_eq!(code(f.home.drawable(path)), "secret_file");
        assert!(f.home.text(path, true).is_ok(), "opens on an explicit request");
    }
    assert_eq!(f.home.text(&plain, false).unwrap()["content"], "the twelve bowls");
}

#[test]
fn what_topics_keeps_for_itself_does_not_open_and_does_not_move() {
    let f = Fixture::new("own");
    let token = f.put(".topics/daemon-state.json", "{}");
    let kept = f.put("app/.topics-secrets/key", "k");
    assert_eq!(code(f.home.text(&token, true)), "secret_file");
    assert_eq!(code(f.home.list(&f.at("app/.topics-secrets"), false)), "topics_secret");
    assert_eq!(code(f.home.write(&kept, "x", "0-0-0")), "topics_secret");
    // Alone or inside their folder.
    for path in [&token, &f.at(".topics"), &f.at("app")] {
        assert_eq!(code(f.home.move_entry(path, &f.at("elsewhere"))), "topics_secret", "{path}");
        assert_eq!(code(f.home.trashable(path)), "topics_secret", "{path}");
    }
    let found = f.home.walk(&f.at(""), "key", &[]).unwrap();
    assert!(found.is_empty(), "{found:?}");
}

#[test]
fn a_taken_name_is_refused_and_neither_side_changes() {
    let f = Fixture::new("taken");
    let (a, b) = (f.put("a.txt", "mine"), f.put("b.txt", "theirs"));
    assert_eq!(code(f.home.move_entry(&a, &b)), "exists");
    assert_eq!(code(f.home.copy(&a, &b)), "exists");
    assert_eq!(code(f.home.create(&b, false)), "exists");
    assert_eq!((f.read("a.txt"), f.read("b.txt")), ("mine".into(), "theirs".into()));
    fs::create_dir_all(f.home.root.join("folder/inner")).unwrap();
    assert_eq!(code(f.home.move_entry(&f.at("folder"), &f.at("folder/inner/x"))), "into_itself");
    f.put("folder/inner/c.txt", "c");
    f.home.copy(&f.at("folder"), &f.at("copy")).unwrap();
    assert_eq!(f.read("copy/inner/c.txt"), "c");
    // Nothing of the copy's own folder stays behind.
    assert!(!fs::read_dir(&f.home.root).unwrap().flatten().any(|e| e.file_name().to_string_lossy().starts_with(".topics-copy-")));
}

#[test]
fn a_save_covers_only_the_version_that_was_read() {
    let f = Fixture::new("save");
    let path = f.put("doc.txt", "one");
    let version = f.home.text(&path, false).unwrap()["version"].as_str().unwrap().to_owned();
    let saved = f.home.write(&path, "two", &version).unwrap();
    assert_eq!(f.read("doc.txt"), "two");
    assert_eq!(code(f.home.write(&path, "three", &version)), "changed_on_disk");
    f.home.write(&path, "four", saved["version"].as_str().unwrap()).unwrap();
    assert_eq!(f.read("doc.txt"), "four");
    // Nothing of a save is left behind.
    assert_eq!(fs::read_dir(f.home.root.join(".topics/unfinished-saves/.topics-secrets")).unwrap().count(), 0);
}

/// What a process that died in the middle of a write leaves.
#[cfg(unix)]
fn cut_save(f: &Fixture, before: &str, after: &str, on_disk: &str) -> String {
    use std::os::unix::fs::MetadataExt;
    let path = f.put("cut.txt", before);
    let meta = fs::metadata(&path).unwrap();
    let kept = f.home.root.join(".topics/unfinished-saves/.topics-secrets").join(format!("{}-{}", meta.dev(), meta.ino()));
    fs::create_dir_all(&kept).unwrap();
    fs::write(kept.join("after"), after).unwrap();
    fs::write(kept.join("before"), before).unwrap();
    fs::write(&path, on_disk).unwrap();
    path
}

#[cfg(unix)]
#[test]
fn a_save_cut_in_half_is_finished_only_when_it_is_certainly_ours() {
    let f = Fixture::new("cut");
    let path = cut_save(&f, "old old old", "brand new text", "branold old");
    assert_eq!(code(f.home.text(&path, false)), "unfinished_save");
    f.home.finish(&path).unwrap();
    assert_eq!(f.read("cut.txt"), "brand new text");

    // Somebody else's text: it stays, and the two of the save are there to be seen.
    let path = cut_save(&f, "old old old", "brand new text", "written by another");
    f.home.finish(&path).unwrap();
    assert_eq!(f.read("cut.txt"), "written by another");
    let opened = f.home.text(&path, false).unwrap();
    let id = opened["aside"]["id"].as_str().unwrap().to_owned();
    assert_eq!(f.home.aside(&path, &id, false).unwrap()["after"], "brand new text");
    f.home.drop_aside(&path, &id).unwrap();
    assert!(f.home.text(&path, false).unwrap().get("aside").is_none());
}

/// `finish_save` subtracts one clock of a file from another: written in the same tick,
/// they must read the same. The first instant is one the old sum rounded down.
#[test]
fn an_instant_reads_the_same_from_every_clock_of_a_file() {
    for (secs, nanos) in [(1_798_388_713_u64, 281_377_395_u32), (1_798_384_000, 1), (1_798_384_001, 999_999_999)] {
        let at = std::time::UNIX_EPOCH + std::time::Duration::new(secs, nanos);
        // What the system kept of it: Windows counts in steps of 100 ns.
        let kept = at.duration_since(std::time::UNIX_EPOCH).unwrap();
        assert_eq!(super::disk::ms(Ok(at)), kept.as_secs() as f64 * 1000.0 + f64::from(kept.subsec_nanos()) / 1e6, "{secs}.{nanos}");
    }
}

#[test]
fn only_a_half_written_text_reads_as_half_saved() {
    use super::save::is_half_saved;
    assert!(is_half_saved(b"NEW old", b"old old", b"NEW NEW"));
    assert!(!is_half_saved(b"old old", b"old old", b"NEW NEW"));
    assert!(!is_half_saved(b"short", b"old old", b"NEW NEW"));
    assert!(!is_half_saved(b"xyz old", b"old old", b"NEW NEW"));
}
