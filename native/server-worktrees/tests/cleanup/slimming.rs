//! What a worktree gives back while its folder stays.

use super::*;

fn slim(bench: &Bench, siblings: bool) -> SlimResult {
    slim_worktree(&StandIn::default(), &bench.wt, &Skip::new(), &SlimOptions { sibling_proofs: siblings, cargo: None })
}

/// @covers WORKTREE-07
#[test]
fn slimming_takes_only_what_can_be_built_again() {
    let b = Bench::new();
    write(b.wt.join("node_modules/x/index.js"), "x");
    write(b.wt.join("web/node_modules/y.js"), "y");
    write(b.wt.join("target/mine.txt"), "no CACHEDIR.TAG here");
    write(b.wt.join("data/only-copy.txt"), "ignored, and not an artifact");
    write(b.wt.join("dist/out.js"), "no package.json beside");
    write(b.wt.join("draft.txt"), "untracked");
    let before = sh(&b.wt, &["status", "--porcelain"]);
    let done = slim(&b, true);
    let mut gone: Vec<&str> = done.removed.iter().map(|r| r.rel_path.as_str()).collect();
    gone.sort_unstable();
    assert_eq!(gone, ["node_modules", "web/node_modules"]);
    for kept in ["target/mine.txt", "data/only-copy.txt", "dist/out.js", "draft.txt", "a.txt"] {
        assert!(b.wt.join(kept).exists(), "{kept}");
    }
    assert_eq!(sh(&b.wt, &["status", "--porcelain"]), before);
}

#[test]
fn slimming_leaves_an_artifact_git_does_not_ignore() {
    let b = Bench::new();
    write(b.wt.join("test-results/r.txt"), "not ignored");
    assert_eq!(slim(&b, false).refused, [Refused { rel_path: "test-results".into(), reason: SlimRefusal::NotIgnored }]);
    assert!(b.wt.join("test-results/r.txt").exists());
}

#[test]
fn slimming_leaves_an_artifact_with_tracked_files() {
    let b = Bench::new();
    write(b.wt.join("node_modules/patched.js"), "mine");
    sh(&b.wt, &["add", "-f", "node_modules/patched.js"]);
    assert_eq!(slim(&b, false).refused, [Refused { rel_path: "node_modules".into(), reason: SlimRefusal::Tracked }]);
    assert!(b.wt.join("node_modules/patched.js").exists());
}

#[test]
fn slimming_leaves_everything_when_git_does_not_answer() {
    let b = Bench::new();
    write(b.wt.join("node_modules/x.js"), "x");
    fs::write(b.wt.join(".git"), "gitdir: /nowhere\n").expect("break");
    let done = slim(&b, false);
    assert!(done.removed.is_empty() && done.refused.len() == 1, "{done:?}");
    assert!(b.wt.join("node_modules/x.js").exists());
}

#[test]
fn slimming_leaves_a_dist_with_something_precious() {
    let b = Bench::new();
    write(b.wt.join("package.json"), "{}");
    write(b.wt.join("dist/deep/.env"), "SECRET=1");
    assert!(slim(&b, true).removed.is_empty());
    fs::remove_file(b.wt.join("dist/deep/.env")).expect("rm");
    assert_eq!(slim(&b, true).removed.len(), 1);
}

#[test]
fn slimming_obeys_the_skip_list() {
    let b = Bench::new();
    write(b.wt.join("node_modules/x.js"), "x");
    let named = slim_skip(&|name| (name == "TOPICS_WORKTREE_SLIM_SKIP").then(|| " node_modules, ".to_owned()));
    assert!(["node_modules", "test-results", "playwright-report"].iter().all(|name| named.contains(*name)), "{named:?}");
    let done = slim_worktree(&StandIn::default(), &b.wt, &parse_slim_skip(Some(" node_modules, ")), &SlimOptions::default());
    assert_eq!(done, SlimResult::default());
}

#[cfg(unix)]
#[test]
fn slimming_and_purging_never_follow_a_link() {
    let b = Bench::new();
    write(b.repo.join("elsewhere/x.js"), "x");
    std::os::unix::fs::symlink(b.repo.join("elsewhere"), b.wt.join("node_modules")).expect("link");
    assert!(slim(&b, false).removed.is_empty());
    let held = b.root.join(".quarantine/2020-01-01-1577836800000/app");
    fs::create_dir_all(&held).expect("mkdir");
    std::os::unix::fs::symlink(b.repo.join("elsewhere"), held.join("ghost")).expect("link");
    assert_eq!(purge(&b.root, 1, js::now_ms()), 0);
    assert!(b.repo.join("elsewhere/x.js").exists());
}
