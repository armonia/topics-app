//! `server/services/merged-pr-index.ts`: every merged pull request of a repository
//! by head branch, read in bulk. The first read walks every page, the later ones
//! stop at the first pull request already seen.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Mutex, PoisonError};

use super::support::head_of;
use super::MergedPull;
use crate::api::GitResult;

/// Newest first per branch.
pub type MergedPullsByBranch = HashMap<String, Vec<MergedPull>>;

const PAGE_SIZE: usize = 100;
/// A listing that never ends is not trusted.
const MAX_PAGES: usize = 500;
const ROW: &str = "[.number, .updated_at, .merged_at, .merge_commit_sha, .head.ref, .head.sha, .head.repo.full_name, .base.ref, .base.repo.default_branch]";

#[derive(Clone, Default)]
struct Cached {
    /// Newest `updated_at` read, as GitHub wrote it: its clock, not ours.
    seen_up_to: String,
    by_number: BTreeMap<u64, (String, MergedPull)>,
}

#[derive(Default)]
pub struct MergedPrIndex {
    cache: Mutex<HashMap<String, Cached>>,
}

impl MergedPrIndex {
    /// `slug` is owner/name; `gh` runs the CLI with these arguments.
    pub fn read(&self, slug: &str, gh: &dyn Fn(&[&str]) -> GitResult) -> Result<MergedPullsByBranch, String> {
        let cache = || self.cache.lock().unwrap_or_else(PoisonError::into_inner);
        let before = cache().get(slug).cloned();
        let mut now = before.clone().unwrap_or_default();
        for page in 1.. {
            if page > MAX_PAGES {
                return Err(format!("more than {MAX_PAGES} pages of closed pull requests"));
            }
            let path = format!("repos/{slug}/pulls?state=closed&sort=updated&direction=desc&per_page={PAGE_SIZE}&page={page}");
            let out = gh(&["gh", "api", &path, "--jq", &format!(".[] | {ROW} | @tsv")]);
            // A partial listing is dropped whole: what was cached before stays as it was.
            if !out.ok() {
                let why = if out.stderr.is_empty() { &out.stdout } else { &out.stderr };
                return Err(format!("gh api {path} exited {}: {}", out.code, head_of(why.trim(), 400)));
            }
            let mut rows = 0;
            let mut reached_seen = false;
            for line in out.stdout.split('\n').filter(|l| !l.is_empty()) {
                rows += 1;
                let unreadable = || format!("gh api {path}: unreadable row");
                let fields: Vec<&str> = line.split('\t').collect();
                let [number, updated_at, merged_at, merge_commit, branch, head_sha, head_repo, base, main, ..] = fields[..] else {
                    return Err(unreadable());
                };
                let number: u64 = number.parse().map_err(|_| unreadable())?;
                if updated_at.is_empty() {
                    return Err(unreadable());
                }
                reached_seen |= before.as_ref().is_some_and(|b| updated_at < b.seen_up_to.as_str());
                if updated_at > now.seen_up_to.as_str() {
                    now.seen_up_to = updated_at.to_owned();
                }
                // A fork's branch is not ours, even under the same name.
                if merged_at.is_empty() || merge_commit.is_empty() || branch.is_empty() || head_repo != slug {
                    continue;
                }
                let pull = MergedPull {
                    number,
                    merge_commit: Some(merge_commit.to_owned()),
                    head_ref_oid: (!head_sha.is_empty()).then(|| head_sha.to_owned()),
                    into_default: !base.is_empty() && base == main,
                };
                now.by_number.insert(number, (branch.to_owned(), pull));
            }
            if reached_seen || rows < PAGE_SIZE {
                break;
            }
        }
        let mut by_branch = MergedPullsByBranch::new();
        for (branch, pull) in now.by_number.values().rev() {
            by_branch.entry(branch.clone()).or_default().push(pull.clone());
        }
        cache().insert(slug.to_owned(), now);
        Ok(by_branch)
    }
}
