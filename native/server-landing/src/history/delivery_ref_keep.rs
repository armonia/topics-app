//! The ref that keeps a delivery commit alive after its branch is deleted, and
//! its expiry. Nothing here may refuse a delivery. Whatever cannot be dated is
//! kept: dropping is irreversible, keeping costs 41 bytes.

use super::text::{is_hex, lines, parse_date, trim, words};
use super::Git;

pub const DELIVERY_REF_PREFIX: &str = "refs/consegne"; // allow-italian: the ref name
/// `gc.pruneExpire` of the repo. `0` = never expire.
pub const DELIVERY_REF_RETENTION_DAYS: i64 = 90;

/// `None`: not a safe ref name, so no ref.
pub fn delivery_ref_name(task_id: &str) -> Option<String> {
    let safe = task_id.len() <= 128
        && task_id.starts_with(|c: char| c.is_ascii_alphanumeric())
        && task_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        && !task_id.contains("..")
        && !task_id.ends_with(".lock")
        && !task_id.ends_with('.');
    safe.then(|| format!("{DELIVERY_REF_PREFIX}/{task_id}"))
}

pub fn task_id_of_delivery_ref(name: &str) -> Option<&str> {
    let id = name.strip_prefix(DELIVERY_REF_PREFIX)?.strip_prefix('/')?;
    (!id.is_empty() && !id.contains('/')).then_some(id)
}

/// Plants the ref. `false`: it could not, and the delivery goes on regardless.
pub fn keep_delivery_commit(git: Git<'_>, repo: &str, task_id: &str, commit: &str) -> bool {
    let Some(name) = delivery_ref_name(task_id) else {
        return false;
    };
    if !is_hex(commit, 4..=40) {
        return false;
    }
    // `update-ref` would pin a tag or a tree just as happily.
    let kind = git.run(repo, &["cat-file", "-t", commit]);
    if kind.code != 0 || trim(&kind.stdout) != "commit" {
        return false;
    }
    let full = git.run(
        repo,
        &["rev-parse", "--verify", &format!("{commit}^{{commit}}")],
    );
    let sha = if full.code == 0 {
        trim(&full.stdout)
    } else {
        commit
    };
    git.run(repo, &["update-ref", &name, sha]).code == 0
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct KeptDelivery {
    pub task_id: String,
    pub name: String,
    pub commit: String,
}

/// `None`: git could not say.
pub fn list_kept_deliveries(git: Git<'_>, repo: &str) -> Option<Vec<KeptDelivery>> {
    let out = git.run(
        repo,
        &[
            "for-each-ref",
            "--format=%(refname) %(objectname)",
            &format!("{DELIVERY_REF_PREFIX}/"),
        ],
    );
    if out.code != 0 {
        return None;
    }
    let kept = lines(&out.stdout).filter_map(|line| {
        let mut words = words(line);
        let (name, commit) = (words.next()?, words.next()?);
        Some(KeptDelivery {
            task_id: task_id_of_delivery_ref(name)?.into(),
            name: name.into(),
            commit: commit.into(),
        })
    });
    Some(kept.collect())
}

/// What the board knows of a card. `status: None` = no such card here.
#[derive(Clone, Debug, Default)]
pub struct DeliveryRefLife {
    pub status: Option<String>,
    pub completed_at: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DropReason {
    Open,
    /// The ref may belong to a board this database does not hold.
    Unknown,
    Undated,
    Kept,
    Expired,
    Forever,
}

/// Only `Expired` drops the ref.
pub fn decide_delivery_ref_drop(
    life: &DeliveryRefLife,
    now_ms: i64,
    retention_days: i64,
) -> DropReason {
    if retention_days <= 0 {
        return DropReason::Forever;
    }
    match life.status.as_deref() {
        None => return DropReason::Unknown,
        Some("done") => {}
        Some(_) => return DropReason::Open,
    }
    match life.completed_at.as_deref().and_then(parse_date) {
        None => DropReason::Undated,
        Some(closed) if now_ms - closed > retention_days * 86_400_000 => DropReason::Expired,
        Some(_) => DropReason::Kept,
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PruneSummary {
    pub kept: usize,
    pub dropped: Vec<String>,
}

/// One pass over a repository. `None`: the refs could not be read, nothing was touched.
pub fn prune_delivery_refs(
    git: Git<'_>,
    repo: &str,
    life_of: &dyn Fn(&str) -> DeliveryRefLife,
    now_ms: i64,
    retention_days: i64,
) -> Option<PruneSummary> {
    let mut summary = PruneSummary::default();
    if retention_days <= 0 {
        return Some(summary);
    }
    for kept in list_kept_deliveries(git, repo)? {
        let expired = decide_delivery_ref_drop(&life_of(&kept.task_id), now_ms, retention_days)
            == DropReason::Expired;
        // The sha guards a ref that moved between the read and the write.
        if expired
            && git
                .run(repo, &["update-ref", "-d", &kept.name, &kept.commit])
                .code
                == 0
        {
            summary.dropped.push(kept.task_id);
        } else {
            summary.kept += 1;
        }
    }
    Some(summary)
}

#[cfg(test)]
mod tests {
    use super::super::fakes::Repo;
    use super::*;
    use crate::testing::LocalRunner;

    fn life(status: Option<&str>, completed_at: Option<&str>) -> DeliveryRefLife {
        DeliveryRefLife {
            status: status.map(Into::into),
            completed_at: completed_at.map(Into::into),
        }
    }

    #[test]
    fn names_that_escape_the_namespace_are_refused() {
        assert!(delivery_ref_name("5837be63-aaaa").is_some());
        for bad in [
            "",
            "-x",
            "a..b",
            "a.lock",
            "a.",
            "a/b",
            "a b",
            &"x".repeat(129),
        ] {
            assert_eq!(delivery_ref_name(bad), None, "{bad}");
        }
        assert_eq!(
            task_id_of_delivery_ref(&format!("{DELIVERY_REF_PREFIX}/a")),
            Some("a")
        );
        assert_eq!(
            task_id_of_delivery_ref(&format!("{DELIVERY_REF_PREFIX}/a/b")),
            None
        );
        assert_eq!(task_id_of_delivery_ref("refs/heads/a"), None);
    }

    #[test]
    fn only_a_dated_closed_and_old_card_is_dropped() {
        let now = 1_000 * 86_400_000;
        let old = Some("1970-01-02T00:00:00.000Z");
        assert_eq!(
            decide_delivery_ref_drop(&life(Some("done"), old), now, 90),
            DropReason::Expired
        );
        assert_eq!(
            decide_delivery_ref_drop(&life(Some("done"), old), now, 0),
            DropReason::Forever
        );
        assert_eq!(
            decide_delivery_ref_drop(&life(Some("done"), old), 91 * 86_400_000, 90),
            DropReason::Kept
        );
        assert_eq!(
            decide_delivery_ref_drop(&life(Some("review"), old), now, 90),
            DropReason::Open
        );
        assert_eq!(
            decide_delivery_ref_drop(&life(None, old), now, 90),
            DropReason::Unknown
        );
        for undated in [None, Some(""), Some("soon")] {
            assert_eq!(
                decide_delivery_ref_drop(&life(Some("done"), undated), now, 90),
                DropReason::Undated
            );
        }
    }

    #[test]
    fn the_commit_outlives_its_branch_until_the_card_expires() {
        let repo = Repo::new("keep");
        let git = Git::query(&LocalRunner);
        repo.git(&["switch", "-qc", "topics/x"]);
        repo.commit("a", "1", "work");
        let sha = repo.git(&["rev-parse", "HEAD"]);
        assert!(keep_delivery_commit(git, repo.path(), "card1", &sha[..9]));
        assert!(!keep_delivery_commit(
            git,
            repo.path(),
            "tree",
            &repo.git(&["rev-parse", "HEAD^{tree}"])
        ));
        repo.git(&["switch", "-q", "main"]);
        repo.git(&["branch", "-qD", "topics/x"]);
        repo.git(&["reflog", "expire", "--expire=now", "--all"]);
        repo.git(&["gc", "-q", "--prune=now"]);
        assert_eq!(repo.git(&["cat-file", "-t", &sha]), "commit");
        let done = |_: &str| life(Some("done"), Some("2020-01-01T00:00:00Z"));
        let got = prune_delivery_refs(git, repo.path(), &done, 1_767_323_045_007, 90).unwrap();
        assert_eq!(
            got,
            PruneSummary {
                kept: 0,
                dropped: vec!["card1".into()]
            }
        );
        assert_eq!(list_kept_deliveries(git, repo.path()), Some(vec![]));
        assert_eq!(prune_delivery_refs(git, "/nowhere", &done, 0, 90), None);
    }
}
