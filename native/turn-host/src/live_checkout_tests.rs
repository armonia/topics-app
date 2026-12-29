//! The live checkout guard against real checkouts (`live_checkout.rs`, which other crates compile too).

use crate::live_checkout::*;
use std::path::Path;
use std::process::Command;

fn repo(name: &str) -> String {
    let dir = std::env::temp_dir().join(format!("turn-host-live-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let path = std::fs::canonicalize(&dir).unwrap().to_string_lossy().into_owned();
    for args in [vec!["init", "-q"], vec!["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "i"]] {
        assert!(Command::new("git").arg("-C").arg(&path).args(args).status().unwrap().success());
    }
    path
}

#[test]
fn only_the_server_checkout_is_guarded() {
    let live = repo("a");
    let other = repo("b");
    let cwd = Path::new(&live);
    assert_eq!(refusal("git checkout -b x", cwd, &live).as_deref(), Some(MOVES_HEAD));
    assert!(refusal("git read-tree --empty", cwd, &live).unwrap().starts_with("Refused: `git read-tree`"));
    assert!(refusal("GIT_INDEX_FILE=/tmp/i git read-tree x", cwd, &live).is_none());
    assert!(refusal("git status; git reset -- a; git log -1", cwd, &live).is_none());
    assert!(refusal(&format!("cd {other} && git checkout -b x"), cwd, &live).is_none());
    assert!(refusal("git checkout -b x", Path::new(&other), &live).is_none());
    assert!(refusal("cat <<EOF\ngit checkout -b x\nEOF", cwd, &live).is_none());
    for d in [live, other] {
        std::fs::remove_dir_all(d).unwrap();
    }
}

#[cfg(unix)]
#[test]
fn the_checkout_is_guarded_through_a_link() {
    let live = repo("linked-live");
    let link = format!("{live}-link");
    let _ = std::fs::remove_file(&link);
    std::os::unix::fs::symlink(&live, &link).unwrap();
    for (cwd, root) in [(&link, &link), (&live, &link), (&link, &live)] {
        assert_eq!(refusal("git checkout -b x", Path::new(cwd), root).as_deref(), Some(MOVES_HEAD), "{cwd} {root}");
    }
    for prefix in [format!("{link}/out/"), format!("{live}/out/")] {
        let command = format!("git checkout-index -a --prefix={prefix}");
        assert!(refusal(&command, Path::new(&link), &link).is_some(), "{command}");
    }
    assert!(refusal("git checkout-index -a --prefix=/elsewhere/", Path::new(&link), &link).is_none());
    std::fs::remove_file(link).unwrap();
    std::fs::remove_dir_all(live).unwrap();
}

/// Git Bash spells the drive and the temp folder its own way: judged as
/// written, git found no such folder and the branch moved.
#[cfg(windows)]
#[test]
fn the_checkout_is_guarded_however_git_bash_spells_it() {
    let live = repo("gb-live");
    let other = repo("gb-other");
    let (from, name) = (Path::new(&other), Path::new(&live).file_name().unwrap().to_string_lossy().into_owned());
    let bash = crate::js_path::to_git_bash(&live);
    let other_bash = crate::js_path::to_git_bash(&other);
    for folder in [bash.clone(), bash.replacen("/c/", "/C/", 1), format!("/tmp/{name}"), format!("{other_bash}/../{name}"), format!("../{name}")] {
        assert_eq!(refusal(&format!("cd {folder} && git checkout -b x"), from, &live).as_deref(), Some(MOVES_HEAD), "cd {folder}");
        assert_eq!(refusal(&format!("git -C {folder} switch -c x"), from, &live).as_deref(), Some(MOVES_HEAD), "-C {folder}");
    }
    assert!(refusal(&format!("git checkout-index -a --prefix={bash}/"), Path::new(&live), &live).is_some());
    // Another repository stays free, and what only the shell can place is refused.
    assert!(refusal(&format!("cd {other_bash} && git checkout -b x"), Path::new(&live), &live).is_none());
    assert!(refusal("cd /usr/src && git checkout -b x", from, &live).unwrap().contains("cannot be resolved"));
    assert!(refusal("cd /usr/src && git status", from, &live).is_none());
    for d in [live, other] {
        std::fs::remove_dir_all(d).unwrap();
    }
}
