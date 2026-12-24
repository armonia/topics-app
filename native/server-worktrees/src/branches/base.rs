//! `server/services/integration-branch.ts`, `worktree-base-ref.ts` and the names of
//! `branch-on-origin.ts`: which branch a card is born from and lands on.

use std::path::Path;

use crate::api::git;

/// `carriedBranch`: the branch a card's next run starts from, its live delivery
/// branch or the one it had before going back to the queue. `skip`: branches known
/// to exist nowhere.
pub fn carried_branch(delivery: Option<&str>, prior: Option<&str>, skip: &[&str]) -> Option<String> {
    [delivery, prior].into_iter().flatten().map(str::trim).find(|name| !name.is_empty() && !skip.contains(name)).map(str::to_owned)
}

/// A name that may become a git argument.
pub fn is_plain_branch_name(name: &str) -> bool {
    let word = |b: u8| b.is_ascii_alphanumeric() || b == b'.' || b == b'_';
    (1..=200).contains(&name.len())
        && name.bytes().enumerate().all(|(at, b)| word(b) || (at > 0 && (b == b'/' || b == b'-')))
        && !name.contains("..")
        && !name.ends_with('/')
        && !name.ends_with(".lock")
}

/// `integrationBranch`: `topics.mainBranch`, then what `origin/HEAD` points at, then `main`.
pub fn integration_branch(repo: &Path) -> String {
    let read = |args: &[&str]| {
        let out = git(repo, args);
        if out.ok() { out.stdout.trim().to_owned() } else { String::new() }
    };
    let configured = read(&["config", "--get", "topics.mainBranch"]);
    if !configured.is_empty() {
        return configured;
    }
    let head = read(&["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"]);
    head.strip_prefix("origin/").filter(|name| !name.is_empty()).unwrap_or("main").to_owned()
}

#[derive(Debug, Clone, PartialEq)]
pub struct RemoteBase {
    /// `origin/<branch>`, `None` when there is not even a cached copy.
    pub reference: Option<String>,
    /// Empty when the fetch worked.
    pub fetch_error: String,
}

pub fn fetch_remote_base(repo: &Path, branch: &str) -> RemoteBase {
    let fetched = git(repo, &["fetch", "--no-tags", "origin", branch]);
    let reference = format!("origin/{branch}");
    let have = git(repo, &["rev-parse", "--verify", "--quiet", &format!("refs/remotes/{reference}")]);
    let fetch_error = if fetched.ok() {
        String::new()
    } else {
        let why: Vec<char> = fetched.stderr.trim().chars().collect();
        let tail: String = why[why.len().saturating_sub(120)..].iter().collect();
        if tail.is_empty() { "fetch fallito".to_owned() } else { tail }
    };
    RemoteBase { reference: have.ok().then_some(reference), fetch_error }
}

/// What a land measures a branch against.
#[derive(Debug, Clone, PartialEq)]
pub struct LandingBase {
    pub reference: String,
    /// The fetch failed and `reference` is the cached copy: a land must not judge a
    /// branch against it.
    pub stale: bool,
    pub fetch_error: String,
}

/// `resolveLandingBaseFresh`: `origin/<main>` just fetched, or the local main when there
/// is no remote copy or the two share no history (a rewritten mirror).
pub fn resolve_landing_base_fresh(repo: &Path, main_branch: &str) -> LandingBase {
    let RemoteBase { reference, fetch_error } = fetch_remote_base(repo, main_branch);
    let local = |fetch_error| LandingBase { reference: main_branch.to_owned(), stale: false, fetch_error };
    let Some(reference) = reference else { return local(fetch_error) };
    // Exit 1 only: any other failure keeps the remote.
    if git(repo, &["merge-base", &reference, main_branch]).code == 1 {
        return local(fetch_error);
    }
    LandingBase { reference, stale: !fetch_error.is_empty(), fetch_error }
}

pub fn resolve_landing_base(repo: &Path, main_branch: &str) -> String {
    resolve_landing_base_fresh(repo, main_branch).reference
}

#[derive(Debug, Clone, PartialEq)]
pub struct TrunkRef {
    pub reference: Option<String>,
    pub fetch_error: String,
    pub local_ahead: u64,
}

/// `resolveTrunkRef`: `origin/<branch>`, or the local one when it carries lands nobody
/// published yet.
pub fn resolve_trunk_ref(repo: &Path, branch: &str) -> TrunkRef {
    let RemoteBase { reference, fetch_error } = fetch_remote_base(repo, branch);
    let Some(remote) = reference else { return TrunkRef { reference: None, fetch_error, local_ahead: 0 } };
    let ahead = git(repo, &["rev-list", "--count", &format!("{remote}..{branch}")]);
    let local_ahead = if ahead.ok() { ahead.stdout.trim().parse().unwrap_or(0) } else { 0 };
    TrunkRef { reference: Some(if local_ahead > 0 { branch.to_owned() } else { remote }), fetch_error, local_ahead }
}

/// The ref a new worktree is made from.
#[derive(Debug, Clone, PartialEq)]
pub struct WorktreeBaseRef {
    pub base_ref: String,
    /// `HEAD`, because there is no remote copy of the integration branch.
    pub fallback: bool,
    /// Why, or why the fetch failed. Empty when all went well.
    pub reason: String,
}

/// `resolveWorktreeBaseRef`. `published_only`: from `origin` even when the local
/// branch is ahead.
pub fn resolve_worktree_base_ref(repo: Option<&Path>, main_ref: Option<&str>, published_only: bool) -> WorktreeBaseRef {
    let fall_back = |reason: String| WorktreeBaseRef { base_ref: "HEAD".into(), fallback: true, reason };
    let Some(repo) = repo.filter(|p| !p.as_os_str().is_empty()) else { return fall_back("progetto senza path di repo".into()) };
    let main_ref = main_ref.map_or_else(|| integration_branch(repo), str::to_owned);
    let trunk = resolve_trunk_ref(repo, &main_ref);
    let why = if trunk.fetch_error.is_empty() { String::new() } else { format!("fetch di 'origin/{main_ref}' fallito ({})", trunk.fetch_error) };
    let Some(reference) = trunk.reference else {
        return fall_back(if why.is_empty() { format!("nessun 'origin/{main_ref}'") } else { why });
    };
    let mut reasons = Vec::new();
    if !why.is_empty() {
        reasons.push(format!("{why}: base dalla copia locale"));
    }
    if trunk.local_ahead > 0 && !published_only {
        reasons.push(format!("'{main_ref}' locale è avanti di {} commit su origin (land non pubblicati): la base è quello", trunk.local_ahead));
    }
    let base_ref = if published_only { format!("origin/{main_ref}") } else { reference };
    WorktreeBaseRef { base_ref, fallback: false, reason: reasons.join("; ") }
}
