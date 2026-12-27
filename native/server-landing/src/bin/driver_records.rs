//! Runs the records on a database for the parity tests. Not a server.
//!
//! One JSON message per line. The test sends `{ op, db, args }`; until the
//! `{ done }` or `{ refused }` of that call the driver may send `{ call, args }`
//! back, which the test answers from the real Bun functions with `{ reply }` or
//! `{ failed }`. A call may start another one: messages nest like a stack.

use std::collections::HashMap;
use std::io::{BufRead, Stdin, Write};
use std::path::Path;
use std::sync::Mutex;

use serde::Serialize;
use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::{Connection, OpenFlags};
use topics_server_landing::api::LandingState;
use topics_server_landing::ports::*;
use topics_server_landing::records::{
    boot, feedback, merge_note, path, pending, preview, sheet, DeliveryGenerations, LateNote,
    RecordError, Records, ReviewDecision, SystemDelivery,
};
use topics_server_landing::testing::LocalRunner;

struct Link {
    lines: Mutex<Stdin>,
    generations: DeliveryGenerations,
    late: Mutex<HashMap<u64, LateNote>>,
    author_sql: String,
    snapshot: &'static [&'static str],
}

fn send(message: &Value) {
    let mut out = std::io::stdout().lock();
    writeln!(out, "{message}")
        .and_then(|()| out.flush())
        .expect("the test is gone");
}

fn text(value: &Value, key: &str) -> String {
    value[key].as_str().unwrap_or("").to_string()
}

fn texts(value: &Value) -> Vec<String> {
    value
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

fn plain(value: impl Serialize) -> Value {
    serde_json::to_value(value).expect("plain data")
}

type Done = Result<Value, RecordError>;

impl Link {
    fn next(&self) -> Option<Value> {
        let mut line = String::new();
        let read = self
            .lines
            .lock()
            .unwrap()
            .lock()
            .read_line(&mut line)
            .unwrap();
        (read > 0).then(|| serde_json::from_str(&line).unwrap())
    }

    fn call(&self, name: &str, args: Value) -> Result<Value, String> {
        send(&json!({ "call": name, "args": args }));
        loop {
            let message = self.next().expect("the test is gone");
            if message.get("op").is_some() {
                self.run(&message);
            } else if let Some(error) = message["failed"].as_str() {
                return Err(error.to_string());
            } else {
                return Ok(message["reply"].clone());
            }
        }
    }

    fn ask(&self, name: &str, args: Value) -> Value {
        self.call(name, args).unwrap_or(Value::Null)
    }

    fn run(&self, message: &Value) {
        send(&match self.answer(message) {
            Ok(done) => json!({ "done": done }),
            Err(RecordError::Refused { code, message }) => {
                json!({ "refused": { "code": code, "message": message } })
            }
            Err(RecordError::Failed(why)) => json!({ "broken": why }),
        });
    }

    fn answer(&self, message: &Value) -> Done {
        let (op, a) = (text(message, "op"), &message["args"]);
        let opt = |key: &str| a[key].as_str();
        let id = opt("taskId").unwrap_or("");
        let on = |value: Value| Ok(value);
        // What needs no database.
        match op.as_str() {
            "renderDeliverySheet" => {
                let data = sheet::DeliverySheetData {
                    task_id: id.into(),
                    title: text(a, "title"),
                    branch: opt("branch").map(str::to_string),
                    files_changed: a["filesChanged"].as_i64(),
                    subtasks_done: a["subtasksDone"].as_i64().unwrap_or(0),
                    subtasks_total: a["subtasksTotal"].as_i64().unwrap_or(0),
                    labels: texts(&a["labels"]),
                    summary: opt("summary").map(|s| self.question_to_prose(s)),
                    uncommitted_files: a["uncommittedFiles"].as_i64(),
                };
                return on(json!(sheet::render_delivery_sheet(&data)));
            }
            "wrapText" => {
                return on(json!(sheet::wrap_text(
                    &text(a, "text"),
                    a["perLine"].as_u64().unwrap() as usize,
                    a["maxLines"].as_u64().unwrap() as usize
                )))
            }
            "deliverySheetPath" => {
                return on(json!(sheet::delivery_sheet_path(&text(a, "mediaDir"), id)))
            }
            "writeSheet" => {
                return on(json!(sheet::write_sheet(
                    Path::new(&text(a, "dir")),
                    id,
                    &text(a, "svg")
                )))
            }
            "mergedIntoNote" => {
                return on(json!(merge_note::merged_into_note(
                    &text(a, "id"),
                    &text(a, "title")
                )))
            }
            "mergedIntoOf" | "archivedSentence" => {
                let empty = vec![];
                let notes: Vec<_> = a["comments"]
                    .as_array()
                    .unwrap_or(&empty)
                    .iter()
                    .map(|c| (c["kind"].as_str(), c["content"].as_str()))
                    .collect();
                return on(if op == "archivedSentence" {
                    json!(merge_note::archived_sentence(&notes))
                } else {
                    json!(merge_note::merged_into(&notes)
                        .map(|(id, title)| json!({ "id": id, "title": title })))
                });
            }
            "pickFeedback" => {
                let thread: Vec<_> = a["thread"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|c| feedback::ThreadComment {
                        id: text(c, "id"),
                        author: text(c, "author"),
                        content: text(c, "content"),
                        kind: c["kind"].as_str().map(str::to_string),
                        origin: c["origin"].as_str().map(str::to_string),
                        created_at: text(c, "createdAt"),
                    })
                    .collect();
                return on(feedback_json(&feedback::pick_feedback(&thread)));
            }
            "unansweredFeedback" => {
                return on(feedback_json(&feedback::unanswered_feedback(
                    &feedback_items(&a["items"]),
                    &text(a, "summary"),
                )))
            }
            "formatFeedbackList" => {
                return on(json!(feedback::format_feedback_list(&feedback_items(
                    &a["items"]
                ))))
            }
            "rank" => {
                return on(json!(path::rank(
                    &a["values"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .filter_map(Value::as_i64)
                        .collect::<Vec<_>>(),
                    a["q"].as_f64().unwrap()
                )))
            }
            "chatPreviewCap" => return on(json!(preview::chat_preview_cap(opt("env")))),
            "refRetention" => return on(json!(boot::ref_retention_days(opt("env"), 30.0))),
            _ => {}
        }

        let file = text(message, "db");
        let mode = if op.contains("Pending") {
            OpenFlags::SQLITE_OPEN_READ_WRITE
        } else {
            OpenFlags::SQLITE_OPEN_READ_ONLY
        };
        let db = Connection::open_with_flags(&file, mode)?;
        db.busy_timeout(std::time::Duration::from_secs(5))?;
        let now = || {
            self.ask("now", json!({}))
                .as_str()
                .unwrap_or("")
                .to_string()
        };
        let records = Records {
            db: &db,
            board: self,
            rules: self,
            now: &now,
        };
        let stat = |a: &Value| {
            Some(DiffStat {
                files: a["filesChanged"].as_i64()?,
                insertions: a["insertions"].as_i64()?,
                deletions: a["deletions"].as_i64()?,
            })
        };
        let unit = |result: Result<(), RecordError>| result.map(|()| Value::Null);
        match op.as_str() {
            "deliverToReviewBySystem" => records.deliver_to_review_by_system(&SystemDelivery {
                task_id: id,
                reason: opt("reason").unwrap_or(""),
                cause: opt("cause"),
                next_move: opt("nextMove"),
                uncommitted_files: a["uncommittedFiles"].as_i64(),
                message_id: opt("messageId"),
                quiet_reason: a["quietReason"] == true,
                delivered_tip: opt("deliveredTip"),
            }),
            "retirePreview" => records.retire_preview(id, &text(a, "reason")),
            "sweepReviewPreviews" => on(json!(records.sweep_review_previews())),
            "recordDelivery" => unit(records.record_delivery(id, opt("branch"), opt("commit"), stat(&a["stat"]))),
            "setDeliveryStat" => Ok(json!(records.set_delivery_stat(id, stat(a).expect("numbers"))?)),
            "setDeliveryBranch" => unit(records.set_delivery_branch(id, &text(a, "branch"))),
            "rememberAttemptBranch" => unit(records.remember_attempt_branch(id, &text(a, "branch"))),
            "reviewDecision" => records.review_decision(&ReviewDecision { task_id: id, by: opt("by").unwrap_or(""), approve: a["decision"] == "approve", comment: opt("comment"), project_id: opt("projectId"), origin: opt("origin") }),
            "merge" => Ok(plain(records.merge_cards(id, &text(a, "intoTaskId"), &text(a, "by"), opt("projectId"))?)),
            "setLandIntent" => records.set_land_intent(id, opt("who"), a["inCi"] == true),
            "recordLandingState" => {
                let state: LandingState = serde_json::from_value(a["state"].clone()).expect("a landing state");
                unit(records.record_landing_state(id, state, &text(a, "checkedAt"), a["witnessed"] == true))
            }
            "settleLanded" => Ok(json!(records.settle_landed(id, opt("by"), &text(a, "reason"))?)),
            "countUnlanded" => Ok(json!(records.count_unlanded(opt("projectId"))?)),
            "proposeDeploy" => Ok(json!(records.propose_deploy(id, &text(a, "command"))?)),
            "beginDeploy" => Ok(json!(records.begin_deploy(id)?.map(|command| json!({ "command": command })))),
            "finishDeploy" => records.finish_deploy(id, a["ok"] == true, &text(a, "detail")),
            "hasFreshAgentComment" => Ok(json!(records.has_fresh_agent_comment(id)?)),
            "markReopened" => {
                records.mark_reopened(id, &text(a, "from"), &text(a, "to"), &text(a, "actor"), &text(a, "by"));
                on(Value::Null)
            }
            "settleReviewApproval" => {
                records.settle_review_approval(id, &text(a, "outcome"), &text(a, "by"), &text(a, "ts"), opt("comment"));
                on(Value::Null)
            }
            "annotateDeliveryClaims" => {
                let late = records.annotate_delivery_claims(id, opt("projectId"), &self.generations, self);
                let ticket = a["ticket"].as_u64().unwrap();
                let waits = late.is_some();
                self.late.lock().unwrap().extend(late.map(|note| (ticket, note)));
                on(json!(waits))
            }
            "finishLateNote" => {
                let note = self.late.lock().unwrap().remove(&a["ticket"].as_u64().unwrap());
                if let Some(note) = note {
                    records.finish_late_note(&note, &self.generations, &LocalRunner);
                }
                on(Value::Null)
            }
            "backfillDeliveries" => unit(records.backfill_deliveries(self)),
            "sweepUnpushedLands" => unit(records.sweep_unpushed_lands(self, &mut boot::Refusals::default())),
            "sweepMergedPullRequests" => unit(records.sweep_merged_pull_requests(self)),
            "runLandingAudit" => {
                records.run_landing_audit(self, a["days"].as_f64(), &|what| self.ask("quietSkip", json!(what)) == true);
                on(Value::Null)
            }
            "recordPathEvent" => {
                use path::PathEvent::*;
                let event = [Entered, CiGreen, Landed, Approved, ApprovedOverRed].into_iter().find(|e| Some(e.name()) == opt("event")).expect("an event");
                path::record_path_event(self, id, event);
                on(Value::Null)
            }
            "lastApprovalAt" => on(json!(path::last_approval_at(&db, id))),
            "lastForcedApprovalAt" => on(json!(path::last_forced_approval_at(&db, id))),
            "landingPathReport" => Ok(plain(path::landing_path_report(&db, a["now"].as_i64().unwrap(), a["days"].as_i64().unwrap_or(7), a["top"].as_u64().unwrap_or(10) as usize)?)),
            "findStalledCards" => {
                let queued = |project: &str, task: &str| self.ask("queued", json!([project, task])) == true;
                Ok(plain(path::find_stalled_cards(&db, a["now"].as_i64().unwrap(), &queued, a["limitMinutes"].as_i64().unwrap_or(path::STALL_MINUTES))?))
            }
            "collectFeedback" => Ok(feedback_json(&feedback::collect_feedback(&db, id)?)),
            "savePending" => {
                let body: Map<String, Value> = a["body"].as_object().cloned().unwrap_or_default();
                pending::save_pending_delivery(&db, &pending::PendingDelivery { task_id: id.into(), pathname: text(a, "pathname"), body, commit: opt("commit").map(str::to_string) });
                on(Value::Null)
            }
            "bumpPending" => on(json!(pending::bump_pending_delivery_round(&db, id))),
            "forgetPending" => {
                pending::forget_pending_delivery(&db, id);
                on(Value::Null)
            }
            "loadPending" => on(json!(pending::load_pending_deliveries(&db).into_iter().map(|p| json!({ "taskId": p.task_id, "pathname": p.pathname, "body": p.body, "commit": p.commit })).collect::<Vec<_>>())),
            other => Err(RecordError::Failed(format!("no such operation: {other}"))),
        }
    }
}

fn feedback_json(items: &[feedback::FeedbackItem]) -> Value {
    json!(items
        .iter()
        .map(|f| json!({ "tag": f.tag, "commentId": f.comment_id, "text": f.text }))
        .collect::<Vec<_>>())
}

fn feedback_items(value: &Value) -> Vec<feedback::FeedbackItem> {
    value
        .as_array()
        .unwrap()
        .iter()
        .map(|f| feedback::FeedbackItem {
            tag: text(f, "tag"),
            comment_id: text(f, "commentId"),
            text: text(f, "text"),
        })
        .collect()
}

impl TaskBoard for Link {
    fn write(&self, changes: &[BoardWrite<'_>]) -> Result<Vec<usize>, String> {
        serde_json::from_value(self.call("write", plain(changes))?).map_err(|e| e.to_string())
    }
    fn card(&self, id: &str) -> Option<Value> {
        Some(self.ask("card", json!(id))).filter(|v| !v.is_null())
    }
    fn card_with_counts(&self, id: &str) -> Option<Value> {
        Some(self.ask("cardWithCounts", json!(id))).filter(|v| !v.is_null())
    }
    fn card_in_full(&self, id: &str) -> Option<Value> {
        Some(self.ask("cardInFull", json!(id))).filter(|v| !v.is_null())
    }
    fn add_comment(&self, comment: &NewComment<'_>) -> Result<(), String> {
        self.call("addComment", plain(comment)).map(|_| ())
    }
    fn log_status(&self, event: &StatusEvent<'_>) {
        self.ask("logStatus", plain(event));
    }
    fn ask_parked_children(&self, id: &str) -> Option<Value> {
        Some(self.ask("askParkedChildren", json!(id))).filter(|v| !v.is_null())
    }
    fn has_active_children(&self, id: &str) -> bool {
        self.ask("hasActiveChildren", json!(id)) == true
    }
    fn child_left_flight(&self, parent: &str, by: &str) {
        self.ask("childLeftFlight", json!([parent, by]));
    }
    fn release_waits_on(&self, blocker: &str, at: &str) {
        self.ask("releaseWaits", json!([blocker, at]));
    }
    fn cap_review_bounce(&self, id: &str, to: &str, by: &str) -> Result<BounceVerdict, String> {
        let said = self.call("capReviewBounce", json!([id, to, by]))?;
        Ok(BounceVerdict {
            held: said["held"] == true,
            description: said["description"].as_str().map(str::to_string),
        })
    }
    fn agent_ask_on_thread(&self, id: &str) -> Option<String> {
        self.ask("agentAsk", json!(id)).as_str().map(str::to_string)
    }
    fn write_system_delivery_ask(&self, id: &str, ask: Option<&str>, fallback: Option<&str>) {
        self.ask("writeAsk", json!([id, ask, fallback]));
    }
    fn promote_review_preview(&self, id: &str) {
        self.ask("promotePreview", json!(id));
    }
    fn ensure_delivery_sheet(&self, id: &str) {
        self.ask("ensureSheet", json!(id));
    }
    fn duplicate_preview_of(&self, id: &str, preview: &str) -> Option<String> {
        self.ask("duplicatePreview", json!([id, preview]))
            .as_str()
            .map(str::to_string)
    }
    fn rejected_previews(&self, raw: Option<&str>) -> Vec<String> {
        texts(&self.ask("rejectedPreviews", json!(raw)))
    }
    fn notifications_seen(&self, id: &str) {
        self.ask("notificationsSeen", json!(id));
    }
    fn late_note_written(&self, id: &str, project: Option<&str>) {
        self.ask("lateNote", json!([id, project]));
    }
}

impl BoardRules for Link {
    fn agent_author_sql(&self) -> &str {
        &self.author_sql
    }
    fn status_event_enters(&self, content: &str, status: &str) -> bool {
        self.ask("statusEventEnters", json!([content, status])) == true
    }
    fn recorded_human(&self, by: &str) -> &'static str {
        if self.ask("recordedHuman", json!(by)) == "agent" {
            "agent"
        } else {
            "human"
        }
    }
    fn is_agent_working(&self, dispatch_state: Option<&str>) -> bool {
        self.ask("isAgentWorking", json!(dispatch_state)) == true
    }
    fn snapshot_columns(&self) -> &'static [&'static str] {
        self.snapshot
    }
    fn is_delivery_sheet(&self, path: &str) -> bool {
        self.ask("isDeliverySheet", json!(path)) == true
    }
    fn is_auto_preview(&self, path: &str) -> bool {
        self.ask("isAutoPreview", json!(path)) == true
    }
    fn question_to_prose(&self, content: &str) -> String {
        self.ask("questionToProse", json!(content))
            .as_str()
            .unwrap_or("")
            .to_string()
    }
}

impl ReportRoots for Link {
    fn root_for(&self, task: &str, project: Option<&str>, topic: Option<&str>) -> Option<String> {
        self.ask("rootFor", json!([task, project, topic]))
            .as_str()
            .map(str::to_string)
    }
    fn repo_roots(&self) -> Vec<String> {
        texts(&self.ask("repoRoots", json!({})))
    }
    fn project_dirs(&self) -> Vec<String> {
        texts(&self.ask("projectDirs", json!({})))
    }
    fn server_root(&self) -> String {
        self.ask("serverRoot", json!({}))
            .as_str()
            .unwrap_or("")
            .to_string()
    }
}

impl DeliverySources for Link {
    fn delivered_branch(&self, task: &str) -> Option<DeliveredBranch> {
        let said = self.ask("deliveredBranch", json!(task));
        said.is_object().then(|| DeliveredBranch {
            repo: text(&said, "repoPath"),
            branch: text(&said, "branch"),
        })
    }
    fn main_ref(&self, repo: &str) -> Option<String> {
        self.ask("mainRef", json!(repo))
            .as_str()
            .map(str::to_string)
    }
    fn own_commit(&self, repo: &str, branch: &str, main_ref: &str) -> Option<OwnCommit> {
        let said = self.ask("ownCommit", json!([repo, branch, main_ref]));
        said.is_object().then(|| OwnCommit {
            branch: text(&said, "branch"),
            commit: said["commit"].as_str().map(str::to_string),
        })
    }
    fn diff_stat(&self, repo: &str, branch: &str) -> Option<DiffStat> {
        let said = self.ask("diffStat", json!([repo, branch]));
        Some(DiffStat {
            files: said["filesChanged"].as_i64()?,
            insertions: said["insertions"].as_i64()?,
            deletions: said["deletions"].as_i64()?,
        })
    }
    fn keep_commit(&self, repo: &str, task: &str, commit: &str) {
        self.ask("keepCommit", json!([repo, task, commit]));
    }
}

impl BootPasses for Link {
    fn audit(&self) {
        self.ask("audit", json!({}));
    }
    fn projects(&self) -> Vec<String> {
        texts(&self.ask("projects", json!({})))
    }
    fn selectable_projects(&self) -> Vec<String> {
        texts(&self.ask("selectableProjects", json!({})))
    }
    fn project_id_for_path(&self, path: &str) -> String {
        self.ask("projectIdForPath", json!(path))
            .as_str()
            .unwrap_or("")
            .to_string()
    }
    fn prune_delivery_refs(
        &self,
        repo: &str,
        days: f64,
        life: &dyn Fn(&str) -> Result<CardLife, String>,
    ) -> Result<Option<(usize, usize)>, String> {
        let asked = texts(&self.call("cardsWithRefs", json!(repo))?);
        let lives: Vec<Value> = asked
            .iter()
            .map(|id| life(id).map(|l| json!([id, l.status, l.completed_at])))
            .collect::<Result<_, _>>()?;
        self.call("pruneRefs", json!([repo, days, lives]))
            .map(|_| None)
    }
    fn prune_carry_refs(&self, repo: &str) -> Result<usize, String> {
        self.call("pruneCarry", json!(repo)).map(|_| 0)
    }
    fn sweep_finished_branches(&self, repos: &[String], _: std::time::Duration) {
        self.ask("finishedBranches", json!(repos));
    }
    fn push_unpushed_mains(
        &self,
        repos: &[String],
        _: std::time::Duration,
        on_pushed: OnPushed<'_>,
    ) -> Vec<(String, Result<(), String>)> {
        let said = self.ask("pushMains", json!(repos));
        for pushed in said["pushed"].as_array().into_iter().flatten() {
            on_pushed(
                pushed[0].as_str().unwrap(),
                pushed[1].as_u64().unwrap() as usize,
            );
        }
        vec![]
    }
    fn judge_unpushed(
        &self,
        repo: &str,
        cards: &[(String, Option<String>)],
    ) -> Result<Vec<UnpushedVerdict>, String> {
        let said = self.call("judge", json!([repo, cards]))?;
        Ok(said
            .as_array()
            .into_iter()
            .flatten()
            .map(|v| match v.as_bool() {
                Some(true) => UnpushedVerdict::OnMain,
                Some(false) => UnpushedVerdict::NotOnMain,
                None => UnpushedVerdict::Unknown,
            })
            .collect())
    }
    fn settle_merged(&self, cards: &[MergedCard], closed: &mut dyn FnMut(&MergedCard)) {
        let merged = texts(&self.ask("settleMerged", plain(cards)));
        cards
            .iter()
            .filter(|c| merged.contains(&c.id))
            .for_each(closed);
    }
    fn broadcast(&self, frame: Value) {
        self.ask("broadcast", frame);
    }
}

fn main() {
    let mut link = Link {
        lines: Mutex::new(std::io::stdin()),
        generations: DeliveryGenerations::default(),
        late: Mutex::default(),
        author_sql: String::new(),
        snapshot: &[],
    };
    let Some(hello) = link.next() else { return };
    link.author_sql = text(&hello, "agentAuthorSql");
    let columns: Vec<&'static str> = texts(&hello["snapshotColumns"])
        .into_iter()
        .map(|c| &*c.leak())
        .collect();
    link.snapshot = columns.leak();
    while let Some(message) = link.next() {
        link.run(&message);
    }
}
