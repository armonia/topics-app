use std::sync::{Arc, Mutex};

use crate::ports::WorkOnMain;
use crate::api::CommitStatus;
use crate::auto_merge::*;
use crate::ports::*;

pub(super) const TIP: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
pub(super) const OTHER: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
pub(super) const BRANCH: &str = "topics/card";

pub(super) type Lines = Arc<Mutex<Vec<String>>>;

/// Everything a land asks, answered so that the branch lands on the live main.
/// A test changes one answer.
pub(super) struct World {
    /// The first prefix that matches a git command answers it.
    pub git: Vec<(&'static str, i32, String)>,
    pub git_breaks: Option<&'static str>,
    pub asked: Lines,
    pub logged: Lines,
    pub live: Option<TaskMergeTarget>,
    pub declared: Option<DeclaredDelivery>,
    pub base: LandingBase,
    pub dirt: Vec<String>,
    pub registration_lost: bool,
    pub no_git: bool,
    pub on_main: bool,
    pub merged_status: bool,
    /// The commit reached main and was reverted there.
    pub reverted: bool,
    /// Part of the work was taken back: no `Reverted`, and not all there.
    pub partly_undone: bool,
    /// Git cannot say whether the work is still there.
    pub unreadable: bool,
    pub content_on_main: bool,
    pub content_was_on_main: bool,
    pub others: Option<Vec<String>>,
    pub own: Option<i64>,
    pub land_merge: bool,
    pub migrations: Option<String>,
    pub spec_ids: Option<String>,
    pub plans: Vec<DuplicatePlan>,
    pub hold: Option<QueueHold>,
    pub gate: Option<StaticGateVerdict>,
    pub undone: Option<String>,
    pub attribution: AttributionReading,
    pub last_look: Option<LastLookStop>,
    /// The tip of an open, green pull request.
    pub green_head: Option<String>,
    pub proof: Option<OnMainProof>,
    pub carried: bool,
    pub github: LandViaPr,
    /// The pull request has checks, and what publishing a new tip for them answers.
    pub checks_again: Option<Result<(), String>>,
    pub photo: Option<String>,
    pub precheck: Advance,
    pub advance: Advance,
    pub builds: Mutex<Vec<(i32, Option<String>)>>,
}

impl Default for World {
    fn default() -> Self {
        let fine = Advance { ok: true, ..Advance::default() };
        Self {
            git: Vec::new(),
            git_breaks: None,
            asked: Arc::default(),
            logged: Arc::default(),
            live: Some(TaskMergeTarget { repo_path: "/repo".into(), branch: BRANCH.into(), default_branch: "main".into() }),
            declared: None,
            base: LandingBase { reference: "main".into(), stale: false, fetch_error: None },
            dirt: Vec::new(),
            registration_lost: false,
            no_git: false,
            on_main: false,
            merged_status: false,
            reverted: false,
            partly_undone: false,
            unreadable: false,
            content_on_main: false,
            content_was_on_main: false,
            others: Some(Vec::new()),
            own: Some(1),
            land_merge: false,
            migrations: None,
            spec_ids: None,
            plans: Vec::new(),
            hold: None,
            gate: None,
            undone: None,
            attribution: AttributionReading { violations: Some(Vec::new()), new_tip: None },
            last_look: None,
            green_head: None,
            proof: None,
            carried: false,
            github: LandViaPr::NoPr,
            checks_again: None,
            photo: Some("refs/topics/land-carry/x".into()),
            precheck: fine.clone(),
            advance: fine,
            builds: Mutex::default(),
        }
    }
}

impl World {
    /// A git answer that wins over the usual one.
    pub fn answers(mut self, command: &'static str, code: i32, stdout: &str) -> Self {
        self.git.push((command, code, stdout.to_owned()));
        self
    }

    /// Main advanced: the branch lacks it.
    pub fn behind(self) -> Self {
        self.answers("merge-base --is-ancestor main topics/card", 1, "").answers("rev-list --count topics/card..main", 0, "3")
    }

    /// The service, the git commands it runs and the lines it logs.
    pub fn service(self) -> (TaskAutoMerge, Lines, Lines) {
        let (asked, logged) = (self.asked.clone(), self.logged.clone());
        let world = Arc::new(self);
        let lines = logged.clone();
        let service = TaskAutoMerge::new(MergePorts {
            git: world.clone(),
            card: world.clone(),
            checkouts: world.clone(),
            commits: world.clone(),
            spec_ids: world.clone(),
            scripts: world.clone(),
            messages: world.clone(),
            pulls: world.clone(),
            steps: world,
            log: Arc::new(move |line, _| {
                if let Ok(mut lines) = lines.lock() {
                    lines.push(line.to_owned());
                }
            }),
        });
        (service, asked, logged)
    }

    /// The answer of a land, and the git commands it ran.
    pub fn land(self, delivery: Option<DeliverySnapshot>) -> (AutoMergeResult, Vec<String>) {
        let (service, asked, _) = self.service();
        let result = service.try_merge("0123456789", "a title", delivery.as_ref()).expect("no throw outside the queue");
        let asked = asked.lock().expect("git log").clone();
        (result, asked)
    }

    /// The land must be refused with `code` and must have merged nothing.
    pub fn refuses(self, delivery: Option<DeliverySnapshot>, code: LandSkipCode) -> String {
        let (result, asked) = self.land(delivery);
        assert_eq!(merges(&asked), 0, "{asked:?}");
        match result {
            AutoMergeResult::Skipped(skipped) => {
                assert_eq!(skipped.code, Some(code), "{}", skipped.reason);
                skipped.reason
            }
            other => panic!("expected {code:?}, got {other:?}"),
        }
    }
}

/// How many times the branch was merged.
pub(super) fn merges(asked: &[String]) -> usize {
    asked.iter().filter(|line| line.starts_with("merge --no-ff")).count()
}

/// What the automatic land asks: exactly the measured commit.
pub(super) fn measured() -> Option<DeliverySnapshot> {
    Some(DeliverySnapshot { branch: Some(BRANCH.into()), commit: Some(TIP.into()), no_realign: true, before_merge: None })
}

/// What a person's land knows of the delivery.
pub(super) fn delivered() -> Option<DeliverySnapshot> {
    Some(DeliverySnapshot { branch: Some(BRANCH.into()), commit: Some(TIP.into()), ..DeliverySnapshot::default() })
}

impl LandGit for World {
    fn git_with(&self, _cwd: &str, args: &[&str], _extra: GitExtra<'_>) -> Answer<Output> {
        // On Windows a joined path has the other separator.
        let line = args.join(" ").replace('\\', "/");
        self.asked.lock().expect("git log").push(line.clone());
        if self.git_breaks.is_some_and(|start| line.starts_with(start)) {
            return Err(Thrown("git exploded".into()));
        }
        if let Some((_, code, stdout)) = self.git.iter().find(|(start, ..)| line.starts_with(start)) {
            return Ok(Output { code: *code, stdout: stdout.clone(), stderr: String::new() });
        }
        let stdout = match args {
            ["symbolic-ref", ..] => "main".into(),
            ["rev-list", "--count", "--no-merges", ..] => "0".into(),
            ["rev-list", "--count", ..] => "1".into(),
            ["rev-parse", ..] => TIP.to_owned(),
            _ => String::new(),
        };
        Ok(Output { code: 0, stdout, stderr: String::new() })
    }
}

impl MergeCard for World {
    fn resolve_task_merge(&self, _: &str) -> Answer<Option<TaskMergeTarget>> {
        Ok(self.live.clone())
    }
    fn declared_delivery(&self, _: &str) -> Answer<Option<DeclaredDelivery>> {
        Ok(self.declared.clone())
    }
}

impl Checkouts for World {
    fn landing_base(&self, _: &str, _: &str) -> Answer<LandingBase> {
        Ok(self.base.clone())
    }
    fn scratch_dir(&self, kind: &str) -> Answer<String> {
        Ok(format!("/nowhere/{kind}"))
    }
    fn scratch_id(&self, _: &[&str]) -> Answer<String> {
        Ok("id".into())
    }
    fn discard(&self, _: &str, _: &str) -> Answer<()> {
        Ok(())
    }
    fn registration_lost(&self, _: &str) -> Answer<bool> {
        Ok(self.registration_lost)
    }
    fn has_no_git(&self, _: &str) -> Answer<bool> {
        Ok(self.no_git)
    }
    fn is_own_git_root(&self, _: &str) -> Answer<bool> {
        Ok(true)
    }
    fn real_dirt_paths(&self, _: &str) -> Answer<Vec<String>> {
        Ok(self.dirt.clone())
    }
}

impl CommitFacts for World {
    fn is_plain_branch(&self, name: &str) -> Answer<bool> {
        Ok(!name.starts_with('-'))
    }
    fn carried_branch(&self, delivery: Option<&str>, prior: Option<&str>) -> Answer<Option<String>> {
        Ok(delivery.or(prior).map(str::to_owned))
    }
    fn commit_is_in(&self, _: &str, _: &str, _: &str) -> Answer<Option<bool>> {
        Ok(Some(self.on_main))
    }
    fn commit_status(&self, _: &str, _: &str, _: &str) -> Answer<CommitStatus> {
        if self.reverted {
            return Ok(CommitStatus::Reverted);
        }
        Ok(if self.merged_status { CommitStatus::Merged } else { CommitStatus::Unmerged })
    }
    fn work_on_main(&self, _: &str, _: &str, _: &str) -> Answer<WorkOnMain> {
        Ok(match (self.unreadable, self.reverted || self.partly_undone) {
            (true, _) => WorkOnMain::Unclear,
            (false, true) => WorkOnMain::Gone,
            (false, false) => WorkOnMain::There,
        })
    }
    fn content_is_on_main(&self, _: &str, _: &str, _: &str) -> Answer<bool> {
        Ok(self.content_on_main)
    }
    fn content_was_on_main(&self, _: &str, _: &str, _: &str) -> Answer<bool> {
        Ok(self.content_was_on_main)
    }
    fn other_local_branches(&self, _: &str, _: &str, _: &str, _: &[String], _: &[String]) -> Answer<Option<Vec<String>>> {
        Ok(self.others.clone())
    }
    fn count_own_commits(&self, _: &str, _: &str, _: &str, _: &[String]) -> Answer<Option<i64>> {
        Ok(self.own)
    }
    fn landed_merge_exists(&self, _: &str, _: &str, _: &str) -> Answer<bool> {
        Ok(self.land_merge)
    }
    fn migration_collision(&self, _: &str, _: &str, _: &str) -> Answer<Option<String>> {
        Ok(self.migrations.clone())
    }
    fn spec_id_collision(&self, _: &str, _: &str, _: &str) -> Answer<Option<String>> {
        Ok(self.spec_ids.clone())
    }
    fn manifest_out_of_order(&self, _: &str) -> Answer<bool> {
        Ok(false)
    }
}

impl SpecIds for World {
    fn plan_duplicate_ids(&self, _: &str, _: Option<&str>) -> Answer<Vec<DuplicatePlan>> {
        Ok(self.plans.clone())
    }
    fn apply_renumber(&self, text: &str, _: &RequirementOccurrence, _: &str) -> Answer<String> {
        Ok(text.to_owned())
    }
    fn rewrite_references(&self, text: &str, _: &str, _: &str, _: &[usize], _: &[usize]) -> Answer<Option<String>> {
        Ok(Some(text.to_owned()))
    }
}

impl RepoScripts for World {
    fn build_client(&self, _: &str) -> Answer<Output> {
        let code = self.builds.lock().expect("builds").first().map_or(0, |b| b.0);
        Ok(Output { code, ..Output::default() })
    }
    fn regenerate_baseline(&self, _: &str, _: &str) -> Answer<Output> {
        Ok(Output::default())
    }
    fn regenerate_manifest(&self, _: &str) -> Answer<Output> {
        Ok(Output::default())
    }
    fn static_gates(&self, _: &str) -> Answer<Option<StaticGateVerdict>> {
        Ok(self.gate.clone())
    }
    fn verify_bundle(&self, _: &str) -> Answer<Option<String>> {
        let mut builds = self.builds.lock().expect("builds");
        Ok(if builds.is_empty() { None } else { builds.remove(0).1 })
    }
}

impl MergeMessages for World {
    fn neutralize_refused(&self, _: &str, _: &str) -> Answer<bool> {
        Ok(false)
    }
    fn refused(&self, _: &str, _: &str, _: &str) -> Answer<bool> {
        Ok(false)
    }
}

impl QueueDoor for World {
    fn requeue_state(&self, _: &str, _: u64) -> Answer<Option<Got<RequeueFacts>>> {
        Ok(None)
    }
    fn enqueue(&self, _: &str, _: &str, _: &str) -> Answer<Got<String>> {
        Ok(Err("not here".into()))
    }
    fn merge_queue_hold(&self, _: &str, _: &str, _: Option<&str>, _: &Rearm<'_>) -> Answer<Option<QueueHold>> {
        Ok(self.hold.clone())
    }
    fn merged_of(&self, _: &str, _: &str) -> Answer<Got<Vec<QueuedPullRequest>>> {
        Ok(Ok(Vec::new()))
    }
}

impl LandingSteps for World {
    fn green_pull_request_head(&self, _: &str, _: &str, _: &str) -> Answer<Option<String>> {
        Ok(self.green_head.clone())
    }
    fn undo_merge(&self, _: LandMerge<'_>) -> Answer<Option<String>> {
        self.asked.lock().expect("git log").push("undo".into());
        Ok(self.undone.clone())
    }
    fn attribution(&self, _: &str, _: &str, _: &str, _: &[String]) -> Answer<AttributionReading> {
        Ok(self.attribution.clone())
    }
    fn last_look(&self, _: LastLook<'_>) -> Answer<Option<LastLookStop>> {
        Ok(self.last_look.clone())
    }
    fn content_proof(&self, _: &str, _: &str, _: &str, _: &str) -> Answer<Option<OnMainProof>> {
        Ok(self.proof.clone())
    }
    fn merged_pull_request_carries(&self, _: &Got<Vec<QueuedPullRequest>>, _: &str, _: IsAncestor<'_>) -> Answer<bool> {
        Ok(self.carried)
    }
    fn land_via_pull_request(&self, _: LandViaPrRequest<'_>) -> Answer<LandViaPr> {
        Ok(self.github.clone())
    }
    fn measure_again(&self, _: &str, _: &str, tip: &str) -> Answer<Option<Result<(), String>>> {
        self.asked.lock().expect("git log").push(format!("checks again on {tip}"));
        Ok(self.checks_again.clone())
    }
    fn requeue_note(&self, pr: u64, _: &Requeued) -> Answer<String> {
        Ok(format!("back in the queue: {pr}"))
    }
    fn photograph_work(&self, _: &str, _: &str) -> Answer<Option<String>> {
        Ok(self.photo.clone())
    }
    fn precheck_live_checkout(&self, _: &str, _: &str) -> Answer<Advance> {
        Ok(self.precheck.clone())
    }
    fn advance_live_checkout(&self, _: &str, _: &str) -> Answer<Advance> {
        Ok(self.advance.clone())
    }
}
