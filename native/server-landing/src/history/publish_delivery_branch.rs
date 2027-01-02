//! The card's own branch must be on origin when the card goes to review: whoever
//! checks or lands it looks it up there by that name. The board publishes it, and
//! refuses the review, with the reason, when it cannot.

use std::path::Path;
use topics_server_core::work_branch;
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::thread::JoinHandle;

use super::merged_pr_proof::PullRequestState;
use super::text::{head, is_hex, trim, words};
use super::Git;
use crate::ports::history::{BranchPublisher, DraftPullRequests, LandText, NodeMirrors, OtherRounds};
use crate::ports::{timeouts, Output, Runner};


/// `projects.publish_mode`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum PublishMode {
    #[default]
    Github,
    PublishScript,
    None,
}

/// A node holds no GitHub credential: its mirror of an origin's card is published
/// by the origin, which runs this same check.
pub fn published_by_origin(nodes: &dyn NodeMirrors, claude_task_id: Option<&str>) -> bool {
    nodes.is_node_mirror(claude_task_id)
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PublishOutcome {
    /// `None`: nothing to refuse.
    pub refusal: Option<String>,
    pub pull_request_url: Option<String>,
    /// That pull request already brought the whole branch to main: no draft was opened.
    pub merged: Option<MergedTip>,
}

/// A pull request of the branch, merged into the default branch, whose head is the branch's tip.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MergedTip {
    pub number: i64,
    pub url: String,
    pub head_ref_oid: String,
    pub merge_commit: Option<String>,
    pub merged_at: Option<String>,
}

/// The pull request of a branch: its url (empty when there is none to open), and the merge that already carries it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Drafted {
    pub url: String,
    pub merged: Option<MergedTip>,
}

impl PublishOutcome {
    fn refused(why: String) -> Self {
        Self { refusal: Some(why), ..Self::default() }
    }
}

/// A check that waits comes back every 25 s: a success is remembered this long,
/// under its exact tip. Refusals are never remembered.
pub const PUBLISH_CACHE_TTL_MS: i64 = 10 * 60_000;
const REMEMBER_CAP: usize = 2000;

#[derive(Default)]
struct Remembered {
    successes: HashMap<String, (PublishOutcome, i64)>,
    /// Cleanups done or running, oldest first: once per card and draft.
    cleaned: VecDeque<String>,
    running: Vec<JoinHandle<()>>,
}

/// What the publish check remembers between calls. One per server.
#[derive(Clone, Default)]
pub struct PublishMemory(Arc<Mutex<Remembered>>);

impl PublishMemory {
    fn lock(&self) -> MutexGuard<'_, Remembered> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn success(&self, key: &str, now_ms: i64) -> Option<PublishOutcome> {
        let mut memory = self.lock();
        let (outcome, at) = memory.successes.get(key)?;
        if now_ms - at < PUBLISH_CACHE_TTL_MS {
            return Some(outcome.clone());
        }
        memory.successes.remove(key);
        None
    }

    fn remember_success(&self, key: String, outcome: &PublishOutcome, now_ms: i64) {
        let mut memory = self.lock();
        memory.successes.retain(|_, (_, at)| now_ms - *at < PUBLISH_CACHE_TTL_MS);
        memory.successes.insert(key, (outcome.clone(), now_ms));
    }

    /// `false` when that cleanup was already done or is running.
    fn claim_cleanup(&self, key: &str) -> bool {
        let mut memory = self.lock();
        if memory.cleaned.iter().any(|k| k == key) {
            return false;
        }
        memory.cleaned.push_back(key.into());
        if memory.cleaned.len() > REMEMBER_CAP {
            memory.cleaned.pop_front();
        }
        true
    }

    fn forget_cleanup(&self, key: &str) {
        self.lock().cleaned.retain(|k| k != key);
    }

    fn track(&self, cleanup: JoinHandle<()>) {
        let mut memory = self.lock();
        memory.running.retain(|other| !other.is_finished());
        memory.running.push(cleanup);
    }

    /// Waits for the cleanups in the background: at shutdown, and in tests.
    pub fn wait_for_cleanups(&self) {
        let running = std::mem::take(&mut self.lock().running);
        for cleanup in running {
            let _ = cleanup.join();
        }
    }
}

/// The merged pull request that already carries the tip of origin's branch, if any.
/// A squash leaves the branch's commits off main, so GitHub still accepts a draft
/// for it. An unreadable answer is `None`: the draft is then opened as for any branch.
fn merged_at_tip(github: &dyn DraftPullRequests, cwd: &str, repo: &str, branch: &str) -> Option<MergedTip> {
    // No merged pull request (the common case): origin is not asked for its head.
    let merged = github.merged_pull_requests(cwd, repo, branch).ok().filter(|m| !m.is_empty())?;
    let tip = github.remote_head(cwd, branch).ok()??;
    let pr = merged.into_iter().find(|p| p.state == PullRequestState::Merged && p.into_default == Some(true) && p.head_ref_oid.as_deref() == Some(tip.as_str()))?;
    let number = pr.number?;
    Some(MergedTip { number, url: format!("https://github.com/{repo}/pull/{number}"), head_ref_oid: tip, merge_commit: pr.merge_commit, merged_at: pr.merged_at })
}

/// The pull request of the branch, found or opened as a draft; an empty url when
/// there is none to open. Its title carries the card tag, the only link later
/// rounds have to close it.
pub fn open_draft_pull_request(
    github: &Arc<dyn DraftPullRequests>, text: &dyn LandText, memory: &PublishMemory, repo_path: &str, branch: &str, task_id: Option<&str>,
) -> Result<Drafted, String> {
    let Ok(repo) = github.repo(repo_path) else { return Ok(Drafted::default()) }; // not on GitHub: not the card's fault
    if let Some(merged) = merged_at_tip(github.as_ref(), repo_path, &repo, branch) {
        return Ok(Drafted { url: merged.url.clone(), merged: Some(merged) });
    }
    let task_id = task_id.filter(|id| !id.is_empty());
    let tag = task_id.map(|id| text.card_tag(id));
    let title = tag.as_ref().map_or_else(|| format!("board: {branch}"), |tag| format!("board: {branch} {tag}"));
    let body = "Draft opened by the Topics board when the card went to review. A person marks it ready when the card lands.";
    let draft = match github.draft_pull_request(repo_path, &repo, branch, &title, body) {
        Ok(draft) => draft,
        // The commits are already on the base: nothing to open.
        Err(error) if error.to_lowercase().contains("no commits between") => return Ok(Drafted::default()),
        Err(error) => return Err(error),
    };
    if let (Some(task_id), Some(tag)) = (task_id, tag) {
        let key = format!("{task_id}|{}", draft.number);
        let base_branch = work_branch::of(Path::new(repo_path));
        if branch != base_branch && memory.claim_cleanup(&key) {
            let cleanup = Cleanup { cwd: repo_path.into(), repo, branch: branch.into(), task_id: task_id.into(), tag, keep: draft.number, base_branch };
            let (github, forgetful) = (Arc::clone(github), memory.clone());
            // The answer never waits for the housekeeping; one that failed is retried.
            memory.track(std::thread::spawn(move || {
                if let Err(problem) = cleanup.run(github.as_ref()) {
                    forgetful.forget_cleanup(&key);
                    eprintln!("[publish-delivery] cleanup of earlier rounds of {} failed: {problem}", head(&cleanup.task_id, 8));
                }
            }));
        }
    }
    Ok(Drafted { url: draft.url, merged: None })
}

/// Tags the round's draft and closes the card's drafts of earlier rounds.
struct Cleanup {
    cwd: String,
    repo: String,
    branch: String,
    task_id: String,
    tag: String,
    keep: i64,
    base_branch: String,
}

impl Cleanup {
    fn run(&self, github: &dyn DraftPullRequests) -> Result<(), String> {
        let open = github.open_pull_requests(&self.cwd, &self.repo)?;
        if let Some(mine) = open.iter().find(|p| p.number == self.keep && p.head_ref_name == self.branch) {
            if !mine.title.contains(&self.tag) {
                // A title that did not take is not a failure of the cleanup.
                let _ = github.set_pull_request_title(&self.cwd, &self.repo, self.keep, &format!("{} {}", mine.title, self.tag));
            }
        }
        let problems = github.close_other_rounds(&OtherRounds {
            cwd: &self.cwd,
            repo: &self.repo,
            task_id: &self.task_id,
            branch: &self.branch,
            base_branch: &self.base_branch,
            keep: self.keep,
            comment: &format!("Superseded by #{}: the card went to review again on `{}`.", self.keep, self.branch),
        })?;
        if problems.is_empty() { Ok(()) } else { Err(problems.join("; ")) }
    }
}

/// Repo, branch, card: the url of the pull request, empty when there is none.
pub type OpenPullRequestFor<'a> = dyn Fn(&str, &str, Option<&str>) -> Result<Drafted, String> + 'a;

pub struct Publisher<'a> {
    pub runner: &'a dyn Runner,
    pub branches: &'a dyn BranchPublisher,
    pub open_pull_request: &'a OpenPullRequestFor<'a>,
    pub memory: &'a PublishMemory,
}

#[derive(Clone, Copy, Default)]
pub struct Delivery<'a> {
    pub repo_path: Option<&'a str>,
    pub branch: &'a str,
    pub mode: PublishMode,
    /// The commit the card recorded.
    pub commit: Option<&'a str>,
    pub task_id: Option<&'a str>,
}

impl Publisher<'_> {
    /// `branchGit`: no prompt for credentials, which nobody would answer.
    fn git(&self, repo: &str, args: &[&str]) -> Output {
        Git { runner: self.runner, timeout: timeouts::COMMIT }.with(repo, args, &[("GIT_TERMINAL_PROMPT", "0")], None)
    }

    pub fn publish(&self, delivery: &Delivery<'_>, now_ms: i64) -> PublishOutcome {
        let nothing = PublishOutcome::default();
        let Delivery { branch, mode, commit, task_id, .. } = *delivery;
        let Some(repo) = delivery.repo_path.filter(|r| !r.is_empty()) else { return nothing };
        if mode == PublishMode::None || !self.branches.is_plain_branch_name(branch) {
            return nothing;
        }
        let local = format!("refs/heads/{branch}");
        let ok = |args: &[&str]| self.git(repo, args).code == 0;
        let has_origin = || ok(&["remote", "get-url", "origin"]);
        let tip = self.git(repo, &["rev-parse", "--verify", "--quiet", &local]);
        if tip.code != 0 {
            // No local branch: fine only if origin still has it, and the recorded commit.
            if mode != PublishMode::Github || !has_origin() {
                return nothing;
            }
            if !ok(&["ls-remote", "--exit-code", "--heads", "origin", &local]) {
                return PublishOutcome::refused(format!("the branch `{branch}` exists neither in this checkout nor on origin: the delivery cannot be found. publish the work under that name, THEN set status='review'"));
            }
            return self.commit_refusal(repo, branch, commit).map_or(nothing, PublishOutcome::refused);
        }
        if mode == PublishMode::PublishScript {
            // Published by the project's own script from the local main: never pushed here.
            if ok(&["merge-base", "--is-ancestor", &local, &format!("refs/heads/{}", work_branch::of(Path::new(repo)))]) {
                return nothing;
            }
            return PublishOutcome::refused(format!("the commits of `{branch}` are not on the local main, and this project is published from main. merge them there and run the project's publish script, THEN set status='review'"));
        }
        let key = [repo, branch, trim(&tip.stdout), commit.unwrap_or(""), task_id.unwrap_or("")].join("|");
        if let Some(known) = self.memory.success(&key, now_ms) {
            return known;
        }
        if !has_origin() {
            return nothing;
        }
        let work = work_branch::of(Path::new(repo));
        let (published, unpublished) = (format!("refs/remotes/origin/{work}"), format!("refs/heads/{work}"));
        let base = if ok(&["rev-parse", "--verify", "--quiet", &published]) { &published } else { &unpublished };
        let own = self.git(repo, &["rev-list", "--count", &local, "--not", base]);
        if own.code == 0 && trim(&own.stdout).parse::<u64>() == Ok(0) {
            return nothing; // nothing beyond main can be lost
        }
        if let Err(refusal) = self.branches.ensure_on_origin(repo, branch) {
            let guard = refusal.guard.filter(|g| !g.is_empty()).map(|g| format!("\n{g}")).unwrap_or_default();
            return PublishOutcome::refused(format!(
                "the branch `{branch}` is not on origin and the board could not publish it: {}{guard}. \
                 fix that (or say in your delivery comment why it cannot be published), THEN set status='review'",
                refusal.reason
            ));
        }
        if let Some(why) = self.commit_refusal(repo, branch, commit) {
            return PublishOutcome::refused(why);
        }
        match (self.open_pull_request)(repo, branch, task_id) {
            Err(error) => PublishOutcome::refused(format!("the branch `{branch}` is on origin but its pull request could not be opened: {error}. fix that, THEN set status='review'")),
            Ok(Drafted { url, merged }) => {
                let outcome = PublishOutcome { refusal: None, pull_request_url: Some(url).filter(|u| !u.is_empty()), merged };
                self.memory.remember_success(key, &outcome, now_ms);
                outcome
            }
        }
    }

    /// The recorded commit must be on the origin branch or on origin's main.
    fn commit_refusal(&self, repo: &str, branch: &str, commit: Option<&str>) -> Option<String> {
        let commit = commit.filter(|c| is_hex(c, 7..=64))?;
        let listed = self.git(repo, &["ls-remote", "--heads", "origin", &format!("refs/heads/{branch}")]);
        let origin_tip = words(&listed.stdout).next();
        let reaches = |target: &str| self.git(repo, &["merge-base", "--is-ancestor", commit, target]).code == 0;
        if origin_tip.is_some_and(|tip| tip.starts_with(commit) || reaches(tip)) || reaches(&format!("refs/remotes/origin/{}", work_branch::of(Path::new(repo)))) {
            return None;
        }
        Some(format!("the delivery commit {} is not on origin (branch `{branch}`): publish it, THEN set status='review'", head(commit, 8)))
    }
}

#[cfg(test)]
mod tests {
    use super::super::fakes::{Repo, Text};
    use super::*;
    use crate::history::merged_pr_proof::BranchPullRequest;
    use crate::ports::history::{DraftRef, OpenPullRequest, PushRefusal};
    use crate::testing::LocalRunner;

    /// Pushes for real to the temporary origin.
    struct Pushes(Result<(), PushRefusal>);

    impl BranchPublisher for Pushes {
        fn is_plain_branch_name(&self, name: &str) -> bool {
            !name.starts_with('-') && !name.contains("..")
        }
        fn ensure_on_origin(&self, repo: &str, branch: &str) -> Result<(), PushRefusal> {
            self.0.clone().map(|()| {
                Git::land(&LocalRunner).run(repo, &["push", "-q", "origin", branch]);
            })
        }
    }

    /// A repo with an origin that has its main, on a branch with one commit.
    fn delivered(name: &str) -> (Repo, Repo) {
        let (origin, repo) = (Repo::new(&format!("{name}-origin")), Repo::new(name));
        repo.git(&["remote", "add", "origin", origin.path()]);
        origin.git(&["checkout", "-q", "--detach"]);
        repo.git(&["push", "-qf", "origin", "main"]);
        repo.git(&["switch", "-qc", "topics/x"]);
        repo.commit("a", "1", "work");
        (origin, repo)
    }

    struct Setup {
        push: Pushes,
        pull_request: Result<String, String>,
        memory: PublishMemory,
        opened: std::cell::Cell<usize>,
    }

    impl Setup {
        fn new() -> Self {
            Self { push: Pushes(Ok(())), pull_request: Ok("https://example.test/7".into()), memory: PublishMemory::default(), opened: Default::default() }
        }
        fn publish(&self, delivery: Delivery<'_>, now_ms: i64) -> PublishOutcome {
            let open = |_: &str, _: &str, _: Option<&str>| {
                self.opened.set(self.opened.get() + 1);
                self.pull_request.clone().map(|url| Drafted { url, merged: None })
            };
            Publisher { runner: &LocalRunner, branches: &self.push, open_pull_request: &open, memory: &self.memory }.publish(&delivery, now_ms)
        }
        fn refusal(&self, delivery: Delivery<'_>) -> String {
            self.publish(delivery, 0).refusal.unwrap_or_default()
        }
    }

    fn of(repo: &Repo) -> Delivery<'_> {
        Delivery { repo_path: Some(repo.path()), branch: "topics/x", ..Delivery::default() }
    }

    #[test]
    fn a_branch_is_published_once_per_tip() {
        let (origin, repo) = delivered("publish-ok");
        let setup = Setup::new();
        assert_eq!(setup.publish(of(&repo), 0).pull_request_url.as_deref(), Some("https://example.test/7"));
        assert_eq!(origin.git(&["rev-parse", "topics/x"]), repo.git(&["rev-parse", "topics/x"]));
        setup.publish(of(&repo), PUBLISH_CACHE_TTL_MS - 1);
        assert_eq!(setup.opened.get(), 1);
        setup.publish(of(&repo), PUBLISH_CACHE_TTL_MS);
        assert_eq!(setup.opened.get(), 2);
        repo.commit("b", "2", "more");
        setup.publish(of(&repo), PUBLISH_CACHE_TTL_MS + 1);
        assert_eq!(setup.opened.get(), 3);
    }

    #[test]
    fn a_push_that_fails_refuses_and_is_never_remembered() {
        let (_origin, repo) = delivered("publish-push");
        let mut setup = Setup::new();
        setup.push = Pushes(Err(PushRefusal { reason: "guard said no".into(), guard: Some("- secret".into()) }));
        assert!(setup.refusal(of(&repo)).contains("could not publish it: guard said no\n- secret. fix that"));
        setup.push = Pushes(Ok(()));
        assert_eq!(setup.refusal(of(&repo)), "");
    }

    #[test]
    fn a_pull_request_that_cannot_be_opened_refuses() {
        let (_origin, repo) = delivered("publish-pr");
        let setup = Setup { pull_request: Err("not logged in".into()), ..Setup::new() };
        assert!(setup.refusal(of(&repo)).contains("pull request could not be opened: not logged in"));
    }

    #[test]
    fn a_branch_that_is_nowhere_refuses() {
        let (_origin, repo) = delivered("publish-ghost");
        assert!(Setup::new().refusal(Delivery { branch: "topics/ghost", ..of(&repo) }).contains("neither in this checkout nor on origin"));
    }

    #[test]
    fn a_recorded_commit_origin_does_not_have_refuses() {
        let (_origin, repo) = delivered("publish-commit");
        let setup = Setup::new();
        let first = repo.git(&["rev-parse", "HEAD"]);
        assert_eq!(setup.refusal(Delivery { commit: Some(&first), ..of(&repo) }), "");
        // The branch goes back, the card still names a commit nobody published.
        repo.commit("late", "1", "late");
        let late = repo.git(&["rev-parse", "HEAD"]);
        repo.git(&["reset", "-q", "--hard", &first]);
        assert!(setup.refusal(Delivery { commit: Some(&late), ..of(&repo) }).contains("is not on origin"));
        repo.git(&["switch", "-q", "main"]);
        repo.git(&["branch", "-qD", "topics/x"]);
        assert!(setup.refusal(Delivery { commit: Some(&late), ..of(&repo) }).contains("is not on origin"));
        assert_eq!(setup.refusal(Delivery { commit: Some(&first), ..of(&repo) }), "");
    }

    #[test]
    fn a_project_published_by_script_wants_the_work_on_the_local_main() {
        let (origin, repo) = delivered("publish-script");
        let by_script = Delivery { mode: PublishMode::PublishScript, ..of(&repo) };
        assert!(Setup::new().refusal(by_script).contains("not on the local main"));
        repo.git(&["branch", "-f", "main", "topics/x"]);
        assert_eq!(Setup::new().refusal(by_script), "");
        assert_eq!(origin.git(&["branch", "--list", "topics/x"]), "");
    }

    #[test]
    fn nothing_to_publish_is_never_a_refusal() {
        let solo = Repo::new("publish-solo");
        let setup = Setup { pull_request: Err("must not be asked".into()), ..Setup::new() };
        assert_eq!(setup.refusal(Delivery { branch: "main", ..of(&solo) }), "");
        let (_origin, repo) = delivered("publish-empty");
        assert_eq!(setup.refusal(Delivery { mode: PublishMode::None, ..of(&repo) }), "");
        assert_eq!(setup.refusal(Delivery { branch: "--bad", ..of(&repo) }), "");
        assert_eq!(setup.refusal(Delivery { repo_path: None, ..of(&repo) }), "");
        assert_eq!(setup.refusal(Delivery { branch: "main", ..of(&repo) }), "");
    }

    struct Github {
        open: Vec<OpenPullRequest>,
        draft: Result<DraftRef, String>,
        problems: Vec<String>,
        merged: Vec<BranchPullRequest>,
        did: Mutex<Vec<String>>,
    }

    impl DraftPullRequests for Github {
        fn repo(&self, cwd: &str) -> Result<String, String> {
            if cwd == "/github" { Ok("o/r".into()) } else { Err("no origin".into()) }
        }
        fn merged_pull_requests(&self, _: &str, _: &str, _: &str) -> Result<Vec<BranchPullRequest>, String> {
            Ok(self.merged.clone())
        }
        fn remote_head(&self, _: &str, _: &str) -> Result<Option<String>, String> {
            Ok(Some("tip".into()))
        }
        fn draft_pull_request(&self, _: &str, _: &str, _: &str, title: &str, _: &str) -> Result<DraftRef, String> {
            self.did.lock().unwrap().push(format!("draft {title}"));
            self.draft.clone()
        }
        fn open_pull_requests(&self, _: &str, _: &str) -> Result<Vec<OpenPullRequest>, String> {
            Ok(self.open.clone())
        }
        fn set_pull_request_title(&self, _: &str, _: &str, number: i64, title: &str) -> Result<(), String> {
            self.did.lock().unwrap().push(format!("title {number} {title}"));
            Ok(())
        }
        fn close_other_rounds(&self, rounds: &OtherRounds<'_>) -> Result<Vec<String>, String> {
            self.did.lock().unwrap().push(format!("close keep {}", rounds.keep));
            Ok(self.problems.clone())
        }
    }

    fn drafts(github: Github, cwd: &str, times: usize, task: Option<&str>) -> (Result<String, String>, Vec<String>) {
        let github = Arc::new(github);
        let port: Arc<dyn DraftPullRequests> = github.clone();
        let memory = PublishMemory::default();
        let mut last = Ok(Drafted::default());
        for _ in 0..times {
            last = open_draft_pull_request(&port, &Text, &memory, cwd, "topics/x", task);
            memory.wait_for_cleanups();
        }
        let did = github.did.lock().unwrap().clone();
        (last.map(|d| d.url), did)
    }

    fn github(title: &str, problems: &[&str]) -> Github {
        let mine = OpenPullRequest { number: 20, head_ref_name: "topics/x".into(), title: title.into() };
        Github { open: vec![mine], draft: Ok(DraftRef { number: 20, url: "url".into() }), problems: problems.iter().map(|p| p.to_string()).collect(), merged: vec![], did: Mutex::default() }
    }

    #[test]
    fn a_draft_is_tagged_and_earlier_rounds_are_closed_once() {
        let id = Some("5837be63-aaaa");
        let tagged = "board: topics/x (card 5837be63)";
        let (got, did) = drafts(github(tagged, &[]), "/github", 2, id);
        assert_eq!((got.as_deref(), did), (Ok("url"), vec![format!("draft {tagged}"), "close keep 20".into(), format!("draft {tagged}")]));
        let (_, did) = drafts(github("board: topics/x", &[]), "/github", 1, id);
        assert_eq!(did[1], format!("title 20 {tagged}"));
        // A cleanup that failed is tried again.
        let (_, did) = drafts(github(tagged, &["busy"]), "/github", 2, id);
        assert_eq!(did.iter().filter(|d| d.starts_with("close")).count(), 2);
        let (_, did) = drafts(github(tagged, &[]), "/github", 1, None);
        assert_eq!(did, ["draft board: topics/x"]);
    }

    #[test]
    fn a_branch_already_merged_at_its_tip_opens_no_draft() {
        let pull = |head: &str, into_default| BranchPullRequest {
            number: Some(9), state: PullRequestState::Merged, merge_commit: Some("m".into()),
            head_ref_oid: Some(head.into()), merged_at: None, into_default,
        };
        let merged = |pr| Github { merged: vec![pr], ..github("", &[]) };
        let (url, did) = drafts(merged(pull("tip", Some(true))), "/github", 1, None);
        assert_eq!((url.as_deref(), did.len()), (Ok("https://github.com/o/r/pull/9"), 0));
        // An older head, or a merge into another base, is not this work on main.
        for other in [pull("old", Some(true)), pull("tip", Some(false))] {
            assert_eq!(drafts(merged(other), "/github", 1, None).0.as_deref(), Ok("url"));
        }
    }

    #[test]
    fn no_github_and_no_diff_are_not_the_cards_fault() {
        assert_eq!(drafts(github("", &[]), "/elsewhere", 1, None).0, Ok(String::new()));
        let failing = |error: &str| Github { draft: Err(error.into()), ..github("", &[]) };
        assert_eq!(drafts(failing("No commits between main and x"), "/github", 1, None).0, Ok(String::new()));
        assert_eq!(drafts(failing("rate limited"), "/github", 1, None).0, Err("rate limited".into()));
    }
}
