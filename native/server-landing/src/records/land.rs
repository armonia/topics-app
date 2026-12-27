//! `tasks/land.ts`: the decisions on a delivery, the merge of two cards, the
//! verdict of the landing and the deploy that follows it.

use std::collections::HashSet;

use serde::Serialize;
use serde_json::{json, Value};
use topics_server_core::rusqlite::params;

use super::merge_note::merged_into_note;
use super::path::{record_path_event, PathEvent};
use super::text::{js_trim, utf16_prefix};
use super::{full, get, int_of, is_null, rows, str_of, RecordError, Records};
use crate::api::LandingState;
use crate::ports::{BoardWrite, NewComment, StatusEvent, DEPLOY_ACTION_LABEL, STAGE_CI};

#[derive(Clone, Debug, Default)]
pub struct ReviewDecision<'a> {
    pub task_id: &'a str,
    pub by: &'a str,
    pub approve: bool,
    pub comment: Option<&'a str>,
    pub project_id: Option<&'a str>,
    /// Where the gesture came from (`TaskActionOrigin`).
    pub origin: Option<&'a str>,
}

/// What a merge of two cards moved.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeOutcome {
    pub survivor: Value,
    /// The absorbed card, archived with its receipt.
    pub merged: Value,
    pub moved_comments: usize,
    pub moved_children: usize,
    pub moved_blockers: usize,
}

fn no_land_intent() -> [(&'static str, Value); 3] {
    [
        ("land_intent", Value::Null),
        ("land_intent_at", Value::Null),
        ("land_intent_commit", Value::Null),
    ]
}

fn state_name(state: LandingState) -> &'static str {
    match state {
        LandingState::Landed => "landed",
        LandingState::Unlanded => "unlanded",
        LandingState::Unverifiable => "unverifiable",
        LandingState::Superseded => "superseded",
        LandingState::Unpushed => "unpushed",
    }
}

impl Records<'_> {
    fn note(&self, id: &str, author: &str, content: &str) {
        let author = if author.is_empty() { "system" } else { author };
        // A receipt is an extra: it never fails the operation.
        let _ = self.write(BoardWrite::Note {
            task_id: id,
            author,
            content,
            at: &(self.now)(),
        });
    }

    /// Approve or send back a card in review.
    pub fn review_decision(&self, decision: &ReviewDecision<'_>) -> Result<Value, RecordError> {
        let (id, by) = (decision.task_id, decision.by);
        let project = decision.project_id.filter(|p| !p.is_empty());
        let row = self.known(id)?;
        if project.is_some_and(|p| str_of(&row, "project_id") != Some(p)) {
            return Err(RecordError::no_task(id));
        }
        if str_of(&row, "status") != Some("review") {
            return Err(RecordError::refused(
                "invalid_transition",
                "task is not in review",
            ));
        }
        if decision.approve && self.board.has_active_children(id) {
            return Err(RecordError::refused(
                "open_subtasks",
                "task has open subtasks. Complete or archive them before approving it to done.",
            ));
        }
        let ts = (self.now)();
        let target = if decision.approve {
            "done"
        } else {
            "in_progress"
        };

        // The cap on bounces holds on this door too: the card stays in review with
        // the question for its owner. A person's own send back always passes.
        let capped = self
            .board
            .cap_review_bounce(id, target, by)
            .map_err(RecordError::Failed)?;
        // What the person wrote with the decision; a failure here fails the call.
        let say_it = || match decision.comment.filter(|c| !js_trim(c).is_empty()) {
            Some(comment) => {
                let said = NewComment {
                    task_id: id,
                    author: by,
                    content: comment.into(),
                    origin: decision.origin,
                    ..Default::default()
                };
                self.board.add_comment(&said).map_err(RecordError::Failed)
            }
            None => Ok(()),
        };
        if capped.held {
            say_it()?;
            self.set(
                id,
                vec![
                    ("description", json!(capped.description)),
                    ("updated_at", json!(ts)),
                ],
            )?;
            return self.card(id);
        }
        if capped.description.as_deref().unwrap_or("") != str_of(&row, "description").unwrap_or("")
        {
            self.set(
                id,
                vec![(
                    "description",
                    json!(capped.description.filter(|d| !d.is_empty())),
                )],
            )?;
        }

        self.settle_review_approval(
            id,
            if decision.approve {
                "approved"
            } else {
                "rejected"
            },
            by,
            &ts,
            decision.comment,
        );
        say_it()?;

        if decision.approve {
            let mut set = vec![
                ("status", json!(target)),
                ("completed_at", json!(ts)),
                ("dispatch_state", Value::Null),
                ("done_actor", json!(self.rules.recorded_human(by))),
                ("reopened_at", Value::Null),
                ("reopened_by", Value::Null),
                ("reopened_actor", Value::Null),
            ];
            // A closed card has no land pending.
            set.extend(no_land_intent());
            set.push(("updated_at", json!(ts)));
            self.set(id, set)?;
        } else {
            // The delivery that was refused becomes the prior one, unless main has it.
            let branch = str_of(&row, "delivery_branch");
            let landed = matches!(str_of(&row, "landing_state"), Some("landed" | "superseded"));
            let prior_branch = match branch {
                None => get(&row, "prior_branch"),
                Some(_) if landed => Value::Null,
                Some(branch) => json!(branch),
            };
            let past = match branch {
                None => get(&row, "past_delivery_branches"),
                Some(branch) => json!(format!(
                    "{} {branch}",
                    str_of(&row, "past_delivery_branches").unwrap_or("")
                )
                .trim_matches(' ')),
            };
            let dirty = if is_null(&row, "delivery_uncommitted_files") {
                get(&row, "prior_uncommitted_files")
            } else {
                Some(int_of(&row, "delivery_uncommitted_files"))
                    .filter(|n| *n != 0)
                    .into()
            };
            let commit = if is_null(&row, "delivery_commit") {
                get(&row, "prior_commit")
            } else {
                get(&row, "delivery_commit")
            };
            let mut set = vec![
                ("status", json!(target)),
                ("completed_at", Value::Null),
                ("dispatch_state", Value::Null),
                // A new cycle: the nudge at the end of a turn must be available again.
                ("dispatch_attempts", json!(0)),
                ("prior_branch", prior_branch),
                ("prior_commit", commit),
                ("past_delivery_branches", past),
                ("prior_uncommitted_files", dirty),
            ];
            set.extend(
                self.rules
                    .snapshot_columns()
                    .iter()
                    .map(|column| (*column, Value::Null)),
            );
            set.extend([
                ("landing_state", Value::Null),
                ("landing_checked_at", Value::Null),
                ("landing_witnessed", json!(0)),
                ("updated_at", json!(ts)),
            ]);
            self.set(id, set)?;
            self.mark_reopened(id, "review", target, self.rules.recorded_human(by), by);
            // The system's own bounces keep the decision to land, any other takes it back.
            if by != "system" {
                self.set(id, no_land_intent().into())?;
            }
        }
        // A stage left behind would decide where the next delivery lands.
        if !is_null(&row, "stage") || !is_null(&row, "human_ask") {
            self.set(id, vec![("stage", Value::Null), ("human_ask", Value::Null)])?;
        }
        self.board.log_status(&StatusEvent {
            task_id: id,
            from: "review",
            to: target,
            by,
            reason: None,
            origin: decision.origin,
        });
        self.board.notifications_seen(id);
        if decision.approve {
            if let Some(parent) = full(&row, "parent_task_id") {
                self.board.child_left_flight(parent, by);
            }
            self.board.release_waits_on(id, &ts);
        }
        self.card(id)
    }

    /// Merges two cards that say the same thing. Nothing is deleted: thread,
    /// subtasks and who waited pass to the survivor, the other is archived.
    pub fn merge_cards(
        &self,
        id: &str,
        into: &str,
        by: &str,
        project: Option<&str>,
    ) -> Result<MergeOutcome, RecordError> {
        let project = project.filter(|p| !p.is_empty());
        let on_board = |id: &str| -> Result<_, RecordError> {
            let row = self.known(id)?;
            if project.is_some_and(|p| str_of(&row, "project_id") != Some(p)) {
                return Err(RecordError::no_task(id));
            }
            Ok(row)
        };
        let (loser, winner) = (on_board(id)?, on_board(into)?);
        let forbidden = |why: &str| Err(RecordError::refused("invalid_transition", why));
        if id == into {
            return Err(RecordError::refused(
                "invalid_input",
                "una card non si fonde con se stessa",
            )); // allow-italian: refusal a person reads
        }
        if int_of(&loser, "archived") != 0 || int_of(&winner, "archived") != 0 {
            return forbidden("una card archiviata non si fonde"); // allow-italian: refusal a person reads
        }
        if str_of(&loser, "project_id") != str_of(&winner, "project_id") {
            return forbidden("le due card stanno su board diverse"); // allow-italian: refusal a person reads
        }
        // Archived under a live agent, its worktree would be orphaned.
        if full(&loser, "assigned_topic_id").is_some()
            || self
                .rules
                .is_agent_working(str_of(&loser, "dispatch_state"))
        {
            return forbidden("la card ha un agente vivo: falla arrivare in review, o parcheggiala, prima di fonderla");
            // allow-italian: refusal a person reads
        }
        // A survivor inside the subtree of the other would become its own parent.
        let inside: i64 = self.db.query_row(
            "WITH RECURSIVE subtree(id) AS (
               SELECT id FROM tasks WHERE id = ?
               UNION ALL
               SELECT t.id FROM tasks t JOIN subtree s ON t.parent_task_id = s.id
             )
             SELECT COUNT(*) AS c FROM subtree WHERE id = ?",
            params![id, into],
            |r| r.get(0),
        )?;
        if inside > 0 {
            return forbidden(
                "la superstite e' un sottotask della card da fondere: fondi al contrario",
            ); // allow-italian: refusal a person reads
        }
        // Whoever the survivor itself waits for keeps its pointer: moved, it would close a ring.
        let mut except = vec![into.to_string()];
        let mut seen = HashSet::from([into.to_string()]);
        let mut queue = vec![into.to_string()];
        while let Some(at) = queue.pop() {
            for row in rows(
                self.db,
                "SELECT blocker_id AS b FROM task_dependencies WHERE task_id = ?",
                [&at],
            )? {
                let Some(blocker) = full(&row, "b").map(str::to_string) else {
                    continue;
                };
                if seen.insert(blocker.clone()) {
                    except.push(blocker.clone());
                    queue.push(blocker);
                }
            }
        }

        let ts = (self.now)();
        let counts = self
            .board
            .write(&[
                // Before the archive: its cascade would take the children along.
                BoardWrite::Children {
                    from: id,
                    to: into,
                    at: &ts,
                },
                BoardWrite::Thread { from: id, to: into },
                // An archived blocker reads as done: who waited would start.
                BoardWrite::Waiting {
                    from: id,
                    to: into,
                    except,
                    at: &ts,
                },
                BoardWrite::Card {
                    id: into,
                    set: vec![
                        ("blocked_by_task_id", Value::Null),
                        ("updated_at", json!(ts)),
                    ],
                    only_if: vec![("blocked_by_task_id", json!(id))],
                },
                BoardWrite::ArchiveSubtree { id, at: &ts },
                BoardWrite::SettleApprovals {
                    task_id: id,
                    outcome: "expired",
                    by: "system",
                    comment: None,
                    at: &ts,
                },
                BoardWrite::Card {
                    id: into,
                    set: vec![("updated_at", json!(ts))],
                    only_if: vec![],
                },
            ])
            .map_err(RecordError::Failed)?;
        let [children, comments, blockers, ..] = counts.as_slice() else {
            return Err(RecordError::Failed(
                "the board did not count the merge".into(),
            ));
        };

        let short = |id: &str| utf16_prefix(id, 8);
        let also = match blockers {
            0 => String::new(),
            1 => " Anche 1 card che aspettava quella ora aspetta questa.".into(), // allow-italian: thread note a person reads
            n => format!(" Anche {n} card che aspettavano quella ora aspettano questa."), // allow-italian: thread note a person reads
        };
        let title = str_of(&loser, "text").unwrap_or("");
        self.note(
            into,
            by,
            &format!(
                "Assorbita la card {}, «{title}». Commenti e sottotask sono qui.{also}",
                short(id)
            ),
        ); // allow-italian: thread note a person reads
        self.note(
            id,
            by,
            &merged_into_note(&short(into), str_of(&winner, "text").unwrap_or("")),
        );
        Ok(MergeOutcome {
            survivor: self
                .board
                .card_with_counts(into)
                .ok_or_else(|| RecordError::no_task(into))?,
            merged: self.card(id)?,
            moved_comments: *comments,
            moved_children: *children,
            moved_blockers: *blockers,
        })
    }

    /// Who decided to land the card (`human` or `auto`), or nobody any more.
    pub fn set_land_intent(
        &self,
        id: &str,
        who: Option<&str>,
        in_ci: bool,
    ) -> Result<Value, RecordError> {
        let row = self.known(id)?;
        let ts = (self.now)();
        let Some(who) = who else {
            let stage = if str_of(&row, "stage") == Some(STAGE_CI) {
                Value::Null
            } else {
                get(&row, "stage")
            };
            let mut set: Vec<_> = no_land_intent().into();
            set.extend([("stage", stage), ("updated_at", json!(ts))]);
            self.set(id, set)?;
            return self.card(id);
        };
        // A person's decision is never downgraded to the machine's.
        let who = if str_of(&row, "land_intent") == Some("human") {
            "human"
        } else {
            who
        };
        if full(&row, "land_intent_at").is_none() {
            record_path_event(self.board, id, PathEvent::Entered);
        }
        let since = if is_null(&row, "land_intent_at") {
            json!(ts)
        } else {
            get(&row, "land_intent_at")
        };
        self.set(
            id,
            vec![
                ("land_intent", json!(who)),
                ("land_intent_at", since),
                ("land_intent_commit", get(&row, "delivery_commit")),
                ("updated_at", json!(ts)),
            ],
        )?;
        if in_ci && str_of(&row, "status") == Some("review") {
            self.set(
                id,
                vec![("stage", json!(STAGE_CI)), ("human_ask", Value::Null)],
            )?;
        }
        self.card(id)
    }

    /// The verdict on main. `witnessed` only rises here: a pass that deduces does
    /// not lower what a land saw.
    pub fn record_landing_state(
        &self,
        id: &str,
        state: LandingState,
        checked_at: &str,
        witnessed: bool,
    ) -> Result<(), RecordError> {
        let landed = state == LandingState::Landed;
        let first = landed
            && self
                .row(id)?
                .is_none_or(|r| str_of(&r, "landing_state") != Some("landed"));
        let mut set = vec![
            ("landing_state", json!(state_name(state))),
            ("landing_checked_at", json!(checked_at)),
        ];
        if witnessed {
            set.push(("landing_witnessed", json!(1)));
        }
        self.set(id, set)?;
        if first {
            record_path_event(self.board, id, PathEvent::Landed);
        }
        Ok(())
    }

    /// Closes a card whose work is on main. `None` when there is no such card.
    pub fn settle_landed(
        &self,
        id: &str,
        by: Option<&str>,
        reason: &str,
    ) -> Result<Option<Value>, RecordError> {
        let Some(row) = self.row(id)? else {
            return Ok(None);
        };
        let status = str_of(&row, "status").unwrap_or("");
        if status == "done"
            && is_null(&row, "dispatch_state")
            && is_null(&row, "dispatch_deferred_until")
        {
            return self.card(id).map(Some);
        }
        let ts = (self.now)();
        let quiet = [
            ("dispatch_state", Value::Null),
            ("dispatch_error", Value::Null),
            ("dispatch_deferred_until", Value::Null),
            ("updated_at", json!(ts)),
        ];
        // Open steps keep it open here as on every other door. The merge did
        // happen, so the retry window goes: no agent must redo what main has.
        if status != "done" && self.board.has_active_children(id) {
            self.set(id, quiet.into())?;
            return self.card(id).map(Some);
        }
        let mut set: Vec<_> = quiet.into();
        set.extend([
            ("status", json!("done")),
            (
                "completed_at",
                if is_null(&row, "completed_at") {
                    json!(ts)
                } else {
                    get(&row, "completed_at")
                },
            ),
            // A person who closed it stays the one who closed it.
            (
                "done_actor",
                if is_null(&row, "done_actor") {
                    json!("system")
                } else {
                    get(&row, "done_actor")
                },
            ),
            ("reopened_at", Value::Null),
            ("reopened_by", Value::Null),
            ("reopened_actor", Value::Null),
        ]);
        self.set(id, set)?;
        let by = by.unwrap_or("system");
        self.settle_review_approval(id, "approved", by, &ts, None);
        self.board.release_waits_on(id, &ts);
        if status != "done" {
            self.board.log_status(&StatusEvent {
                task_id: id,
                from: status,
                to: "done",
                by,
                reason: Some(reason),
                origin: None,
            });
        }
        self.card(id).map(Some)
    }

    pub fn count_unlanded(&self, project: Option<&str>) -> Result<i64, RecordError> {
        let project = project.filter(|p| !p.is_empty());
        let sql = "SELECT COUNT(*) AS n FROM tasks WHERE archived = 0 AND landing_state = 'unlanded' AND (?1 IS NULL OR project_id = ?1)";
        Ok(self.db.query_row(sql, [project], |r| r.get(0))?)
    }

    /// Offers the deploy command of the board. It never starts by itself.
    pub fn propose_deploy(&self, id: &str, command: &str) -> Result<Option<Value>, RecordError> {
        if self.row(id)?.is_none() {
            return Ok(None);
        }
        let command = js_trim(command);
        if command.is_empty() {
            return self.card(id).map(Some);
        }
        self.set(
            id,
            vec![
                ("deploy_state", json!("proposed")),
                ("deploy_command_at_propose", json!(command)),
                ("updated_at", json!((self.now)())),
            ],
        )?;
        self.say(NewComment {
            task_id: id,
            author: "system",
            content: format!("Board configurata per il deploy: `{command}`. Non parte da solo: conferma con il bottone qui sotto per lanciarlo nel checkout main."), // allow-italian: thread note a person reads
            question_options: vec![DEPLOY_ACTION_LABEL],
            ..Default::default()
        });
        self.card(id).map(Some)
    }

    /// Claims the proposed deploy: the command, once, however many clicks.
    pub fn begin_deploy(&self, id: &str) -> Result<Option<String>, RecordError> {
        let Some(row) = self.row(id)? else {
            return Ok(None);
        };
        let command = js_trim(str_of(&row, "deploy_command_at_propose").unwrap_or(""));
        if command.is_empty() {
            return Ok(None);
        }
        let claimed = self.write(BoardWrite::Card {
            id,
            set: vec![
                ("deploy_state", json!("running")),
                ("updated_at", json!((self.now)())),
            ],
            only_if: vec![("deploy_state", json!("proposed"))],
        })?;
        Ok((claimed == 1).then(|| command.to_string()))
    }

    pub fn finish_deploy(&self, id: &str, ok: bool, detail: &str) -> Result<Value, RecordError> {
        self.known(id)?;
        self.set(
            id,
            vec![
                (
                    "deploy_state",
                    json!(if ok { "deployed" } else { "failed" }),
                ),
                ("updated_at", json!((self.now)())),
            ],
        )?;
        let content = if ok {
            format!("Deploy eseguito.\n\n{detail}")
        } else {
            format!("Deploy fallito.\n\n{detail}")
        }; // allow-italian: thread note a person reads
        self.say(NewComment {
            task_id: id,
            author: "system",
            content,
            ..Default::default()
        });
        self.card(id)
    }
}
