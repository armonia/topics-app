//! Is a delivery that looks outside main there under another commit: a squash
//! whose message names the card or the branch, or the same patch landed under
//! another card's name. It only retires an accusation, never makes one.

use std::cell::RefCell;
use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};

use super::text::{lines, trim};
use super::{with_files, Git};
use crate::auto_merge::normalize_patch;
use crate::ports::history::LandText;

/// Commits of main compared by patch on the files the card touched.
const PATCH_WINDOW: &str = "60";

pub struct SquashLanded<'a> {
    pub task_id: &'a str,
    pub branch: Option<&'a str>,
    /// The card's own commits, or the delivery commit alone once the branch is gone.
    pub own_commits: &'a [String],
}

/// The patches already read, by commit. The patch itself can be megabytes: two hashes of
/// it are kept, a hundred and twenty-eight bits.
#[derive(Default)]
pub struct Prints(RefCell<HashMap<String, Option<(u64, u64)>>>);

fn print_of(patch: &str) -> (u64, u64) {
    let hash = |salt: u8| {
        let mut hasher = DefaultHasher::new();
        (salt, patch).hash(&mut hasher);
        hasher.finish()
    };
    (hash(0), hash(1))
}

pub fn squash_landed_on_main(git: Git<'_>, text: &dyn LandText, repo: &str, input: &SquashLanded<'_>, main_ref: &str) -> bool {
    squash_landed_with(git, text, repo, input, main_ref, &Prints::default())
}

/// [`squash_landed_on_main`] for many cards of one pass.
pub fn squash_landed_with(git: Git<'_>, text: &dyn LandText, repo: &str, input: &SquashLanded<'_>, main_ref: &str, prints: &Prints) -> bool {
    let own: Vec<&str> = input.own_commits.iter().map(|c| trim(c)).filter(|c| !c.is_empty()).collect();
    if own.is_empty() {
        return false;
    }
    // Whole history, not a window: the subject naming the card falls out of any fixed one.
    let tag = text.card_tag(input.task_id);
    let branch = input.branch.map(trim).filter(|b| !b.is_empty());
    for needle in std::iter::once(tag.as_str()).chain(branch) {
        let hit = git.run(repo, &["log", main_ref, "-n", "1", "-F", "--grep", needle, "--format=%H"]);
        if hit.code == 0 && !trim(&hit.stdout).is_empty() {
            return true;
        }
    }

    let mut files: Vec<String> = Vec::new();
    for commit in &own {
        let out = git.run(repo, &["show", "--format=", "--name-only", "--no-color", commit]);
        if out.code == 0 {
            for file in lines(&out.stdout) {
                if !files.iter().any(|f| f == file) {
                    files.push(file.to_owned());
                }
            }
        }
    }
    if files.is_empty() {
        return false;
    }
    let since = git.run(repo, &with_files(&["log", main_ref, "-n", PATCH_WINDOW, "--format=%H", "--"], &files));
    if since.code != 0 {
        return false;
    }
    let fingerprint = |commit: &str| {
        if let Some(known) = prints.0.borrow().get(commit) {
            return *known;
        }
        let out = git.run(repo, &["show", "--format=", "--no-color", "--no-ext-diff", commit]);
        // A git that did not answer is asked again by the next card.
        if out.code != 0 {
            return None;
        }
        let print = normalize_patch(&out.stdout).map(|patch| print_of(&patch));
        prints.0.borrow_mut().insert(commit.to_owned(), print);
        print
    };
    let on_main: HashSet<(u64, u64)> = lines(&since.stdout).filter_map(fingerprint).collect();
    // EVERY own commit must find its match: a card still owes the part it wrote itself.
    !on_main.is_empty() && own.iter().all(|c| fingerprint(c).is_some_and(|f| on_main.contains(&f)))
}

#[cfg(test)]
mod tests {
    use super::super::fakes::{Repo, Text};
    use super::*;
    use crate::testing::LocalRunner;

    fn landed(repo: &Repo, own: &[String]) -> bool {
        let input = SquashLanded { task_id: "abcdef12-3", branch: Some("topics/x"), own_commits: own };
        squash_landed_on_main(Git::query(&LocalRunner), &Text, repo.path(), &input, "main")
    }

    #[test]
    fn a_message_or_every_patch_retires_the_debt_and_part_of_it_does_not() {
        let repo = Repo::new("squash");
        repo.git(&["switch", "-qc", "topics/x"]);
        repo.commit("a", "one", "first");
        repo.commit("b", "two", "second");
        let own: Vec<String> = repo.git(&["rev-list", "main..HEAD"]).lines().map(Into::into).collect();
        repo.git(&["switch", "-q", "main"]);
        assert!(!landed(&repo, &own) && !landed(&repo, &[]));
        repo.commit("a", "one", "somebody else, same patch");
        assert!(!landed(&repo, &own));
        repo.commit("b", "two", "the other half");
        assert!(landed(&repo, &own));
        let other = Repo::new("squash-tag");
        let sha = other.git(&["rev-parse", "HEAD"]);
        other.commit("z", "z", "unrelated (card abcdef12)");
        assert!(landed(&other, &[sha]));
    }

    struct Counted(std::sync::Mutex<usize>);

    impl crate::ports::Runner for Counted {
        fn run(&self, command: &crate::ports::Command<'_>) -> crate::ports::Output {
            if command.argv.contains(&"--no-ext-diff") {
                *self.0.lock().unwrap() += 1;
            }
            LocalRunner.run(command)
        }
    }

    /// @covers PERF-ROUNDS-02
    #[test]
    fn a_commit_of_main_is_read_once_for_all_the_cards_of_a_pass() {
        let repo = Repo::new("squash-prints");
        for n in 0..4 {
            repo.commit("a", &format!("{n}\n"), "main goes on");
        }
        repo.git(&["switch", "-qc", "topics/x"]);
        repo.commit("a", "work\n", "work");
        let own = [repo.git(&["rev-parse", "HEAD"])];
        let (runner, prints) = (Counted(Default::default()), Prints::default());
        let ask = || {
            let input = SquashLanded { task_id: "abcdef12-3", branch: Some("topics/x"), own_commits: &own };
            assert!(!squash_landed_with(Git::query(&runner), &Text, repo.path(), &input, "main", &prints));
            *runner.0.lock().unwrap()
        };
        let first = ask();
        assert_eq!((first, ask()), (5, 5));
    }
}
