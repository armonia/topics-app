//! "Nothing to land" by content: every file the delivery brings is identical on
//! main. The proof recorded is a main commit. Any doubt answers `None`.

use super::text::{head, is_full_sha, trim};
use super::Git;
use crate::ports::history::RepoReads;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OnMainProof {
    pub commit: String,
    pub repo_path: String,
}

/// The newest main commit naming the card, else the head of main.
fn main_proof_commit(git: Git<'_>, repo: &str, task_id: &str, main_ref: &str) -> Option<String> {
    let sha_of = |args: &[&str]| {
        let out = git.run(repo, args);
        (out.code == 0)
            .then(|| trim(&out.stdout).to_owned())
            .filter(|sha| is_full_sha(sha))
    };
    let id = head(task_id, 8);
    let named = if super::text::length(id) >= 8 {
        sha_of(&[
            "log",
            "-1",
            "--format=%H",
            "-i",
            "-F",
            &format!("--grep={id}"),
            main_ref,
        ])
    } else {
        None
    };
    named.or_else(|| {
        sha_of(&[
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("{main_ref}^{{commit}}"),
        ])
    })
}

pub fn content_proof(
    git: Git<'_>,
    repos: &dyn RepoReads,
    repo: &str,
    sha: &str,
    main_ref: &str,
    task_id: &str,
) -> Option<OnMainProof> {
    if !repos.branch_content_is_on_main(repo, sha, main_ref) {
        return None;
    }
    main_proof_commit(git, repo, task_id, main_ref).map(|commit| OnMainProof {
        commit,
        repo_path: repo.into(),
    })
}

#[cfg(test)]
mod tests {
    use super::super::fakes::{Repo, Repos};
    use super::*;
    use crate::testing::LocalRunner;

    #[test]
    fn the_proof_is_the_commit_naming_the_card_else_the_head_and_never_without_the_content() {
        let repo = Repo::new("proof");
        repo.git(&["switch", "-qc", "topics/x"]);
        repo.commit("a", "one", "work");
        repo.git(&["switch", "-q", "main"]);
        let ask = |id: &str| {
            content_proof(
                Git::query(&LocalRunner),
                &Repos,
                repo.path(),
                "topics/x",
                "main",
                id,
            )
            .map(|p| p.commit)
        };
        assert_eq!(ask("abcdef12-3"), None);
        repo.commit("a", "one", "squash (card ABCDEF12)");
        let squash = repo.git(&["rev-parse", "HEAD"]);
        repo.commit("later", "x", "later");
        assert_eq!(ask("abcdef12-3"), Some(squash));
        let tip = repo.git(&["rev-parse", "HEAD"]);
        assert_eq!(
            (ask("99999999"), ask("abc")),
            (Some(tip.clone()), Some(tip))
        );
    }
}
