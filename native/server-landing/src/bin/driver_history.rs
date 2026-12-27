//! Drives the `history` modules from the parity test: one JSON request per line
//! on stdin, one answer per line on stdout. What the modules ask of other cards
//! goes back to the test as `{"call":..,"args":[..]}`, answered on the next line
//! by the real functions of Bun. Not a server.

use std::collections::HashSet;
use std::io::{BufRead, Write};
use std::sync::{Arc, Mutex, PoisonError};

use serde_json::{json, Value};
use topics_server_landing::api::{CommitStatus, LandingState};
use topics_server_landing::history::delivery_ref_keep::DeliveryRefLife;
use topics_server_landing::history::land_carry::AdvanceResult;
use topics_server_landing::history::land_merge_undo::LandMerge;
use topics_server_landing::history::landing_audit::AuditTask;
use topics_server_landing::history::landing_verdict::{
    AgainstMain, LandingOutcome, LandingVerdict,
};
use topics_server_landing::history::merged_pr_settle::MergedPrCandidate;
use topics_server_landing::history::publish_delivery_branch::{
    open_draft_pull_request, Delivery, PublishMemory, PublishMode, Publisher,
};
use topics_server_landing::history::squash_landed::SquashLanded;
use topics_server_landing::history::*;
use topics_server_landing::ports::history as port;
use topics_server_landing::testing::LocalRunner;

/// Asks the test, one question at a time.
#[derive(Clone, Default)]
struct Bridge(Arc<Mutex<()>>);

fn read_line() -> Option<Value> {
    let mut line = String::new();
    let read = std::io::stdin().lock().read_line(&mut line).unwrap_or(0);
    (read > 0).then(|| serde_json::from_str(&line).unwrap_or(Value::Null))
}

fn write_line(value: &Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{value}").and_then(|()| out.flush());
}

impl Bridge {
    fn ask(&self, name: &str, args: Value) -> Result<Value, String> {
        let _turn = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        write_line(&json!({ "call": name, "args": args }));
        let answer = read_line().ok_or("the test went away")?;
        match answer["error"].as_str() {
            Some(error) => Err(error.into()),
            None => Ok(answer["value"].clone()),
        }
    }
    fn value(&self, name: &str, args: Value) -> Value {
        self.ask(name, args).unwrap_or(Value::Null)
    }
    fn text(&self, name: &str, args: Value) -> Option<String> {
        text(&self.value(name, args))
    }
    fn yes(&self, name: &str, args: Value) -> bool {
        self.value(name, args) == json!(true)
    }
}

fn text(value: &Value) -> Option<String> {
    value.as_str().map(str::to_owned)
}

fn texts(value: &Value) -> Vec<String> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(text)
        .collect()
}

fn state(value: &Value) -> Option<LandingState> {
    serde_json::from_value(value.clone()).ok()
}

impl port::RepoReads for Bridge {
    fn own_commits(&self, repo: &str, branch: &str, main_ref: &str) -> Option<Vec<String>> {
        let got = self.value("ownCommits", json!([repo, branch, main_ref]));
        got.is_array().then(|| texts(&got))
    }
    fn commit_is_ancestor(&self, repo: &str, commit: &str, main_ref: &str) -> Option<bool> {
        self.value("commitIsAncestor", json!([repo, commit, main_ref]))
            .as_bool()
    }
    fn commit_status(&self, repo: &str, commit: &str, main_ref: &str) -> CommitStatus {
        match self
            .text("commitStatus", json!([repo, commit, main_ref]))
            .as_deref()
        {
            Some("merged") => CommitStatus::Merged,
            Some("unmerged") => CommitStatus::Unmerged,
            Some("reverted") => CommitStatus::Reverted,
            Some("empty") => CommitStatus::Empty,
            _ => CommitStatus::Gone,
        }
    }
    fn branch_is_merged(&self, repo: &str, branch: &str) -> bool {
        self.yes("branchIsMerged", json!([repo, branch]))
    }
    fn branch_exists(&self, repo: &str, branch: &str) -> bool {
        self.yes("branchExists", json!([repo, branch]))
    }
    fn published_main_ref(&self, repo: &str) -> String {
        self.text("publishedMainRef", json!([repo]))
            .unwrap_or_default()
    }
    fn change_undone_on(&self, repo: &str, base: &str, tip: &str, main_ref: &str) -> Option<bool> {
        self.value("changeUndoneOn", json!([repo, base, tip, main_ref]))
            .as_bool()
    }
    fn landed_merge_range(&self, repo: &str, task_id: &str, main_ref: &str) -> Option<String> {
        self.text("landedMergeRange", json!([repo, task_id, main_ref]))
    }
    fn branch_content_is_on_main(&self, repo: &str, branch: &str, main_ref: &str) -> bool {
        self.yes("branchContentIsOnMain", json!([repo, branch, main_ref]))
    }
    fn is_own_git_root(&self, dir: &str) -> bool {
        self.yes("isOwnGitRoot", json!([dir]))
    }
    fn unique_source_files(&self, paths: &[String]) -> Vec<String> {
        texts(&self.value("uniqueSourceFiles", json!([paths])))
    }
    fn exclude_stdin(&self, refs: &[String]) -> String {
        self.text("excludeStdin", json!([refs])).unwrap_or_default()
    }
}

impl port::LandText for Bridge {
    fn card_tag(&self, task_id: &str) -> String {
        self.text("cardTag", json!([task_id])).unwrap_or_default()
    }
    fn conflicted_files(&self, stdout: &str) -> Vec<String> {
        texts(&self.value("conflictedFiles", json!([stdout])))
    }
}

impl port::BranchPublisher for Bridge {
    fn is_plain_branch_name(&self, name: &str) -> bool {
        self.yes("isPlainBranchName", json!([name]))
    }
    fn ensure_on_origin(&self, repo: &str, branch: &str) -> Result<(), port::PushRefusal> {
        let got = self.value("ensureOnOrigin", json!([repo, branch]));
        if got["ok"] == json!(true) {
            return Ok(());
        }
        Err(port::PushRefusal {
            reason: text(&got["reason"]).unwrap_or_default(),
            guard: text(&got["guard"]),
        })
    }
}

impl port::DraftPullRequests for Bridge {
    fn repo(&self, cwd: &str) -> Result<String, String> {
        self.ask("githubRepo", json!([cwd]))
            .map(|v| text(&v).unwrap_or_default())
    }
    fn draft_pull_request(
        &self,
        cwd: &str,
        repo: &str,
        branch: &str,
        title: &str,
        body: &str,
    ) -> Result<port::DraftRef, String> {
        let got = self.ask("draftPullRequest", json!([cwd, repo, branch, title, body]))?;
        Ok(port::DraftRef {
            number: got["number"].as_i64().unwrap_or(0),
            url: text(&got["url"]).unwrap_or_default(),
        })
    }
    fn open_pull_requests(
        &self,
        cwd: &str,
        repo: &str,
    ) -> Result<Vec<port::OpenPullRequest>, String> {
        let got = self.ask("openPullRequests", json!([cwd, repo]))?;
        let read = |p: &Value| {
            Some(port::OpenPullRequest {
                number: p["number"].as_i64()?,
                head_ref_name: text(&p["headRefName"])?,
                title: text(&p["title"])?,
            })
        };
        Ok(got
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(read)
            .collect())
    }
    fn set_pull_request_title(
        &self,
        cwd: &str,
        repo: &str,
        number: i64,
        title: &str,
    ) -> Result<(), String> {
        self.ask("setPullRequestTitle", json!([cwd, repo, number, title]))
            .map(|_| ())
    }
    fn close_other_rounds(&self, r: &port::OtherRounds<'_>) -> Result<Vec<String>, String> {
        let input = json!({ "cwd": r.cwd, "repo": r.repo, "taskId": r.task_id, "branch": r.branch, "baseBranch": r.base_branch, "keep": r.keep, "comment": r.comment });
        self.ask("closeOtherRounds", json!([input]))
            .map(|v| texts(&v))
    }
}

fn pull_request(value: &Value) -> port::CardPullRequest {
    port::CardPullRequest {
        number: value["number"].as_i64(),
        merged_at: text(&value["mergedAt"]),
        merge_commit: text(&value["mergeCommit"]),
        head_ref_oid: text(&value["headRefOid"]),
    }
}

impl port::LandedCards for Bridge {
    fn settle_landed(&self, task_id: &str, by: &str, reason: &str) -> Option<String> {
        self.text(
            "settleLanded",
            json!([{ "taskId": task_id, "by": by, "reason": reason }]),
        )
    }
    fn witness_landed(&self, task_id: &str, checked_at: &str) {
        self.value("recordLandingState", json!([{ "taskId": task_id, "state": "landed", "checkedAt": checked_at, "witnessed": true }]));
    }
    fn add_service_comment(&self, task_id: &str, content: &str) {
        self.value("addComment", json!([{ "taskId": task_id, "author": "system", "kind": "service", "content": content }]));
    }
}

impl port::AuditBoard for Bridge {
    fn get(&self, task_id: &str) -> Option<port::AuditCard> {
        let card = self.value("get", json!([task_id]));
        card.is_object().then(|| port::AuditCard {
            project_id: text(&card["projectId"]).unwrap_or_default(),
            status: text(&card["status"]).unwrap_or_default(),
            landing_state: state(&card["landingState"]),
            delivery_branch: text(&card["deliveryBranch"]),
            delivery_commit: text(&card["deliveryCommit"]),
            frame: card,
        })
    }
    fn record_landing_state(
        &self,
        task_id: &str,
        state: LandingState,
        checked_at: &str,
    ) -> Result<(), String> {
        self.ask(
            "recordLandingState",
            json!([{ "taskId": task_id, "state": state, "checkedAt": checked_at }]),
        )
        .map(|_| ())
    }
    fn add_service_comment(&self, task_id: &str, content: &str) -> Result<(), String> {
        self.ask("addComment", json!([{ "taskId": task_id, "author": "system", "kind": "service", "content": content }])).map(|_| ())
    }
    fn broadcast(&self, frame: Value) {
        self.value("broadcast", json!([frame]));
    }
    fn backfill(&self) -> Result<(), String> {
        self.ask("backfill", json!([])).map(|_| ())
    }
    fn now(&self) -> String {
        "2026-01-01T00:00:00.000Z".into()
    }
    fn log(&self, line: &str) {
        self.value("log", json!([line]));
    }
    fn warn(&self, line: &str) {
        eprintln!("{line}");
    }
}

struct OneRepo(String);

impl port::ProjectPaths for OneRepo {
    fn candidates(&self) -> Box<dyn Fn(&str) -> Option<String> + '_> {
        Box::new(|_| Some(self.0.clone()).filter(|p| !p.is_empty()))
    }
}

fn verdict(v: LandingVerdict) -> Value {
    let outcome = match v.outcome {
        LandingOutcome::Inside => "inside",
        LandingOutcome::Superseded => "superseded",
        LandingOutcome::Outside => "outside",
        LandingOutcome::Undecidable => "undecidable",
    };
    let by = v.superseded_by.map(|c| json!({ "sha": c.sha, "date": c.date, "subject": c.subject, "filesTouched": c.files_touched }));
    json!({
        "outcome": outcome, "reason": v.reason, "searched": v.lines.searched, "present": v.lines.present, "files": v.files,
        "missingOnMain": v.missing_on_main, "supersededBy": by, "commitsAfter": v.commits_after,
    })
}

fn advanced(result: std::io::Result<AdvanceResult>) -> Value {
    match result {
        Err(error) => json!({ "thrown": error.kind().to_string() }),
        Ok(Ok(kept)) if kept.is_empty() => json!({ "ok": true }),
        Ok(Ok(kept)) => json!({ "ok": true, "kept": kept }),
        Ok(Err(r)) => {
            json!({ "ok": false, "code": r.code.as_str(), "files": r.files, "detail": r.detail })
        }
    }
}

fn audit_task(value: &Value) -> AuditTask {
    AuditTask {
        id: text(&value["id"]).unwrap_or_default(),
        project_id: text(&value["projectId"]).unwrap_or_default(),
        delivery_branch: text(&value["deliveryBranch"]),
        delivery_commit: text(&value["deliveryCommit"]),
        status: text(&value["status"]).unwrap_or_default(),
    }
}

fn answer(bridge: &Bridge, memory: &PublishMemory, request: &Value) -> Value {
    let a = &request["args"];
    let get = |key: &str| a[key].as_str().unwrap_or_default();
    let git = Git::land(&LocalRunner);
    let repo = get("repo");
    let main_ref = a["mainRef"].as_str().unwrap_or("main");
    let main = AgainstMain {
        main_ref,
        index: None,
    };
    let now = a["now"].as_i64().unwrap_or(0);
    let days = a["days"].as_i64().unwrap_or(0);
    match request["fn"].as_str().unwrap_or_default() {
        "attribution" => {
            let got = land_attribution_gate::find_or_resign_violations(
                git,
                bridge,
                repo,
                get("branch"),
                get("base"),
                &texts(&a["exclude"]),
            );
            let kind = |k| match k {
                land_attribution_gate::ViolationKind::Trailer => "trailer",
                land_attribution_gate::ViolationKind::Assistant => "assistant",
                land_attribution_gate::ViolationKind::Author => "author",
            };
            let violations = got.violations.map(|v| {
                v.into_iter()
                    .map(|v| json!({ "sha": v.sha, "why": v.why, "kind": kind(v.kind) }))
                    .collect::<Vec<_>>()
            });
            json!({ "violations": violations, "newTip": got.new_tip })
        }
        "photograph" => json!(land_carry::photograph_work(
            git,
            bridge,
            repo,
            get("task"),
            now
        )),
        "precheck" => advanced(land_carry::precheck_live_checkout(git, repo, get("target"))),
        "advance" => advanced(land_carry::advance_live_checkout(git, repo, get("target"))),
        "restore" => {
            let files: Vec<(&str, &str)> = a["live"]
                .as_object()
                .into_iter()
                .flatten()
                .filter_map(|(k, v)| Some((k.as_str(), v.as_str()?)))
                .collect();
            let staged: HashSet<String> = texts(&a["staged"]).into_iter().collect();
            json!(land_carry::restore_live_files(git, repo, &files, &staged).ok())
        }
        "prunePhotos" => json!(land_carry::prune_land_carry_refs(git, repo, now, days)),
        "undo" => json!(land_merge_undo::undo_land_merge(
            git,
            &LandMerge {
                cwd: repo,
                branch: get("branch"),
                default_branch: get("defaultBranch"),
                before: get("before"),
                live: a["live"] == json!(true)
            }
        )),
        "conflict" => json!(delivery_conflict_gate::conflict_refusal_for_branch(
            &LocalRunner,
            bridge,
            repo,
            get("branch"),
            None
        )),
        "refName" => json!(delivery_ref_keep::delivery_ref_name(get("task"))),
        "keep" => json!(delivery_ref_keep::keep_delivery_commit(
            git,
            repo,
            get("task"),
            get("commit")
        )),
        "pruneRefs" => {
            let life = |id: &str| DeliveryRefLife {
                status: text(&a["lives"][id]["status"]),
                completed_at: text(&a["lives"][id]["completedAt"]),
            };
            json!(
                delivery_ref_keep::prune_delivery_refs(git, repo, &life, now, days)
                    .map(|s| json!({ "kept": s.kept, "dropped": s.dropped }))
            )
        }
        "landingFiles" => json!(landing_files::landing_files(
            git,
            repo,
            get("tip"),
            main_ref
        )),
        "judge" => json!(landing_files::referenced_by_the_judge(
            git,
            repo,
            get("commit"),
            &texts(&a["files"])
        )),
        "squash" => {
            let input = SquashLanded {
                task_id: get("task"),
                branch: a["branch"].as_str(),
                own_commits: &texts(&a["own"]),
            };
            json!(squash_landed::squash_landed_on_main(
                git, bridge, repo, &input, main_ref
            ))
        }
        "branchVerdict" => verdict(landing_verdict::classify_branch_landing(
            git,
            bridge,
            repo,
            get("branch"),
            main,
        )),
        "commitVerdict" => verdict(landing_verdict::classify_commit_landing(
            git,
            bridge,
            repo,
            get("commit"),
            main,
        )),
        "inTree" => json!(landing_verdict::content_already_in_tree(
            git,
            repo,
            get("range"),
            main_ref
        )),
        "lineKinds" => {
            let lines = texts(&a["lines"]);
            json!(lines
                .iter()
                .map(|l| (
                    landing_verdict::is_distinctive_line(l),
                    landing_verdict::is_substance_line(l)
                ))
                .collect::<Vec<_>>())
        }
        "mainLines" => {
            let mut lines: Vec<String> = landing_verdict::main_line_index(git, repo, main_ref)
                .into_iter()
                .collect();
            lines.sort();
            json!(lines)
        }
        "contentProof" => json!(task_landing_content_proof::content_proof(
            git,
            bridge,
            repo,
            get("commit"),
            main_ref,
            get("task")
        )
        .map(|p| json!({ "commit": p.commit, "repoPath": p.repo_path }))),
        "candidates" => {
            let rows = topics_server_core::rusqlite::Connection::open(get("db"))
                .map_err(|e| e.to_string())
                .and_then(|db| {
                    landing_candidates::list_landing_audit_candidates(&db, get("nowIso"))
                });
            json!(rows.ok().map(|rows| rows
                .into_iter()
                .map(|t| json!({ "id": t.id, "projectId": t.project_id, "deliveryBranch": t.delivery_branch, "deliveryCommit": t.delivery_commit, "status": t.status }))
                .collect::<Vec<_>>()))
        }
        "audit" => {
            let projects = OneRepo(repo.into());
            let wiring = landing_audit_pass::AuditWiring {
                runner: &LocalRunner,
                repos: bridge,
                text: bridge,
                board: bridge,
                projects: &projects,
            };
            if let Some(one) = a["one"].as_str() {
                landing_audit_pass::audit_one_landing(&wiring, one);
                return Value::Null;
            }
            let tasks: Vec<AuditTask> = a["tasks"]
                .as_array()
                .into_iter()
                .flatten()
                .map(audit_task)
                .collect();
            json!(landing_audit_pass::run_landing_audit(&wiring, &|| Ok(tasks.clone())).map(|s| json!({
                "checked": s.checked, "landed": s.landed, "unlanded": s.unlanded, "unverifiable": s.unverifiable, "superseded": s.superseded, "unpushed": s.unpushed,
            })))
        }
        "mergedPulls" => {
            let got = merged_pr_proof::fetch_merged_pull_requests(
                &LocalRunner,
                repo,
                get("slug"),
                get("branch"),
                std::time::Duration::from_secs(60),
            );
            let carries =
                merged_pr_proof::merged_pull_request_carries(&got, get("sha"), &|_, head| {
                    head == "descendant"
                });
            let list = got.as_ref().ok().map(|pulls| {
                pulls.iter().map(|p| json!({ "number": p.number, "mergeCommit": p.merge_commit, "headRefOid": p.head_ref_oid, "intoDefault": p.into_default })).collect::<Vec<_>>()
            });
            json!({ "list": list, "error": got.err(), "carries": carries })
        }
        "settle" => {
            let c = &a["card"];
            let card = MergedPrCandidate {
                id: text(&c["id"]).unwrap_or_default(),
                status: text(&c["status"]).unwrap_or_default(),
                landing_state: text(&c["landingState"]),
                branch: text(&c["branch"]).unwrap_or_default(),
                delivery_commit: text(&c["deliveryCommit"]),
                reopened_at: text(&c["reopenedAt"]),
                ..Default::default()
            };
            let pr = pull_request(&a["pr"]);
            let commit = pr.merge_commit.clone().unwrap_or_default();
            json!({
                "isCards": merged_pr_settle::merged_pr_is_cards(&card, &pr),
                "closed": merged_pr_settle::close_card_merged_on_github(bridge, &card, &pr, &commit, &|| "now".into()),
            })
        }
        "publish" => {
            let github: Arc<dyn port::DraftPullRequests> = Arc::new(bridge.clone());
            let open = |repo: &str, branch: &str, task: Option<&str>| {
                open_draft_pull_request(&github, bridge, memory, repo, branch, task)
            };
            let mode = match get("mode") {
                "publish-script" => PublishMode::PublishScript,
                "none" => PublishMode::None,
                _ => PublishMode::Github,
            };
            let publisher = Publisher {
                runner: &LocalRunner,
                branches: bridge,
                open_pull_request: &open,
                memory,
            };
            let delivery = Delivery {
                repo_path: a["repo"].as_str(),
                branch: get("branch"),
                mode,
                commit: a["commit"].as_str(),
                task_id: a["task"].as_str(),
            };
            let got = publisher.publish(&delivery, now);
            memory.wait_for_cleanups();
            json!({ "refusal": got.refusal, "prUrl": got.pull_request_url })
        }
        "inMain" => json!([
            released_delivery::commit_in_main(bridge, repo, get("commit")),
            released_delivery::branch_in_main(bridge, repo, get("branch")),
        ]),
        "forgetPublished" => Value::Null,
        other => json!({ "unknown": other }),
    }
}

fn main() {
    let (bridge, mut memory) = (Bridge::default(), PublishMemory::default());
    while let Some(request) = read_line() {
        // `resetPublishCachesForTests` of Bun: a new server's memory.
        if request["fn"] == "forgetPublished" {
            memory = PublishMemory::default();
        }
        write_line(&json!({ "result": answer(&bridge, &memory, &request) }));
    }
}
