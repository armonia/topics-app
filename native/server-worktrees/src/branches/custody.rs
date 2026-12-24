//! `server/services/branch-custody.ts`: no branch is deleted while its commits
//! exist nowhere else, and "cannot tell" never counts as clean.

use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;

use crate::api::{git, run_git, QUERY};
use crate::cleanup::{is_worktree_junk, real_dirt_paths};

pub const CUSTODY_REF_PREFIX: &str = "refs/topics/archive/custody/";

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "verdict", rename_all = "lowercase")]
pub enum BranchCustody {
    Merged,
    /// Commits of its own: saved under `reference` before the branch goes.
    Kept {
        #[serde(rename = "ref")]
        reference: String,
        sha: String,
    },
    Refuse { reason: String },
}

fn refuse(reason: String) -> BranchCustody {
    BranchCustody::Refuse { reason }
}

/// `YYYY-MM-DD` of a day counted from the epoch (proleptic Gregorian).
fn civil(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (yoe + era * 400 + i64::from(month <= 2), month, day)
}

pub fn custody_ref_name(branch: &str, unix_seconds: i64) -> String {
    let (year, month, day) = civil(unix_seconds.div_euclid(86_400));
    let of_day = unix_seconds.rem_euclid(86_400);
    format!(
        "{CUSTODY_REF_PREFIX}{branch}/{year:04}-{month:02}-{day:02}T{:02}{:02}{:02}Z",
        of_day / 3600,
        of_day / 60 % 60,
        of_day % 60
    )
}

fn resolve_base(repo: &Path, base_ref: &str) -> Option<String> {
    let base = base_ref.strip_prefix("refs/heads/").unwrap_or(base_ref);
    let base = base.strip_prefix("origin/").unwrap_or(base);
    [format!("refs/remotes/origin/{base}"), format!("refs/heads/{base}")].into_iter().find(|candidate| {
        let out = git(repo, &["rev-parse", "--verify", "--quiet", &format!("{candidate}^{{commit}}")]);
        out.ok() && !out.stdout.trim().is_empty()
    })
}

/// What has to be true before `git branch -D`.
pub fn guard_branch_delete(repo: &Path, branch: &str, base_ref: Option<&str>) -> BranchCustody {
    let head = git(repo, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{branch}^{{commit}}")]);
    let sha = head.stdout.trim().to_owned();
    let is_sha = (40..=64).contains(&sha.len()) && sha.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    if !head.ok() || !is_sha {
        return refuse(format!("testa del ramo {branch} illeggibile"));
    }
    let wanted = base_ref.filter(|b| !b.is_empty()).unwrap_or("main");
    let Some(base) = resolve_base(repo, wanted) else { return refuse(format!("base {wanted} introvabile")) };
    match git(repo, &["merge-base", "--is-ancestor", &sha, &base]).code {
        0 => return BranchCustody::Merged,
        1 => {}
        code => return refuse(format!("merge-base è uscito {code}")),
    }
    let cherry = git(repo, &["cherry", &base, &sha]);
    if !cherry.ok() {
        return refuse(format!("git cherry è uscito {}", cherry.code));
    }
    if cherry.stdout.lines().map(str::trim).filter(|l| !l.is_empty()).all(|l| l.starts_with('-')) {
        return BranchCustody::Merged;
    }
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64);
    let reference = custody_ref_name(branch, now);
    let updated = git(repo, &["update-ref", &reference, &sha]);
    if !updated.ok() {
        return refuse(format!("update-ref {reference} è uscito {}", updated.code));
    }
    let back = git(repo, &["rev-parse", "--verify", "--quiet", &reference]);
    if !back.ok() || back.stdout.trim() != sha {
        return refuse(format!("la ref {reference} non rilegge la testa"));
    }
    BranchCustody::Kept { reference, sha }
}

/// Does the checkout hold work no commit has? `None` when git cannot tell. With a
/// `fallback` (repository, branch) a checkout git no longer knows is compared to
/// its branch through a throwaway index.
pub fn worktree_has_uncommitted(path: &Path, fallback: Option<(&Path, &str)>) -> Option<bool> {
    let status = git(path, &["status", "--porcelain"]);
    if status.ok() {
        return Some(!real_dirt_paths(&status.stdout).is_empty());
    }
    let (repo, branch) = fallback.filter(|(_, branch)| !branch.is_empty())?;
    dirty_against_branch(path, repo, branch)
}

/// A folder of our own under the temporary directory, removed when dropped.
struct Scratch(std::path::PathBuf);

impl Scratch {
    fn new() -> Option<Scratch> {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_nanos());
        let name = format!("custody-idx-{}-{nanos}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed));
        let dir = std::env::temp_dir().join(name);
        std::fs::create_dir(&dir).ok()?;
        Some(Scratch(dir))
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn dirty_against_branch(path: &Path, repo: &Path, branch: &str) -> Option<bool> {
    let common = git(repo, &["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    if !common.ok() {
        return None;
    }
    let scratch = Scratch::new()?;
    let env = vec![("GIT_INDEX_FILE".to_owned(), scratch.0.join("index").to_string_lossy().into_owned())];
    let git_dir = common.stdout.trim();
    let work_tree = path.to_string_lossy();
    let at = |args: &[&str]| {
        let mut argv = vec!["--git-dir", git_dir, "--work-tree", &work_tree];
        argv.extend_from_slice(args);
        run_git(repo, &argv, env.clone(), QUERY)
    };
    if !at(&["read-tree", &format!("refs/heads/{branch}")]).ok() {
        return None;
    }
    at(&["update-index", "-q", "--refresh"]);
    match at(&["diff-files", "--quiet"]).code {
        1 => return Some(true),
        0 => {}
        _ => return None,
    }
    let untracked = at(&["ls-files", "--others", "--exclude-standard"]);
    if !untracked.ok() {
        return None;
    }
    Some(untracked.stdout.split('\n').any(|p| !p.is_empty() && !is_worktree_junk(p)))
}
