//! `tasks/delivery.ts`: the doors a delivery enters review by when the agent is
//! gone, and the snapshot of what was delivered.

use std::time::SystemTime;

use serde_json::{json, Value};
use topics_server_core::js;

use super::text::js_trim;
use super::{full, get, int_of, is_null, rows, str_of, RecordError, Records, Row};
use crate::ports::{
    BoardWrite, DiffStat, NewComment, StatusEvent, SAME_TIP_BOUNCE_CAP, VISIBLE_PREVIEW_BOUNCE_CAP,
};

const MIN: i64 = 60_000;

/// What the end of a turn says of the delivery it hands over.
#[derive(Clone, Debug, Default)]
pub struct SystemDelivery<'a> {
    pub task_id: &'a str,
    pub reason: &'a str,
    /// Why the system delivers, as a key (`delivered_reason`).
    pub cause: Option<&'a str>,
    pub next_move: Option<&'a str>,
    /// `None` = nobody could count them, which is not zero.
    pub uncommitted_files: Option<i64>,
    pub message_id: Option<&'a str>,
    pub quiet_reason: bool,
    pub delivered_tip: Option<&'a str>,
}

/// Columns every way back to the queue clears.
fn released(state: Value, error: Value, until: Value) -> Vec<(&'static str, Value)> {
    vec![
        ("assigned_topic_id", Value::Null),
        ("assigned_agent_id", Value::Null),
        ("status", json!("todo")),
        ("dispatch_state", state),
        ("dispatch_error", error),
        ("wait_streak", json!(0)),
        ("wait_reason", Value::Null),
        ("wait_since", Value::Null),
        ("dispatch_deferred_until", until),
    ]
}

/// `past_delivery_branches` when `delivery_branch` is about to become `new`: the
/// outgoing branch is kept once, and not at all when it is written again.
fn remember_replaced(row: &Row, new: Option<&str>) -> Value {
    let past = str_of(row, "past_delivery_branches").unwrap_or("");
    match str_of(row, "delivery_branch") {
        Some(old) if old != new.unwrap_or("") && !lists(past, old) => {
            json!(format!("{past} {old}").trim_matches(' '))
        }
        _ => get(row, "past_delivery_branches"),
    }
}

/// Is `name` one of the words of a space separated list.
fn lists(list: &str, name: &str) -> bool {
    format!(" {list} ").contains(&format!(" {name} "))
}

impl Records<'_> {
    /// A comment that is allowed to fail.
    pub(super) fn say(&self, comment: NewComment<'_>) {
        if let Err(error) = self.board.add_comment(&comment) {
            eprintln!(
                "[records] comment on {} not written: {error}",
                comment.task_id
            );
        }
    }

    /// The last plain comment of the agent becomes the delivery, when the thread
    /// holds none: card, sheet and drawer all look for that kind.
    fn promote_last_agent_word(&self, task: &str) {
        let last = || -> Result<Option<String>, RecordError> {
            if !rows(
                self.db,
                "SELECT 1 FROM task_comments WHERE task_id = ? AND kind = 'delivery' LIMIT 1",
                [task],
            )?
            .is_empty()
            {
                return Ok(None);
            }
            let sql = format!(
                "SELECT id FROM task_comments
                  WHERE task_id = ? AND {} AND kind = 'comment' AND TRIM(content) <> ''
                  ORDER BY created_at DESC, rowid DESC LIMIT 1",
                self.rules.agent_author_sql()
            );
            Ok(rows(self.db, &sql, [task])?
                .first()
                .and_then(|r| str_of(r, "id"))
                .map(str::to_string))
        };
        if let Ok(Some(id)) = last() {
            let _ = self.write(BoardWrite::CommentKind {
                id: &id,
                kind: "delivery",
            });
        }
    }

    /// Back to the queue, from a door that found the card not ready for review.
    fn requeue(
        &self,
        row: &Row,
        id: &str,
        set: Vec<(&'static str, Value)>,
    ) -> Result<(), RecordError> {
        self.set(id, set)?;
        let from = str_of(row, "status").unwrap_or("");
        if from != "todo" {
            self.board.log_status(&StatusEvent {
                task_id: id,
                from,
                to: "todo",
                by: "dispatcher",
                ..Default::default()
            });
        }
        Ok(())
    }

    /// The turn is over and the system carries the card to review, unless one of
    /// the guards says there is nothing to review yet.
    pub fn deliver_to_review_by_system(
        &self,
        delivery: &SystemDelivery<'_>,
    ) -> Result<Value, RecordError> {
        let id = delivery.task_id;
        let row = self.known(id)?;
        let status = str_of(&row, "status").unwrap_or("");
        // A run that reports after the card was closed does not reopen it.
        if status == "done" {
            return self.card(id);
        }
        let ts = (self.now)();
        let service = |content: String| NewComment {
            task_id: id,
            author: "system",
            kind: Some("service"),
            message_id: delivery.message_id,
            content,
            ..Default::default()
        };

        // The commit just sent back, handed in again without a word: no work was
        // done. Once back to todo, the second time a person decides.
        let same_tip = delivery
            .delivered_tip
            .is_some_and(|tip| !tip.is_empty() && full(&row, "prior_commit") == Some(tip))
            && !self.has_fresh_agent_comment(id)?;
        let bounces = int_of(&row, "same_tip_bounces");
        if same_tip && bounces + 1 < SAME_TIP_BOUNCE_CAP {
            let mut set = released(Value::Null, Value::Null, Value::Null);
            set.extend([
                ("same_tip_bounces", json!(bounces + 1)),
                ("updated_at", json!(ts)),
            ]);
            self.requeue(&row, id, set)?;
            self.mark_reopened(id, status, "todo", "system", "dispatcher");
            self.say(service("Il turno ha riconsegnato lo stesso commit di prima, senza commit nuovi e senza resoconto: non apro la review. Torna in lavorazione: leggi il motivo del rimando, fai le modifiche e commenta cosa hai cambiato.".into())); // allow-italian: thread note a person reads
            return self.card(id);
        }
        if same_tip {
            self.set(id, vec![("same_tip_bounces", json!(0))])?;
            self.say(NewComment {
                task_id: id,
                author: "system",
                kind: Some("comment"),
                content: "Nessun lavoro fatto: anche il secondo turno ha riconsegnato lo stesso commit rimandato, senza resoconto.".into(), // allow-italian: thread note a person reads
                ..Default::default()
            });
        } else if bounces > 0 {
            self.set(id, vec![("same_tip_bounces", json!(0))])?;
        }

        // A parent with open steps cannot be approved. Only parked ones: that is a
        // question for the person. Otherwise the card waits in the queue, with its
        // attempt given back and a window, so it is not claimed again at once.
        if let Some(asked) = self.board.ask_parked_children(id) {
            return Ok(asked);
        }
        if self.board.has_active_children(id) {
            let note = "In attesa dei sottotask ancora aperti: torno in coda e riparto quando hanno finito."; // allow-italian: thread note a person reads
            let attempts = if is_null(&row, "dispatch_attempts") {
                Value::Null
            } else {
                json!((int_of(&row, "dispatch_attempts") - 1).max(0))
            };
            let mut set = released(
                json!("waiting"),
                json!(note),
                json!(self.later(&ts, 10 * MIN)),
            );
            set.extend([("dispatch_attempts", attempts), ("updated_at", json!(ts))]);
            self.requeue(&row, id, set)?;
            if !js_trim(delivery.reason).is_empty() {
                self.say(service(format!("{}\n\n{note}", delivery.reason)));
            }
            return self.card(id);
        }

        // A card that changes the interface with no real picture: nobody could judge it.
        let labels = rows(
            self.db,
            "SELECT label FROM task_labels WHERE task_id = ?",
            [id],
        )?;
        let visible = labels
            .iter()
            .any(|l| str_of(l, "label") == Some("visibile")); // allow-italian: stored label of the board
        let preview = js_trim(str_of(&row, "preview_image").unwrap_or(""));
        if visible && (preview.is_empty() || self.rules.is_delivery_sheet(preview)) {
            return self.bounce_without_picture(&row, id, &ts, &service);
        }

        if !js_trim(delivery.reason).is_empty() {
            let content = match delivery.next_move.map(js_trim).filter(|m| !m.is_empty()) {
                Some(next) => format!("{}\n\n{next}", delivery.reason),
                None => delivery.reason.to_string(),
            };
            self.say(NewComment {
                task_id: id,
                author: "system",
                content,
                message_id: delivery.message_id,
                quiet: delivery.quiet_reason,
                ..Default::default()
            });
        }
        self.promote_last_agent_word(id);
        // Written last: the card shows the last word of the thread.
        if !self.has_fresh_agent_comment(id)? {
            self.say(NewComment {
                task_id: id,
                author: "system",
                kind: Some("comment"),
                content:
                    "Consegna senza riassunto: il turno e' finito prima che l'agente commentasse."
                        .into(), // allow-italian: thread note a person reads
                ..Default::default()
            });
        }
        // The topic stays: a rejection resumes that agent. The uncommitted count
        // travels with the transition, the sheet below draws it.
        self.set(
            id,
            vec![
                ("status", json!("review")),
                ("dispatch_state", json!("needs_input")),
                ("dispatch_error", Value::Null),
                ("wait_streak", json!(0)),
                ("wait_reason", Value::Null),
                ("wait_since", Value::Null),
                ("review_at", json!(ts)),
                (
                    "delivery_uncommitted_files",
                    json!(delivery.uncommitted_files),
                ),
                ("prior_uncommitted_files", Value::Null),
                ("delivered_by", json!("system")),
                ("delivered_reason", json!(delivery.cause)),
                ("updated_at", json!(ts)),
            ],
        )?;
        if status != "review" {
            self.board.log_status(&StatusEvent {
                task_id: id,
                from: status,
                to: "review",
                by: "dispatcher",
                ..Default::default()
            });
        }
        self.mark_reopened(id, status, "review", "system", "dispatcher");
        self.board.write_system_delivery_ask(
            id,
            self.board.agent_ask_on_thread(id).as_deref(),
            delivery.next_move,
        );
        // One already pending is fine.
        let _ = self.write(BoardWrite::OpenApproval {
            task_id: id,
            from_status: status,
            at: &ts,
        });
        self.board.promote_review_preview(id);
        self.card(id)
    }

    /// Back for another turn; past the cap to this machine, which has the browser,
    /// and there with a window. Never to backlog, where nobody picks it up.
    fn bounce_without_picture<'c>(
        &self,
        row: &Row,
        id: &str,
        ts: &str,
        service: &dyn Fn(String) -> NewComment<'c>,
    ) -> Result<Value, RecordError> {
        let bounces = int_of(row, "visible_preview_bounces") + 1;
        let capped = bounces >= VISIBLE_PREVIEW_BOUNCE_CAP;
        let waits = capped && int_of(row, "stay_local") != 0;
        let note = if waits {
            "Card visibile (tocca client/src) ancora senza foto prima/dopo su questa macchina: resta in Todo in attesa, riprovo tra un'ora.".to_string()
        // allow-italian: thread note a person reads
        } else if capped {
            format!("Card visibile (tocca client/src) senza foto prima/dopo dopo {bounces} giri: i nodi senza browser non possono farla, quindi la instrado su questa macchina, che ha il browser.")
        // allow-italian: thread note a person reads
        } else {
            "Card visibile (tocca client/src) senza foto prima/dopo: non entra in review così, torna in coda per un altro turno.".to_string()
            // allow-italian: thread note a person reads
        };
        let (state, until) = if waits {
            (json!("waiting"), json!(self.later(ts, 60 * MIN)))
        } else {
            (Value::Null, Value::Null)
        };
        let mut set = released(state, json!(note), until);
        set.push(("visible_preview_bounces", json!(bounces)));
        if capped {
            set.extend([("stay_local", json!(1)), ("machine_id", Value::Null)]);
        }
        set.push(("updated_at", json!(ts)));
        self.requeue(row, id, set)?;
        self.mark_reopened(
            id,
            str_of(row, "status").unwrap_or(""),
            "todo",
            "system",
            "dispatcher",
        );
        self.say(service(if capped {
            note
        } else {
            format!("{note} Allega update_task(previewImage=<path assoluto>) con la foto prima/dopo, poi richiedi di nuovo lo status review.") // allow-italian: thread note a person reads
        }));
        self.card(id)
    }

    /// Takes a false preview off the card, with the reason, and remembers it so
    /// that the promotion pass does not fish it out of the thread again.
    pub fn retire_preview(&self, id: &str, reason: &str) -> Result<Value, RecordError> {
        let row = self.known(id)?;
        let current = str_of(&row, "preview_image");
        // A sheet is the server's own drawing, not a false photo.
        if current.is_some_and(|path| self.rules.is_delivery_sheet(path)) {
            return self.card(id);
        }
        let mut rejected = self
            .board
            .rejected_previews(str_of(&row, "preview_rejected"));
        let path = js_trim(current.unwrap_or(""));
        if !path.is_empty() && !rejected.iter().any(|p| p == path) {
            rejected.push(path.to_string());
        }
        let reason = Some(js_trim(reason)).filter(|r| !r.is_empty());
        self.set(
            id,
            vec![
                ("preview_image", Value::Null),
                ("preview_rejected", json!(js::stringify(&json!(rejected)))),
                ("preview_retired_at", json!((self.now)())),
                ("preview_retired_reason", json!(reason)),
                ("updated_at", json!((self.now)())),
            ],
        )?;
        self.card(id)
    }

    /// Gives every card in review a preview: sheets are redrawn (their numbers
    /// land later), a shot identical to another card's older one is retired.
    /// Returns how many blind cards have one again.
    pub fn sweep_review_previews(&self) -> usize {
        let sql = "SELECT id, COALESCE(TRIM(preview_image), '') AS preview FROM tasks WHERE status = 'review' AND COALESCE(archived, 0) = 0";
        let taken = |path: &str| {
            std::fs::metadata(path)
                .and_then(|m| m.modified())
                .unwrap_or(SystemTime::UNIX_EPOCH)
        };
        let mut covered = 0;
        for row in rows(self.db, sql, []).unwrap_or_default() {
            let (Some(id), Some(preview)) = (str_of(&row, "id"), str_of(&row, "preview")) else {
                continue;
            };
            if preview.is_empty() {
                // Real evidence first: the sheet is the last branch of that promotion.
                self.board.promote_review_preview(id);
                match self.row(id) {
                    Ok(after) => {
                        covered += usize::from(after.is_some_and(|r| {
                            !js_trim(str_of(&r, "preview_image").unwrap_or("")).is_empty()
                        }))
                    }
                    Err(_) => return 0,
                }
            } else if self.rules.is_delivery_sheet(preview) {
                self.board.ensure_delivery_sheet(id);
            } else if self.rules.is_auto_preview(preview) {
                // The two cards are duplicates of each other: the older shot stays.
                let Some(twin) = self.board.duplicate_preview_of(id, preview) else {
                    continue;
                };
                if taken(preview) > taken(&twin) {
                    let reason = "Anteprima automatica identica a quella di un'altra card: e' l'app nello stesso stato, non una prova di questa consegna."; // allow-italian: reason shown on the card
                    if self.retire_preview(id, reason).is_ok() {
                        self.board.ensure_delivery_sheet(id);
                    }
                }
            }
        }
        covered
    }

    /// A new delivery: any verdict on the previous one falls, and so do its
    /// numbers when these could not be measured.
    pub fn record_delivery(
        &self,
        id: &str,
        branch: Option<&str>,
        commit: Option<&str>,
        stat: Option<DiffStat>,
    ) -> Result<(), RecordError> {
        let Some(row) = self.row(id)? else {
            return Ok(());
        };
        let branch = branch.filter(|b| !b.is_empty());
        self.set(
            id,
            vec![
                ("past_delivery_branches", remember_replaced(&row, branch)),
                ("delivery_branch", json!(branch)),
                ("delivery_commit", json!(commit.filter(|c| !c.is_empty()))),
                ("landing_state", Value::Null),
                ("landing_checked_at", Value::Null),
                ("landing_witnessed", json!(0)),
                ("prior_uncommitted_files", Value::Null),
                ("delivery_files_changed", json!(stat.map(|s| s.files))),
                ("delivery_insertions", json!(stat.map(|s| s.insertions))),
                ("delivery_deletions", json!(stat.map(|s| s.deletions))),
            ],
        )?;
        Ok(())
    }

    /// Only the numbers, and only when there are none: the delivery is the same,
    /// so its verdict stays.
    pub fn set_delivery_stat(&self, id: &str, stat: DiffStat) -> Result<bool, RecordError> {
        let touched = self.write(BoardWrite::Card {
            id,
            set: vec![
                ("delivery_files_changed", json!(stat.files)),
                ("delivery_insertions", json!(stat.insertions)),
                ("delivery_deletions", json!(stat.deletions)),
            ],
            only_if: vec![("delivery_files_changed", Value::Null)],
        })?;
        if touched == 0 {
            return Ok(false);
        }
        // The sheet shows these numbers: who writes them redraws it.
        self.board.ensure_delivery_sheet(id);
        Ok(true)
    }

    /// Only the address of the work, before its folder goes away.
    pub fn set_delivery_branch(&self, id: &str, branch: &str) -> Result<(), RecordError> {
        let Some(row) = self.row(id)? else {
            return Ok(());
        };
        self.set(
            id,
            vec![
                (
                    "past_delivery_branches",
                    remember_replaced(&row, Some(branch)),
                ),
                ("delivery_branch", json!(branch)),
            ],
        )?;
        Ok(())
    }

    pub fn remember_attempt_branch(&self, id: &str, branch: &str) -> Result<(), RecordError> {
        let name = js_trim(branch);
        let Some(row) = self.row(id)?.filter(|_| !name.is_empty()) else {
            return Ok(());
        };
        let past = str_of(&row, "past_delivery_branches").unwrap_or("");
        if str_of(&row, "delivery_branch") != Some(name) && !lists(past, name) {
            self.set(
                id,
                vec![(
                    "past_delivery_branches",
                    json!(format!("{past} {name}").trim_matches(' ')),
                )],
            )?;
        }
        Ok(())
    }
}
