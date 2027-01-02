//! A planted branch with no trailer that touches ONE requirement or change gets
//! its trailer from the board; anything else goes back with the candidates (the
//! cases of `work-ref-declare.test.ts`, on real git and the real `check-work-ref`).

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU32, Ordering};

use topics_server_agents_around::ports::{GitOutput, WorkRefRunner};
use topics_server_agents_around::services::work_ref_declare::{work_ref_or_declare, WorkRefVerdict};
use topics_server_agents_around::services::work_ref_gate::{spec_flow_cli, work_ref_refusal_for_branch, BoundedOutput};

const IDENTITY: [(&str, &str); 4] =
    [("GIT_AUTHOR_NAME", "t"), ("GIT_AUTHOR_EMAIL", "a@b.c"), ("GIT_COMMITTER_NAME", "t"), ("GIT_COMMITTER_EMAIL", "a@b.c")];

struct Real(PathBuf);

impl WorkRefRunner for Real {
    fn git(&self, cwd: &Path, args: &[&str]) -> GitOutput {
        let out = Command::new("git").args(["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false"]).args(args).current_dir(cwd).envs(IDENTITY).output().unwrap();
        let text = |bytes: &[u8]| String::from_utf8_lossy(bytes).into_owned();
        GitOutput { code: out.status.code().unwrap_or(124), stdout: text(&out.stdout), stderr: text(&out.stderr) }
    }
    fn spec_flow_cli(&self) -> Option<PathBuf> {
        Some(self.0.clone())
    }
    fn run_check(&self, cli: &Path, worktree: &Path, base: &str) -> BoundedOutput {
        let out = Command::new("bun").arg(cli).args(["check-work-ref", "--base", base]).current_dir(worktree).env("NO_COLOR", "1").output().unwrap();
        let text = |bytes: &[u8]| String::from_utf8_lossy(bytes).into_owned();
        BoundedOutput { spawn_failed: false, timed_out: false, exit_code: out.status.code(), stdout: text(&out.stdout), stderr: text(&out.stderr) }
    }
}

/// The CLI of this checkout; `None` (the test says so and passes) without `bun install`,
/// unless the run requires Bun.
fn cli() -> Option<PathBuf> {
    let found = spec_flow_cli(Path::new(env!("CARGO_MANIFEST_DIR"))).filter(|_| Command::new("bun").arg("--version").output().is_ok());
    if found.is_none() {
        assert_ne!(std::env::var("TOPICS_PARITY_REQUIRED").as_deref(), Ok("1"), "bun and spec-flow are required here");
        eprintln!("skipped: no bun or no node_modules");
    }
    found
}

struct Repo {
    dir: PathBuf,
    runner: Real,
}

impl Drop for Repo {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn spec(one: &str, two: &str) -> String {
    format!("# Demo\n\n### Requirement: DEMO-01 — A thing\n\n{one}\n\n#### Scenario: a\n- **THEN** a\n\n### Requirement: DEMO-02 — Another\n\n{two}\n")
}

impl Repo {
    fn new() -> Option<Repo> {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let cli = cli()?;
        let dir = std::env::temp_dir().join(format!("work-ref-declare-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let repo = Repo { dir, runner: Real(cli) };
        repo.put("openspec/specs/demo/spec.md", &spec("It SHALL be.", "It SHALL also be."));
        repo.put("openspec/changes/add-thing/proposal.md", "# add-thing\n");
        repo.put(".github/workflows/ci.yml", "run: spec-flow check-work-ref\n");
        repo.git(&["init", "-q", "-b", "main"]);
        repo.git(&["add", "-A"]);
        repo.git(&["commit", "-qm", "base"]);
        Some(repo)
    }

    fn git(&self, args: &[&str]) -> String {
        let out = self.runner.git(&self.dir, args);
        assert_eq!(out.code, 0, "git {args:?}: {}", out.stderr);
        out.stdout.trim().to_string()
    }

    fn put(&self, path: &str, text: &str) {
        let at = self.dir.join(path);
        std::fs::create_dir_all(at.parent().unwrap()).unwrap();
        std::fs::write(at, text).unwrap();
    }

    /// Commits on the card branch and goes back to main: the branch is planted, checked out nowhere.
    fn deliver(&self, files: &[(&str, &str)], message: &str) {
        self.git(&["checkout", "-q", "-b", "card"]);
        for (path, text) in files {
            self.put(path, text);
        }
        self.git(&["add", "-A"]);
        self.git(&["commit", "-q", "-m", message]);
        self.git(&["checkout", "-q", "main"]);
    }

    fn run(&self) -> Option<WorkRefVerdict> {
        work_ref_or_declare(&self.runner, &self.dir, "card").unwrap()
    }

    fn tip(&self) -> String {
        self.git(&["rev-parse", "card"])
    }

    fn last_message(&self) -> String {
        self.git(&["log", "-1", "--format=%B", "card"])
    }

    fn refused(&self) -> String {
        match self.run() {
            Some(WorkRefVerdict::Refused(why)) => why,
            other => panic!("not refused: {other:?}"),
        }
    }
}

const PLAIN: &str = "work without a reference";
const SPEC: &str = "openspec/specs/demo/spec.md";

#[test]
fn a_changed_requirement_section_is_declared_by_the_board() {
    let Some(repo) = Repo::new() else { return };
    repo.deliver(&[(SPEC, &spec("It SHALL be twice.", "It SHALL also be.")), ("a.txt", "a")], PLAIN);
    let before = repo.tip();
    assert_eq!(repo.run(), Some(WorkRefVerdict::Declared { tip: repo.tip() }));
    assert!(repo.last_message().contains("Req: DEMO-01"));
    assert_eq!(repo.git(&["rev-parse", "card~1"]), before);
    assert_eq!(repo.git(&["diff", "--name-only", "card~1", "card"]), "");
    assert_eq!(work_ref_refusal_for_branch(&repo.runner, &repo.dir, "card").unwrap(), None);
}

#[test]
fn a_new_requirement_in_its_own_file_is_declared() {
    let Some(repo) = Repo::new() else { return };
    repo.deliver(&[("openspec/specs/demo/DEMO-03.md", "### Requirement: DEMO-03 — New\n\nIt SHALL.\n")], PLAIN);
    assert_eq!(repo.run(), Some(WorkRefVerdict::Declared { tip: repo.tip() }));
    assert!(repo.last_message().contains("Req: DEMO-03"));
}

#[test]
fn a_change_folder_is_declared_and_the_boards_own_folders_are_not_counted() {
    let Some(repo) = Repo::new() else { return };
    repo.deliver(&[("openspec/changes/add-thing/tasks.md", "- [x] done\n"), ("openspec/changes/_visual-proof-auto/visual-proof.json", "{}\n")], PLAIN);
    assert_eq!(repo.run(), Some(WorkRefVerdict::Declared { tip: repo.tip() }));
    assert!(repo.last_message().contains("Change: add-thing"));
}

#[test]
fn two_requirements_are_both_listed_and_the_branch_is_left_alone() {
    let Some(repo) = Repo::new() else { return };
    repo.deliver(&[(SPEC, &spec("It SHALL be twice.", "It SHALL not be."))], PLAIN);
    let before = repo.tip();
    assert!(repo.refused().contains("Req: DEMO-01, Req: DEMO-02"));
    assert_eq!(repo.tip(), before);
}

#[test]
fn a_requirement_and_a_change_are_two_candidates() {
    let Some(repo) = Repo::new() else { return };
    repo.deliver(&[(SPEC, &spec("It SHALL be twice.", "It SHALL also be.")), ("openspec/changes/add-thing/tasks.md", "x\n")], PLAIN);
    assert!(repo.refused().contains("Req: DEMO-01, Change: add-thing"));
}

#[test]
fn covers_is_only_a_hint_never_a_declaration() {
    let Some(repo) = Repo::new() else { return };
    // Split so the spec-coverage scan of this repo does not read the fixture as a tag of this file.
    repo.deliver(&[("a.test.ts", concat!("/** @cov", "ers DEMO-02 */\n"))], PLAIN);
    let before = repo.tip();
    let why = repo.refused();
    assert!(why.contains("@covers") && why.contains("DEMO-02"), "{why}");
    assert_eq!(repo.tip(), before);
}

#[test]
fn a_reference_that_does_not_resolve_is_not_covered_up() {
    let Some(repo) = Repo::new() else { return };
    repo.deliver(&[(SPEC, &spec("It SHALL be twice.", "It SHALL also be."))], "work\n\nReq: DEMO-99");
    let before = repo.tip();
    assert!(repo.refused().contains("DEMO-99"));
    assert_eq!(repo.tip(), before);
}

#[test]
fn a_branch_that_already_declares_passes_untouched() {
    let Some(repo) = Repo::new() else { return };
    repo.deliver(&[("a.txt", "a")], "work\n\nReq: DEMO-02");
    let before = repo.tip();
    assert_eq!(repo.run(), None);
    assert_eq!(repo.tip(), before);
}
