//! Undoes the realign merge when the land does not go on. The merge may sit in
//! the agent's live worktree, where work can have started meanwhile: that is
//! never thrown away.

use std::path::Path;

use super::text::{tail, trim};
use super::Git;

pub struct LandMerge<'a> {
    pub cwd: &'a str,
    pub branch: &'a str,
    pub default_branch: &'a str,
    /// The branch head the merge started from.
    pub before: &'a str,
    /// `false`: a throwaway worktree of the land, where nobody else writes.
    pub live: bool,
}

/// `None`: the branch is back at `before`; otherwise why the merge was left there.
pub fn undo_land_merge(git: Git<'_>, merge: &LandMerge<'_>) -> Option<String> {
    let ask = |args: &[&str]| {
        let out = git.run(merge.cwd, args);
        let why = if out.stderr.is_empty() {
            &out.stdout
        } else {
            &out.stderr
        };
        (
            out.code == 0,
            trim(&out.stdout).to_owned(),
            trim(why).to_owned(),
        )
    };
    if !merge.live {
        ask(&["reset", "--hard", merge.before]);
        return None;
    }
    for dir in ["rebase-merge", "rebase-apply"] {
        let (ok, path, _) = ask(&["rev-parse", "--git-path", dir]);
        if !ok || Path::new(merge.cwd).join(path).exists() {
            return Some("nel worktree c'è una rebase in corso".into()); // allow-italian: shown on the card
        }
    }
    if ask(&["symbolic-ref", "-q", "HEAD"]).1 != format!("refs/heads/{}", merge.branch) {
        return Some(format!("il worktree non è più sul ramo '{}'", merge.branch));
        // allow-italian: shown on the card
    }
    // HEAD is still the land's: a merge of main on top of `before`, or a commit
    // of main itself when the merge was a fast-forward.
    let line = ask(&["rev-list", "--parents", "-n", "1", "HEAD"]).1;
    let mut shas = line.split(' ');
    let (head, first, second) = (
        shas.next().unwrap_or(""),
        shas.next(),
        shas.next().filter(|s| !s.is_empty()),
    );
    let on_main = |sha: &str| ask(&["merge-base", "--is-ancestor", sha, merge.default_branch]).0;
    let ours = head == merge.before
        || (first == Some(merge.before) && second.is_some_and(on_main))
        || on_main(head);
    if !ours {
        return Some("dopo la fusione sul ramo sono arrivati altri commit".into());
        // allow-italian: shown on the card
    }
    // `--keep`, not `--hard`: git refuses when it cannot keep an uncommitted edit.
    let (ok, _, why) = ask(&["reset", "--keep", merge.before]);
    (!ok).then(|| {
        format!(
            "git non può annullarla senza perdere modifiche non committate ({})",
            tail(&why, 200)
        )
    }) // allow-italian: shown on the card
}

#[cfg(test)]
mod tests {
    use super::super::fakes::Repo;
    use super::*;
    use crate::testing::LocalRunner;

    /// A card branch with main merged into it; returns the head before the merge.
    fn merged(name: &str) -> (Repo, String) {
        let repo = Repo::new(name);
        repo.git(&["switch", "-qc", "topics/x"]);
        repo.commit("card", "1", "card");
        let before = repo.git(&["rev-parse", "HEAD"]);
        repo.git(&["switch", "-q", "main"]);
        repo.commit("shared", "main", "main moves");
        repo.git(&["switch", "-q", "topics/x"]);
        repo.git(&["merge", "-q", "--no-edit", "main"]);
        (repo, before)
    }

    fn undo(repo: &Repo, before: &str, live: bool) -> Option<String> {
        let merge = LandMerge {
            cwd: repo.path(),
            branch: "topics/x",
            default_branch: "main",
            before,
            live,
        };
        undo_land_merge(Git::land(&LocalRunner), &merge)
    }

    #[test]
    fn a_live_worktree_goes_back_and_keeps_its_uncommitted_edit() {
        let (repo, before) = merged("undo-ok");
        repo.write("card", "edited");
        assert_eq!(undo(&repo, &before, true), None);
        assert_eq!(
            (repo.git(&["rev-parse", "HEAD"]), repo.read("card")),
            (before, "edited".into())
        );
    }

    #[test]
    fn work_that_arrived_meanwhile_is_left_alone() {
        let (repo, before) = merged("undo-later");
        repo.commit("later", "1", "agent commit");
        let tip = repo.git(&["rev-parse", "HEAD"]);
        assert!(undo(&repo, &before, true).unwrap().contains("altri commit")); // allow-italian: the answer under test
        assert_eq!(repo.git(&["rev-parse", "HEAD"]), tip);
        repo.git(&["switch", "-q", "main"]);
        assert!(undo(&repo, &before, true).unwrap().contains("topics/x"));
        std::fs::create_dir(repo.dir.join(".git/rebase-merge")).unwrap();
        assert!(undo(&repo, &before, true).unwrap().contains("rebase"));
    }

    #[test]
    fn an_edit_the_reset_would_lose_stops_it() {
        let (repo, before) = merged("undo-edit");
        repo.write("shared", "mine");
        let tip = repo.git(&["rev-parse", "HEAD"]);
        assert!(undo(&repo, &before, true)
            .unwrap()
            .starts_with("git non può")); // allow-italian: the answer under test
        assert_eq!(
            (repo.git(&["rev-parse", "HEAD"]), repo.read("shared")),
            (tip, "mine".into())
        );
        assert_eq!(undo(&repo, &before, false), None);
        assert_eq!(repo.git(&["rev-parse", "HEAD"]), before);
    }
}
