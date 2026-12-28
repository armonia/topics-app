//! Card worktrees and node check checkouts are born through `turn-host
//! --worktree-add`, and by plain git when there is no such binary.
//!
//! On a disk that clones (APFS; btrfs with TMPDIR on it) the size is measured too.
//!
//! @covers WORKTREE-21
#![cfg(unix)]

#[path = "../../server-core/tests/support/birth.rs"]
mod birth;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use topics_server_core::{rusqlite, worktree_birth};
use topics_server_worktrees::api::*;
use topics_server_worktrees::lifecycle::driver::{open_store, Host};
use topics_server_worktrees::ports::*;

use birth::{assert_born, assert_shares_blocks, git, make_repo, real_turn_host, Recorded};

struct Cards {
    manager: Arc<WorktreeManager>,
}

impl Cards {
    fn new(base: &Path, repo: &Path) -> Cards {
        let db = base.join("topics.db");
        let schema = "CREATE TABLE projects (id TEXT PRIMARY KEY, slug TEXT, path TEXT, archived INTEGER DEFAULT 0);
            CREATE TABLE topics (session_key TEXT, worktree_id TEXT, project_path TEXT);
            CREATE TABLE worktrees (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), name TEXT NOT NULL, branch_name TEXT,
              base_ref TEXT, mode TEXT NOT NULL, abs_path TEXT NOT NULL UNIQUE, is_pushed INTEGER NOT NULL DEFAULT 0,
              branch_renamed INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending', error_message TEXT,
              created_at TEXT NOT NULL, updated_at TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'topics', session_ref TEXT, archived_checkout_ref TEXT);
            CREATE UNIQUE INDEX idx_worktrees_project_name ON worktrees(project_id, name);";
        let connection = rusqlite::Connection::open(&db).expect("db");
        connection.execute_batch(schema).expect("schema");
        connection.execute("INSERT INTO projects (id, slug, path) VALUES ('p', 'proj', ?)", [repo.to_string_lossy()]).expect("project");
        let host = Host {
            projects: vec![KnownProject { id: "p".into(), slug: "proj".into(), path: repo.to_string_lossy().into_owned() }],
            root: base.join("worktrees"),
            ..Host::default()
        };
        Cards { manager: WorktreeManager::new(open_store(&db).expect("store"), Arc::new(host)) }
    }

    fn worktree(&self, name: &str) -> PathBuf {
        let asked = CreateWorktree { project_id: "p".into(), name: Some(name.into()), mode: Mode::Branch, base_ref: "main".into(), resume_branch: None };
        let row = self.manager.create(asked).expect("create");
        let row = self.manager.await_materialisation(&row.id, Duration::from_secs(120)).expect("wait");
        assert_eq!(row.status, "ready", "{row:?}");
        PathBuf::from(row.abs_path)
    }
}

/// The other slices, as little as a checkout needs.
struct NoPorts;

impl BranchPorts for NoPorts {
    fn github_turn(&self) -> Result<(), String> {
        Ok(())
    }
    fn change_undone_on(&self, _: &Path, _: &str, _: &str, _: &str) -> Option<bool> {
        None
    }
    fn some_hunk_undone_on(&self, _: &Path, _: &str, _: &str, _: &str, _: &[String]) -> Option<bool> {
        None
    }
    fn install_deps(&self, _: &Path) -> Result<(), String> {
        Ok(())
    }
    fn discard_worktree(&self, _: Option<&Path>, path: &Path) {
        let _ = fs::remove_dir_all(path);
    }
    fn drop_registrations_of(&self, _: &Path, _: &Path) {}
    fn worktree_repo_of(&self, _: &Path) -> Option<PathBuf> {
        None
    }
    fn scratch_dir(&self, kind: &str) -> PathBuf {
        PathBuf::from(kind)
    }
    fn projects_inside_worktrees(&self, _: &[ProjectRow], _: Option<&Path>) -> Vec<String> {
        Vec::new()
    }
    fn log(&self, _: &str) {}
}

// One test: where the turn host is, is said once for the whole process.
#[test]
fn cards_and_node_checks_are_born_through_the_turn_host_and_by_git_without_it() {
    let Some(real) = real_turn_host() else { return };
    let dir = tempfile::tempdir().expect("tempdir");
    let base = canonical_path(dir.path());
    let repo = base.join("repo");
    make_repo(&repo);
    let cards = Cards::new(&base, &repo);
    let checks = NodeCheckouts::new(Arc::new(NoPorts), base.join("checks"), 0, Duration::ZERO);

    // No binary: today's `git worktree add`, a full checkout.
    worktree_birth::set_turn_host(Some(base.join("missing")));
    assert!(worktree_birth::by_turn_host(&repo, &base.join("x"), &["x"]).is_none());
    assert_born(&repo, &cards.worktree("plain"), "card without a turn host");
    let lease = checks.open(&repo, "main", None, "plain000").expect("a checkout");
    assert_born(&repo, lease.cwd(), "node check without a turn host");
    lease.release();

    let recorded = Recorded::new(&base, &real);
    worktree_birth::set_turn_host(Some(recorded.bin.clone()));

    let card = cards.worktree("cloned");
    assert_born(&repo, &card, "card");
    assert_shares_blocks(&card, "card");
    let lease = checks.open(&repo, "main", None, "cloned00").expect("a checkout");
    let check = lease.cwd().to_path_buf();
    assert_born(&repo, &check, "node check");
    assert_shares_blocks(&check, "node check");
    lease.release();

    let (repo_text, card, check) = (repo.to_string_lossy(), card.to_string_lossy(), check.to_string_lossy());
    assert_eq!(
        recorded.calls(),
        [
            format!("--worktree-add --repo {repo_text} --path {card} -- -b topics/cloned {card} main"),
            format!("--worktree-add --repo {repo_text} --path {check} -- --detach {check} main"),
        ]
    );
    assert_eq!(git(&repo, &["status", "--porcelain"]), "M a.txt\n?? untracked.txt");
}
