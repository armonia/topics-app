//! The git half of the conflict step on real repositories, and its memory.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};

use serde_json::json;
use topics_server_core::rusqlite::Connection;

use super::git::*;
use super::log::*;
use crate::history::delivery_conflict_gate::conflict_refusal_for_branch;
use crate::history::fakes::Text;
use crate::ports::{Command, Runner};
use crate::testing::LocalRunner;

const IDENTITY: [(&str, &str); 4] = [("GIT_AUTHOR_NAME", "t"), ("GIT_AUTHOR_EMAIL", "t@example.invalid"), ("GIT_COMMITTER_NAME", "t"), ("GIT_COMMITTER_EMAIL", "t@example.invalid")];

struct Signed;

impl Runner for Signed {
    fn run(&self, command: &Command<'_>) -> crate::ports::Output {
        LocalRunner.run(&Command { env: &IDENTITY, ..command.clone() })
    }
}

/// A clone `work` of a bare `origin`, both gone at the end.
struct Repo(PathBuf);

impl Drop for Repo {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn git(cwd: &Path, args: &[&str]) -> String {
    let out = Signed.run(&Command { argv: &[&["git", "-C", cwd.to_str().unwrap()], args].concat(), ..Command::default() });
    assert_eq!(out.code, 0, "git {args:?}: {}", out.stderr);
    out.stdout.trim().to_owned()
}

fn commit(cwd: &Path, file: &str, content: &str, message: &str) -> String {
    std::fs::create_dir_all(cwd.join(file).parent().unwrap()).unwrap();
    std::fs::write(cwd.join(file), content).unwrap();
    git(cwd, &["add", file]);
    git(cwd, &["commit", "-qm", message]);
    git(cwd, &["rev-parse", "HEAD"])
}

impl Repo {
    fn new(files: &[(&str, &str)]) -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let root = std::env::temp_dir().join(format!("conflict-git-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
        std::fs::create_dir_all(&root).unwrap();
        // git does not read the verbatim form (`\\?\C:\...`) Windows canonicalizes to.
        let real = std::fs::canonicalize(&root).unwrap();
        let repo = Self(real.to_string_lossy().trim_start_matches(r"\\?\").into());
        git(&repo.0, &["init", "-q", "--bare", "-b", "main", "origin.git"]);
        git(&repo.0, &["init", "-q", "-b", "main", "work"]);
        for (file, content) in files {
            commit(&repo.work(), file, content, file);
        }
        git(&repo.work(), &["remote", "add", "origin", repo.0.join("origin.git").to_str().unwrap()]);
        git(&repo.work(), &["push", "-q", "origin", "main"]);
        repo
    }
    fn work(&self) -> PathBuf {
        self.0.join("work")
    }
    fn at(&self) -> String {
        self.work().to_string_lossy().into_owned()
    }
    fn git(&self, args: &[&str]) -> String {
        git(&self.work(), args)
    }
    /// A published branch off main with one change; main stays checked out.
    fn branch(&self, name: &str, file: &str, content: &str) -> String {
        self.git(&["switch", "-qc", name, "main"]);
        let sha = commit(&self.work(), file, content, file);
        self.git(&["push", "-q", "origin", name]);
        self.git(&["switch", "-q", "main"]);
        sha
    }
    fn move_main(&self, file: &str, content: &str, message: &str) -> String {
        let sha = commit(&self.work(), file, content, message);
        self.git(&["push", "-q", "origin", "main"]);
        sha
    }
    fn refresh(&self, branch: &str, commit: &str, regenerate: &dyn Fn(&str) -> bool) -> Refresh {
        let (repo, scratch) = (self.at(), self.0.join("scratch").to_string_lossy().into_owned());
        refresh_base(&Signed, &Delivered { repo: &repo, base: "origin/main", branch, commit }, &scratch, regenerate)
    }
    /// Origin's main born again from one commit: no ancestor in common with the local one.
    fn mirror_origin(&self) {
        let root = self.git(&["commit-tree", "HEAD^{tree}", "-m", "mirror"]);
        self.git(&["push", "-qf", "origin", &format!("{root}:main")]);
    }
    fn on_origin(&self, branch: &str) -> String {
        git(&self.0.join("origin.git"), &["rev-parse", branch])
    }
}

fn names(out: &str) -> Vec<String> {
    out.lines().skip(1).take_while(|l| !l.is_empty()).map(str::to_owned).collect()
}

const GENERATOR: &str = "scripts/gen-migrations-manifest.ts";
const MIGRATIONS: &str = "runtime/db/migrations";

/// The generator of the list: one line per migration, in order.
fn list(cwd: &str) -> bool {
    let mut found: Vec<String> = std::fs::read_dir(Path::new(cwd).join(MIGRATIONS)).unwrap().map(|f| f.unwrap().file_name().to_string_lossy().into_owned()).collect();
    found.sort();
    std::fs::write(Path::new(cwd).join(MIGRATIONS_MANIFEST), found.join("\n") + "\n").is_ok()
}

fn list_conflict() -> (Repo, String) {
    let repo = Repo::new(&[(GENERATOR, "// generator\n"), ("runtime/db/migrations/1-base.sql", "a"), (MIGRATIONS_MANIFEST, "1-base.sql\n")]);
    repo.git(&["switch", "-qc", "topics/m"]);
    commit(&repo.work(), "runtime/db/migrations/3-mine.sql", "c", "mine");
    let sha = commit(&repo.work(), MIGRATIONS_MANIFEST, "1-base.sql\n3-mine.sql\n", "list");
    repo.git(&["push", "-q", "origin", "topics/m"]);
    repo.git(&["switch", "-q", "main"]);
    commit(&repo.work(), "runtime/db/migrations/2-theirs.sql", "b", "theirs");
    repo.move_main(MIGRATIONS_MANIFEST, "1-base.sql\n2-theirs.sql\n", "list");
    (repo, sha)
}

#[test]
fn a_conflict_names_its_files_and_the_cards_that_changed_them() {
    let repo = Repo::new(&[("shared.txt", "base\n")]);
    let sha = repo.branch("topics/x", "shared.txt", "mine\n");
    let first = repo.move_main("shared.txt", "one\n", "Merge (card ABCDEF12)");
    let second = repo.move_main("shared.txt", "two\n", "by hand");
    repo.move_main("shared.txt", "three\n", "again, card/abcdef12");
    let at = repo.at();
    assert_eq!(probe_merge(&Signed, &names, &at, "origin/main", &sha), MergeProbe::Conflict(vec!["shared.txt".into()]));
    assert_eq!(probe_merge(&Signed, &names, &at, "origin/main", &first), MergeProbe::Clean);
    assert_eq!(probe_merge(&Signed, &names, &at, "origin/main", "nowhere"), MergeProbe::Unknown);
    let delivered = |of: &str| (of == second).then(|| ("12345678-0000".to_owned(), "The other card".to_owned()));
    let who = changed_by(&Signed, &at, "origin/main", &sha, &["shared.txt".into()], &delivered);
    let said: Vec<_> = who.iter().map(|w| (w.card.as_deref().unwrap_or(""), w.title.as_str())).collect();
    assert_eq!(said, [("abcdef12", "again, card/abcdef12"), ("12345678", "The other card")]);
}

/// @covers KANBAN-CONFLICT-REBASE-01
#[test]
fn under_an_unrelated_origin_the_local_main_is_the_base() {
    let repo = Repo::new(&[("shared.txt", "base\n")]);
    let conflicting = repo.branch("topics/x", "shared.txt", "mine\n");
    let clean = repo.branch("topics/y", "other.txt", "mine\n");
    repo.mirror_origin();
    commit(&repo.work(), "shared.txt", "theirs\n", "theirs");
    let at = repo.at();
    let base = main_ref_of(&Signed, &at);
    assert_eq!(probe_merge(&Signed, &names, &at, &base, &conflicting), MergeProbe::Conflict(vec!["shared.txt".into()]));
    assert_eq!(probe_merge(&Signed, &names, &at, &base, &clean), MergeProbe::Clean);
    assert_eq!(base, "main");
    // The door of a delivery from another machine, and what its author is told to do.
    let door = |branch: &str| conflict_refusal_for_branch(&Signed, &Text, &at, branch, None);
    let said = door("topics/x").expect("sent back");
    assert!(said.contains("- shared.txt") && said.contains("`git rebase main`") && !said.contains("git rebase origin/main"), "{said}");
    assert_eq!(door("topics/y"), None);
}

#[test]
fn a_related_origin_is_still_the_base_when_the_local_main_is_behind() {
    let repo = Repo::new(&[("shared.txt", "base\n")]);
    let sha = repo.branch("topics/x", "shared.txt", "mine\n");
    repo.move_main("shared.txt", "theirs\n", "theirs");
    repo.git(&["reset", "-q", "--hard", "HEAD~1"]);
    let at = repo.at();
    assert_eq!(main_ref_of(&Signed, &at), "origin/main");
    assert_eq!(probe_merge(&Signed, &names, &at, "origin/main", &sha), MergeProbe::Conflict(vec!["shared.txt".into()]));
    let said = conflict_refusal_for_branch(&Signed, &Text, &at, "topics/x", None).expect("sent back");
    assert!(said.contains("git rebase origin/main"), "{said}");
    // With no local main to compare, origin's it stays.
    repo.git(&["switch", "-q", "topics/x"]);
    repo.git(&["branch", "-qD", "main"]);
    assert_eq!(main_ref_of(&Signed, &at), "origin/main");
}

#[test]
fn the_migrations_list_is_cured_with_no_agent_and_published() {
    let (repo, sha) = list_conflict();
    let Refresh::Refreshed(head) = repo.refresh("topics/m", &sha, &list) else { panic!("not cured") };
    assert_eq!((repo.on_origin("topics/m"), repo.git(&["rev-parse", "topics/m"])), (head.clone(), head.clone()));
    repo.git(&["merge-base", "--is-ancestor", &sha, &head]);
    repo.git(&["merge-base", "--is-ancestor", "origin/main", &head]);
    assert_eq!(repo.git(&["show", &format!("{head}:{MIGRATIONS_MANIFEST}")]), "1-base.sql\n2-theirs.sql\n3-mine.sql");
    assert!(same_work(&Signed, &repo.at(), "origin/main", &sha, &head), "the list is nobody's work");
    assert_eq!(repo.refresh("topics/m", &head, &list), Refresh::Nothing);
    assert_eq!(std::fs::read_dir(repo.0.join("scratch")).unwrap().count(), 0, "no checkout is left behind");
}

/// A run cut between the push and the local branch leaves origin ahead: the next
/// round starts from what origin has.
#[test]
fn a_cure_cut_half_way_goes_on_from_origin() {
    let (repo, sha) = list_conflict();
    let Refresh::Refreshed(published) = repo.refresh("topics/m", &sha, &list) else { panic!("not cured") };
    repo.git(&["update-ref", "refs/heads/topics/m", &sha]);
    repo.move_main("later.txt", "later\n", "later");
    repo.git(&["fetch", "-q", "origin"]);
    let Refresh::Refreshed(head) = repo.refresh("topics/m", &sha, &list) else { panic!("not cured") };
    assert_eq!(repo.on_origin("topics/m"), head);
    repo.git(&["merge-base", "--is-ancestor", &published, &head]);
}

#[test]
fn a_cure_that_cannot_finish_publishes_nothing() {
    let repo = Repo::new(&[("a.txt", "a\n")]);
    let sha = repo.branch("topics/m", "mine.txt", "mine\n");
    repo.move_main("a.txt", "moved\n", "a");
    // Its checkout holds an unsaved edit of a file main changed.
    let tree = repo.0.join("tree");
    repo.git(&["worktree", "add", "-q", tree.to_str().unwrap(), "topics/m"]);
    std::fs::write(tree.join("a.txt"), "unsaved\n").unwrap();
    assert_eq!(repo.refresh("topics/m", &sha, &list), Refresh::Blocked);
    assert_eq!(repo.on_origin("topics/m"), sha);
    assert_eq!(std::fs::read_to_string(tree.join("a.txt")).unwrap(), "unsaved\n");

    let (repo, sha) = list_conflict();
    assert!(matches!(repo.refresh("topics/m", &sha, &|_| false), Refresh::Failed(_)));
    assert_eq!(repo.on_origin("topics/m"), sha);

    let repo = Repo::new(&[("shared.txt", "base\n")]);
    let sha = repo.branch("topics/x", "shared.txt", "mine\n");
    repo.move_main("shared.txt", "theirs\n", "theirs");
    assert_eq!(repo.refresh("topics/x", &sha, &list), Refresh::NeedsAuthor(vec!["shared.txt".into()]));
}

#[test]
fn what_a_person_pushed_is_taken_in_and_nothing_of_theirs_is_lost() {
    let repo = Repo::new(&[("a.txt", "a\n")]);
    let sha = repo.branch("topics/p", "mine.txt", "mine\n");
    let other = repo.0.join("other");
    git(&repo.0, &["clone", "-q", "-b", "topics/p", "origin.git", "other"]);
    let pushed = commit(&other, "fix.txt", "fix\n", "fix");
    git(&other, &["push", "-q", "origin", "topics/p"]);
    let sync = |delivered: &str| sync_branch_head(&Signed, &repo.at(), "topics/p", delivered);
    assert_eq!(sync(&sha), BranchHead::At(pushed.clone()));
    // A rebase from elsewhere replaces the delivered commit.
    git(&other, &["commit", "-q", "--amend", "-m", "rewritten"]);
    git(&other, &["push", "-q", "--force", "origin", "topics/p"]);
    let rewritten = git(&other, &["rev-parse", "HEAD"]);
    assert_eq!(sync(&sha), BranchHead::At(pushed.clone()), "the local branch is not on the delivered commit");
    assert_eq!(sync(&pushed), BranchHead::At(rewritten));
    assert_eq!(branch_head(&Signed, &repo.at(), "topics/none"), BranchHead::Unknown);
}

fn memory(rows: &[(&str, &str, Option<&str>, &str)]) -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch("CREATE TABLE card_holds (card_id TEXT); CREATE TABLE card_step_log (card_id TEXT, step TEXT, owner TEXT, actor TEXT, quote TEXT, at TEXT);").unwrap();
    for (step, quote, owner, at) in rows {
        db.execute("INSERT INTO card_step_log VALUES ('c', ?, ?, 'system', ?, ?)", topics_server_core::rusqlite::params![step, owner, quote, at]).unwrap();
    }
    db
}

#[test]
fn a_persons_word_restarts_the_rounds_and_takes_back_their_yes() {
    let db = memory(&[("conflict_round", "c1", Some("human"), "t1"), ("conflict_round", "c1", None, "t3")]);
    let said = |at: &str, origin: &str| json!([{ "author": "user", "kind": "comment", "origin": origin, "content": "wait", "createdAt": at }]).as_array().cloned().unwrap();
    assert_eq!(conflict_rounds(&db, "c", &[]).unwrap(), 2);
    assert_eq!(conflict_rounds(&db, "c", &said("t2", "interface")).unwrap(), 1);
    assert_eq!(conflict_rounds(&db, "c", &said("t2", "mcp")).unwrap(), 2, "an automation writing as the user is not a person");
    let status = |content: &str| vec![json!({ "author": "user", "kind": "status", "content": content, "createdAt": "t2" })];
    assert!(yes_withdrawn(&status("review→in_progress · not this"), "t1"));
    assert!(!yes_withdrawn(&status("review→done"), "t1") && !yes_withdrawn(&status("todo→in_progress"), "t1") && !yes_withdrawn(&status("review→todo"), "t3"));

    let db = memory(&[("conflict_round", "c1", Some("human"), "t1")]);
    assert_eq!(held_yes(&db, "c", "c1", &[], None).unwrap().as_deref(), Some("human"));
    assert_eq!(held_yes(&db, "c", "c2", &[], None).unwrap(), None);
    assert_eq!(held_yes(&db, "c", "c1", &said("t2", "interface"), None).unwrap(), None);
}

#[test]
fn the_ordered_branch_is_followed_and_the_old_one_is_no_stray_work() {
    let order = |from, to| ("conflict_branch", to, Some(from), "t");
    let db = memory(&[order("x", "x-r2"), order("x-r2", "x-r3"), order("x-r3", "x"), ("conflict_round", "abcdef1234", None, "t")]);
    assert_eq!(redone_branch(&db, "c", "x").unwrap(), "x-r3");
    assert_eq!(redone_branch(&db, "c", "other").unwrap(), "other");
    let tips = |b: &str| Some(if b == "x" { "abcdef1234".to_owned() } else { "fffffff000".to_owned() });
    assert_eq!(without_redone_branches(&db, "c", vec!["x".into(), "y".into()], &tips).unwrap(), ["y"]);
}
