//! The resume probe on real repositories whose origin shares no history.
//! @covers WORKTREE-22

use std::fs;
use std::path::Path;
use std::process::Command;

use topics_server_dispatcher::carryover::{probe_resume_git, resume_block_reason, ProbeInput, ResumeFacts};
use topics_server_dispatcher::ports_helpers::{BoxFut, GitOutput, ResumeGit};

struct Real;

impl ResumeGit for Real {
    fn git<'a>(&'a self, cwd: &'a str, args: &'a [&'a str], _: Option<u64>) -> BoxFut<'a, GitOutput> {
        let out = Command::new("git").args(args).current_dir(cwd).output().expect("git");
        let code = out.status.code().unwrap_or(-1);
        let said = if code > 1 { &out.stderr } else { &out.stdout };
        let out = GitOutput { code, out: String::from_utf8_lossy(said).into_owned() };
        Box::pin(async move { out })
    }
}

/// A folder of this test's own, gone with it.
struct Scratch(std::path::PathBuf);

impl Scratch {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("carryover-{name}-{}", std::process::id()));
        fs::create_dir_all(&dir).expect("temp dir");
        Self(dir)
    }
    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn sh(dir: &Path, args: &[&str]) {
    let ok = Command::new("git").args(["-c", "user.name=t", "-c", "user.email=t@localhost"]).args(args).current_dir(dir).status().expect("git").success();
    assert!(ok, "git {args:?}");
}

fn commit(dir: &Path, file: &str) {
    fs::write(dir.join(file), file).expect("write");
    sh(dir, &["add", "-A"]);
    sh(dir, &["commit", "-qm", file]);
}

/// A repository with `topics/card` one commit ahead of its main.
fn card_repo(root: &Path) -> std::path::PathBuf {
    let work = root.join("work");
    sh(root, &["init", "-q", "-b", "main", "work"]);
    commit(&work, "a");
    sh(&work, &["switch", "-qc", "topics/card"]);
    commit(&work, "card");
    sh(&work, &["switch", "-q", "main"]);
    work
}

async fn probe(work: &Path) -> ResumeFacts {
    let input = ProbeInput {
        repo_path: work.to_str().expect("path"),
        worktree_path: None,
        branch: "topics/card",
        base_branch: "main",
        recorded_base: Some("main"),
        fetch_timeout_ms: None,
    };
    probe_resume_git(&Real, input).await
}

#[tokio::test]
async fn a_card_resumes_when_origin_shares_no_history() {
    let root = Scratch::new("unrelated");
    let work = card_repo(root.path());
    // The mirror born again from one commit of its own.
    let mirror = root.path().join("mirror");
    sh(root.path(), &["init", "-q", "-b", "main", "mirror"]);
    commit(&mirror, "public");
    sh(&work, &["remote", "add", "origin", mirror.to_str().expect("path")]);
    sh(&work, &["fetch", "-q", "origin"]);

    let facts = probe(&work).await;
    assert_eq!(resume_block_reason(&facts, "main"), None, "{facts:?}");

    // Squashed into the local main: already there, although origin knows nothing of it.
    sh(&work, &["merge", "-q", "--squash", "topics/card"]);
    sh(&work, &["commit", "-qm", "squash"]);
    assert!(probe(&work).await.landed);

    // An origin that cannot be reached changes nothing: it is not where this project merges.
    fs::remove_dir_all(&mirror).expect("remove");
    assert_eq!(probe(&work).await.error, None);
}

#[tokio::test]
async fn an_ordinary_origin_is_still_the_judge() {
    let root = Scratch::new("ordinary");
    let work = card_repo(root.path());
    sh(root.path(), &["clone", "-q", "--bare", "work", "origin.git"]);
    sh(&work, &["remote", "add", "origin", root.path().join("origin.git").to_str().expect("path")]);
    let facts = probe(&work).await;
    assert!(!facts.landed && facts.local_base.is_none(), "{facts:?}");

    // Squash-merged on origin only: the local main is behind and must not decide.
    sh(root.path(), &["clone", "-q", "origin.git", "other"]);
    let other = root.path().join("other");
    sh(&other, &["merge", "-q", "--squash", "origin/topics/card"]);
    sh(&other, &["commit", "-qm", "squash"]);
    sh(&other, &["push", "-q", "origin", "main"]);
    assert!(probe(&work).await.landed);

    // A failed check says what git said.
    fs::remove_dir_all(root.path().join("origin.git")).expect("remove");
    let error = probe(&work).await.error.expect("fetch fails");
    assert!(error.starts_with("git fetch origin main failed: fatal:"), "{error}");
}
