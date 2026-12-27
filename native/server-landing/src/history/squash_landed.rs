//! Is a delivery that looks outside main there under another commit: a squash
//! whose message names the card or the branch, or the same patch landed under
//! another card's name. It only retires an accusation, never makes one.

use std::collections::HashSet;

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

pub fn squash_landed_on_main(
    git: Git<'_>,
    text: &dyn LandText,
    repo: &str,
    input: &SquashLanded<'_>,
    main_ref: &str,
) -> bool {
    let own: Vec<&str> = input
        .own_commits
        .iter()
        .map(|c| trim(c))
        .filter(|c| !c.is_empty())
        .collect();
    if own.is_empty() {
        return false;
    }
    // Whole history, not a window: the subject naming the card falls out of any fixed one.
    let tag = text.card_tag(input.task_id);
    let branch = input.branch.map(trim).filter(|b| !b.is_empty());
    for needle in std::iter::once(tag.as_str()).chain(branch) {
        let hit = git.run(
            repo,
            &[
                "log",
                main_ref,
                "-n",
                "1",
                "-F",
                "--grep",
                needle,
                "--format=%H",
            ],
        );
        if hit.code == 0 && !trim(&hit.stdout).is_empty() {
            return true;
        }
    }

    let mut files: Vec<String> = Vec::new();
    for commit in &own {
        let out = git.run(
            repo,
            &["show", "--format=", "--name-only", "--no-color", commit],
        );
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
    let since = git.run(
        repo,
        &with_files(
            &["log", main_ref, "-n", PATCH_WINDOW, "--format=%H", "--"],
            &files,
        ),
    );
    if since.code != 0 {
        return false;
    }
    let fingerprint = |commit: &str| {
        let out = git.run(
            repo,
            &["show", "--format=", "--no-color", "--no-ext-diff", commit],
        );
        (out.code == 0)
            .then(|| normalize_patch(&out.stdout))
            .flatten()
    };
    let on_main: HashSet<String> = lines(&since.stdout).filter_map(fingerprint).collect();
    // EVERY own commit must find its match: a card still owes the part it wrote itself.
    !on_main.is_empty()
        && own
            .iter()
            .all(|c| fingerprint(c).is_some_and(|f| on_main.contains(&f)))
}

#[cfg(test)]
mod tests {
    use super::super::fakes::{Repo, Text};
    use super::*;
    use crate::testing::LocalRunner;

    fn landed(repo: &Repo, own: &[String]) -> bool {
        let input = SquashLanded {
            task_id: "abcdef12-3",
            branch: Some("topics/x"),
            own_commits: own,
        };
        squash_landed_on_main(Git::query(&LocalRunner), &Text, repo.path(), &input, "main")
    }

    #[test]
    fn a_message_or_every_patch_retires_the_debt_and_part_of_it_does_not() {
        let repo = Repo::new("squash");
        repo.git(&["switch", "-qc", "topics/x"]);
        repo.commit("a", "one", "first");
        repo.commit("b", "two", "second");
        let own: Vec<String> = repo
            .git(&["rev-list", "main..HEAD"])
            .lines()
            .map(Into::into)
            .collect();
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
}
