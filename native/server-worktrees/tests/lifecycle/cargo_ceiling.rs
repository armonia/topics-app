//! The ceiling of the cargo folder the working copies of a project share.

use std::path::PathBuf;
use std::time::SystemTime;

use super::*;

const MB: u64 = 1 << 20;
const DAY: Duration = Duration::from_secs(24 * 3600);

/// A megabyte read and written `days` ago.
fn piece(path: PathBuf, days: u32) -> PathBuf {
    fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
    fs::write(&path, vec![7; MB as usize]).expect("write");
    let then = SystemTime::now() - DAY * days;
    let times = fs::FileTimes::new().set_accessed(then).set_modified(then);
    fs::File::options().write(true).open(&path).and_then(|f| f.set_times(times)).expect("dates");
    path
}

/// One unit of today, one of two days ago in the layout of cargo 1.96, one of three in the older one.
fn folder_of(base: &Path) -> (PathBuf, [PathBuf; 3]) {
    let profile = base.join("_cache/cargo/proj/debug");
    let today = piece(profile.join("build/app/00000000000000aa/out/libapp-00000000000000aa.rlib"), 0);
    let old = piece(profile.join("build/gone/00000000000000bb/out/gone-00000000000000bb"), 2);
    piece(profile.join("build/gone/00000000000000bb/fingerprint/bin-gone"), 2);
    let older = piece(profile.join("deps/libserde-00000000000000cc.rlib"), 3);
    piece(profile.join(".fingerprint/serde-00000000000000cc/lib-serde"), 3);
    fs::write(profile.join(".cargo-lock"), "").expect("lock");
    (base.join("_cache/cargo/proj"), [today, old, older])
}

fn there(pieces: &[PathBuf; 3]) -> [bool; 3] {
    [0, 1, 2].map(|i| pieces[i].exists())
}

/// @covers WORKTREE-STD-04
#[test]
fn over_the_ceiling_the_longest_unused_pieces_go_whole_and_first() {
    let bench = bench();
    let (folder, pieces) = folder_of(&bench.base);
    let trim = |max: u64, at_work: bool| trim_cargo_folder(&folder, max, SystemTime::now(), &|| at_work).map(|t| (t.before / MB, t.after / MB));
    assert_eq!(trim(6 * MB, false), None, "under the ceiling nothing is touched");
    assert_eq!(trim(4 * MB, true), Some((5, 3)));
    assert_eq!(there(&pieces), [true, true, false]);
    assert!(!folder.join("debug/.fingerprint/serde-00000000000000cc").exists(), "the fingerprint goes with its library");
    // A cargo at work keeps what was used today, and only that.
    assert_eq!(trim(0, true), Some((3, 1)));
    assert_eq!(there(&pieces), [true, false, false]);
    assert_eq!(trim(0, false), Some((1, 0)));
    assert_eq!(there(&pieces), [false, false, false]);
}

/// @covers WORKTREE-STD-04
#[test]
fn a_build_in_progress_keeps_everything_and_a_link_is_not_followed() {
    let bench = bench();
    let (folder, pieces) = folder_of(&bench.base);
    let build = fs::File::open(folder.join("debug/.cargo-lock")).expect("lock");
    build.lock().expect("held");
    trim_cargo_folder(&folder, 0, SystemTime::now(), &|| false);
    assert_eq!(there(&pieces), [true, true, true]);
    // Not by closing it: a process another test starts right now holds a copy for an instant.
    build.unlock().expect("free");
    let outside = piece(bench.base.join("outside/kept"), 9);
    #[cfg(unix)]
    std::os::unix::fs::symlink(bench.base.join("outside"), folder.join("debug/build/linked")).expect("link");
    assert_eq!(trim_cargo_folders(&[bench.base.clone()], MB, &|| false).len(), 1);
    assert_eq!(there(&pieces), [true, false, false]);
    assert!(outside.exists());
}

/// A program cargo hands over has a second name beside the folders: with it left
/// behind the space would not come back.
///
/// @covers WORKTREE-STD-04
#[cfg(unix)]
#[test]
fn a_real_folder_is_emptied_and_the_copy_builds_again() {
    let bench = bench();
    let copy = bench.base.join("copy");
    fs::create_dir_all(copy.join("src")).expect("mkdir");
    fs::write(copy.join("Cargo.toml"), "[package]\nname = \"probe\"\nversion = \"0.1.0\"\nedition = \"2021\"\n[workspace]\n").expect("write");
    fs::write(copy.join("src/main.rs"), "fn main() { println!(\"built\"); }\n").expect("write");
    let folder = bench.base.join("_cache/cargo/proj");
    let run = || {
        let cargo = std::env::var_os("CARGO").unwrap_or_else(|| "cargo".into());
        let out = Command::new(cargo).args(["run", "--offline"]).current_dir(&copy).env("CARGO_TARGET_DIR", &folder).output().expect("cargo");
        (String::from_utf8_lossy(&out.stdout).trim().to_owned(), String::from_utf8_lossy(&out.stderr).contains("Compiling"))
    };
    assert_eq!(run(), ("built".into(), true));
    let done = trim_cargo_folder(&folder, 0, SystemTime::now(), &|| false).expect("over the ceiling");
    assert!(done.before > 0 && done.after == 0, "{done:?}");
    assert!(!folder.join("debug/probe").exists());
    assert_eq!(run(), ("built".into(), true));
    assert_eq!(run(), ("built".into(), false));
}

/// @covers WORKTREE-STD-04
#[test]
fn a_build_a_copy_keeps_for_itself_goes_after_a_day_when_the_project_is_over() {
    let bench = bench();
    let project = bench.base.join("proj");
    let build = |copy: &str, days: u32| {
        let of = project.join(copy).join("native/app");
        let piece = piece(of.join("target/debug/build/app/00000000000000aa/out/app"), days);
        fs::write(of.join("target/debug/.cargo-lock"), "").expect("lock");
        fs::write(of.join("Cargo.toml"), "[package]\n").expect("write");
        piece
    };
    let (old, older, today, building) = (build("old", 2), build("older", 3), build("today", 0), build("building", 4));
    let note = piece(project.join("old/native/app/target/NOTES.txt"), 9);
    // Only the name of a build: nothing of cargo in it.
    let named = piece(project.join("old/site/target/page.html"), 9);
    let held = fs::File::open(project.join("building/native/app/target/debug/.cargo-lock")).expect("lock");
    held.lock().expect("held");
    let trim = |shared: u64, max: u64| trim_own_targets(&project, shared, max, SystemTime::now()).len();
    assert_eq!(trim(0, 4 * MB), 0, "under the ceiling nothing goes");
    assert_eq!(trim(MB, 4 * MB), 1, "what the project shares counts too");
    assert_eq!([&old, &older, &today, &building].map(|p| p.exists()), [true, false, true, true]);
    assert_eq!(trim(0, 0), 1);
    assert_eq!([&old, &today, &building, &note, &named].map(|p| p.exists()), [false, true, true, true, true]);
}
