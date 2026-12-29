// The cases of `work-ref-declare.test.ts`, on a real repository. The check is a
// stand-in for spec-flow's CLI: it wants a trailer on the branch that resolves.
use std::path::PathBuf;

use super::*;
use crate::ports::GitOutput;
use crate::services::mac_bridge::tests::Scratch;
use crate::services::work_ref_gate::BoundedOutput;

fn git_in(cwd: &Path, args: &[&str]) -> GitOutput {
    let out = std::process::Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=a@b.c", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"])
        .args(args)
        .current_dir(cwd)
        .output()
        .expect("git");
    GitOutput { code: out.status.code().unwrap_or(1), stdout: String::from_utf8_lossy(&out.stdout).into_owned(), stderr: String::from_utf8_lossy(&out.stderr).into_owned() }
}

struct Real;

impl WorkRefRunner for Real {
    fn git(&self, cwd: &Path, args: &[&str]) -> GitOutput {
        git_in(cwd, args)
    }
    fn git_write(&self, cwd: &Path, args: &[&str]) -> GitOutput {
        git_in(cwd, args)
    }
    fn spec_flow_cli(&self) -> Option<PathBuf> {
        Some("cli".into())
    }
    fn run_check(&self, _: &Path, worktree: &Path, base: &str) -> BoundedOutput {
        let log = git_in(worktree, &["log", "--format=%B", &format!("{base}..HEAD")]).stdout;
        let resolves = |line: &str| {
            if let Some(id) = line.strip_prefix("Req: ") {
                git_in(worktree, &["grep", "-qE", &format!("^### Requirement: {id}( |$)"), "HEAD", "--", "openspec/specs"]).code == 0
            } else if let Some(name) = line.strip_prefix("Change: ") {
                worktree.join("openspec/changes").join(name).is_dir()
            } else {
                false
            }
        };
        let trailers: Vec<&str> = log.lines().filter(|l| l.starts_with("Req: ") || l.starts_with("Change: ")).collect();
        let green = !trailers.is_empty() && trailers.iter().all(|t| resolves(t));
        BoundedOutput { exit_code: Some(i32::from(!green)), stderr: format!("unresolved or missing: {}", trailers.join(", ")), ..Default::default() }
    }
}

fn spec(one: &str, two: &str) -> String {
    format!("# Demo\n\n### Requirement: DEMO-01 — A thing\n\n{one}\n\n#### Scenario: a\n- **THEN** a\n\n### Requirement: DEMO-02 — Another\n\n{two}\n")
}

struct Repo(Scratch);

impl Repo {
    fn new(name: &str) -> Self {
        let repo = Repo(Scratch::new(name));
        repo.put(".github/workflows/ci.yml", "run: spec-flow check-work-ref");
        repo.put("openspec/specs/demo/spec.md", &spec("It SHALL be.", "It SHALL also be."));
        repo.put("openspec/changes/add-thing/proposal.md", "# add-thing\n");
        repo.sh(&["init", "-q", "-b", "main"]);
        repo.commit("base");
        repo
    }
    fn dir(&self) -> &Path {
        &self.0 .0
    }
    fn sh(&self, args: &[&str]) -> String {
        let out = git_in(self.dir(), args);
        assert_eq!(out.code, 0, "git {args:?}: {}", out.stderr);
        out.stdout.trim().to_owned()
    }
    fn put(&self, path: &str, text: &str) {
        let at = self.dir().join(path);
        std::fs::create_dir_all(at.parent().expect("a folder")).expect("folder");
        std::fs::write(at, text).expect("file");
    }
    fn commit(&self, message: &str) {
        self.sh(&["add", "-A"]);
        self.sh(&["commit", "-q", "-m", message]);
    }
    /// Commits everything on the card branch, goes back to main: the branch is planted, checked out nowhere.
    fn deliver(&self, files: &[(&str, &str)], message: &str) {
        self.sh(&["checkout", "-q", "-b", "card"]);
        for (path, text) in files {
            self.put(path, text);
        }
        self.commit(message);
        self.sh(&["checkout", "-q", "main"]);
    }
    fn run(&self) -> Option<WorkRef> {
        work_ref_or_declare(&Real, self.dir(), "card").expect("a verdict")
    }
    fn tip(&self) -> String {
        self.sh(&["rev-parse", "card"])
    }
    fn last_message(&self) -> String {
        self.sh(&["log", "-1", "--format=%B", "card"])
    }
    fn refused(&self) -> String {
        let before = self.tip();
        let Some(WorkRef::Refused(why)) = self.run() else { panic!("not refused") };
        assert_eq!(self.tip(), before, "the branch is left alone");
        why
    }
}

const WORK: &str = "work without a reference";

#[test]
fn a_changed_requirement_section_is_declared_on_an_empty_commit() {
    let repo = Repo::new("declare-section");
    repo.deliver(&[("openspec/specs/demo/spec.md", &spec("It SHALL be twice.", "It SHALL also be.")), ("a.txt", "a")], WORK);
    let before = repo.tip();
    assert_eq!(repo.run(), Some(WorkRef::Declared { tip: repo.tip() }));
    assert!(repo.last_message().contains("Req: DEMO-01"));
    assert_eq!(repo.sh(&["rev-parse", "card~1"]), before);
    assert_eq!(repo.sh(&["diff", "--name-only", "card~1", "card"]), "");
    assert_eq!(work_ref_refusal_for_branch(&Real, repo.dir(), "card").expect("a check"), None);
}

#[test]
fn a_new_requirement_in_its_own_file_is_declared() {
    let repo = Repo::new("declare-file");
    repo.deliver(&[("openspec/specs/demo/DEMO-03.md", "### Requirement: DEMO-03 — New\n\nIt SHALL.\n")], WORK);
    assert_eq!(repo.run(), Some(WorkRef::Declared { tip: repo.tip() }));
    assert!(repo.last_message().contains("Req: DEMO-03"));
}

#[test]
fn a_change_folder_is_declared_and_the_boards_own_folders_are_not_counted() {
    let repo = Repo::new("declare-change");
    repo.deliver(&[("openspec/changes/add-thing/tasks.md", "- [x] done\n"), ("openspec/changes/_visual-proof-auto/visual-proof.json", "{}\n")], WORK);
    assert_eq!(repo.run(), Some(WorkRef::Declared { tip: repo.tip() }));
    assert!(repo.last_message().contains("Change: add-thing"));
}

#[test]
fn two_candidates_are_both_listed() {
    let repo = Repo::new("declare-two");
    repo.deliver(&[("openspec/specs/demo/spec.md", &spec("It SHALL be twice.", "It SHALL not be."))], WORK);
    assert!(repo.refused().contains("Req: DEMO-01, Req: DEMO-02"));
    let repo = Repo::new("declare-mixed");
    repo.deliver(&[("openspec/specs/demo/spec.md", &spec("It SHALL be twice.", "It SHALL also be.")), ("openspec/changes/add-thing/tasks.md", "x\n")], WORK);
    assert!(repo.refused().contains("Req: DEMO-01, Change: add-thing"));
}

#[test]
fn covers_is_only_a_hint_never_a_declaration() {
    let repo = Repo::new("declare-covers");
    // Split so the spec-coverage scan of this repository does not read the fixture as a tag of this file.
    let tagged = ["/** @cov", "ers DEMO-02 */\n"].concat();
    repo.deliver(&[("a.test.ts", &tagged)], WORK);
    let why = repo.refused();
    assert!(why.contains("@covers") && why.contains("DEMO-02"), "{why}");
}

#[test]
fn a_reference_that_does_not_resolve_is_not_covered_up() {
    let repo = Repo::new("declare-unresolved");
    repo.deliver(&[("openspec/specs/demo/spec.md", &spec("It SHALL be twice.", "It SHALL also be."))], "work\n\nReq: DEMO-99");
    assert!(repo.refused().contains("DEMO-99"));
}

#[test]
fn a_branch_that_already_declares_passes_untouched() {
    let repo = Repo::new("declare-declared");
    repo.deliver(&[("a.txt", "a")], "work\n\nReq: DEMO-02");
    let before = repo.tip();
    assert_eq!(repo.run(), None);
    assert_eq!(repo.tip(), before);
}
