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
    // Spelled as a shell reads it: unquoted backslashes are escapes there.
    let elsewhere = crate::js_path::to_git_bash(&other);
    assert!(refusal(&format!("cd {elsewhere} && git checkout -b x"), cwd, &live).is_none());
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

#[test]
fn an_unidentifiable_root_refuses() {
    let other = repo("no-root");
    let gone = format!("{other}-gone");
    assert!(file_write(Some("a.ts"), &other, &gone).unwrap().contains("cannot be identified"));
    assert!(refusal("git checkout -b x", Path::new(&other), &gone).unwrap().contains("cannot be identified"));
    assert!(refusal("git status", Path::new(&other), &gone).is_none());
    assert!(file_write(Some("a.ts"), &other, "").is_none());
    std::fs::remove_dir_all(other).unwrap();
}

#[test]
fn a_worktree_does_not_move_the_live_branch() {
    let live = repo("branch-live");
    let tree = format!("{live}-tree");
    let _ = std::fs::remove_dir_all(&tree);
    let git = |args: &[&str]| assert!(Command::new("git").arg("-C").arg(&live).args(args).status().unwrap().success(), "{args:?}");
    git(&["branch", "-M", "main"]);
    // Relative: git does not take an extended-length path as a destination.
    let beside = format!("../{}", Path::new(&tree).file_name().unwrap().to_string_lossy());
    git(&["worktree", "add", "-q", "-b", "card", &beside]);
    let from = Path::new(&tree);
    for command in [
        "git update-ref refs/heads/main HEAD",
        "git update-ref -m why refs/heads/main HEAD",
        "git update-ref -d refs/heads/main",
        "git update-ref --stdin",
        "git update-ref \"$REF\" HEAD",
        "git symbolic-ref HEAD refs/heads/main",
        "git branch -M main",
        "git branch -m main old",
        "git branch -C card main",
        "git branch -f main HEAD",
        "git checkout --ignore-other-worktrees main",
        "git switch --ignore-other-worktrees main",
        "git worktree add -f ../again main",
    ] {
        assert!(refusal(command, from, &live).is_some(), "{command}");
    }
    for command in [
        "git update-ref refs/heads/card HEAD",
        "git symbolic-ref HEAD refs/heads/card",
        "git branch -f other main",
        "git branch -C main copy",
        "git branch -m renamed",
        "git worktree add -b again ../again main",
        "git worktree list",
        "git commit -qm x",
        "git merge main",
        "git push origin HEAD:main",
    ] {
        assert!(refusal(command, from, &live).is_none(), "{command}");
    }
    std::fs::remove_dir_all(tree).unwrap();
    std::fs::remove_dir_all(live).unwrap();
}
