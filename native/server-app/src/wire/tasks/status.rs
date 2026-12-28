//! `StatusPorts` for the board.

use std::process::{Command, Stdio};

use serde_json::{json, Value};
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};
use topics_server_review::checks::api::{cap_review_bounce, BounceMove, CapOutcome};
use topics_server_review::evidence::api::{open_review_thread, read_review_thread_config, read_thread_media, run_zone_check, ReviewThreadCard, ZoneCheckOutcome};
use topics_server_core::reconciler_mode::is_reconciler_on;
use topics_server_review::ports::checks::{BounceDesk, CountedRound};
use topics_server_tasks::bounce_rounds::{self, Counted};
use topics_server_tasks::ports::{BounceCap, Clock, QueryPorts, StatusPorts, ZoneRed};
use topics_server_tasks::pure::comment_author::{recorded_actor, GUEST_AUTHOR_PREFIX};
use topics_server_tasks::side::cards::workflow::read_workflow_rules;
use topics_server_tasks::{AddCommentArgs, TaskService};

use super::around::not_wired;
use super::Board;
use crate::wire::review::ReviewHost;

/// Everything the review bounce cap asks, on the connection of the move.
struct Desk<'a> {
    board: &'a Board,
    db: &'a Connection,
}

impl BounceDesk for Desk<'_> {
    fn recorded_actor(&self, actor: &str, by: Option<&str>) -> String {
        recorded_actor(actor, by).to_string()
    }
    fn reviewer_covers(&self, project_id: &str) -> Result<Vec<String>, String> {
        read_workflow_rules(self.db, project_id).map(|r| r.reviewer_covers).map_err(|e| e.to_string())
    }
    fn owner_name(&self) -> String {
        // Bun's fallback is a person's name; here it is the role.
        self.board.owner_names().into_iter().next().unwrap_or_else(|| "owner".into())
    }
    fn add_service_comment(&self, task_id: &str, content: &str) -> Result<(), String> {
        let args = AddCommentArgs {
            task_id: task_id.into(),
            author: "system".into(),
            content: content.into(),
            kind: Some("service".into()),
            ..Default::default()
        };
        TaskService::new(self.db, self.board).add_comment(&args).map(drop).map_err(|e| e.to_string())
    }
    /// `setLandIntent({ who: null })`.
    fn clear_land_intent(&self, task_id: &str) -> Result<(), String> {
        topics_server_tasks::rows::clear_land_intent(self.db, task_id, &self.board.now()).map(drop).map_err(|e| e.to_string())
    }
    fn count_round(&self, task_id: &str, project_id: &str, signer: &str, reason: Option<&str>) -> Result<Option<CountedRound>, String> {
        if !is_reconciler_on(self.db, project_id) {
            return Ok(None);
        }
        let comments = TaskService::new(self.db, self.board).get(task_id, None).map_err(|e| e.to_string())?.map(|found| found.comments).unwrap_or_default();
        let newest = topics_server_native_agent::access::newest_claude_id;
        let counted = bounce_rounds::count_send_back(self.db, task_id, &comments, reason, signer, &self.board.now(), &newest).map_err(|e| e.to_string())?;
        Ok(Some(match counted {
            Counted::Send { note } => {
                if let Some(note) = note {
                    // Best effort: the model is already changed.
                    let _ = self.add_service_comment(task_id, &note);
                }
                CountedRound::Send
            }
            Counted::Stop { rounds, why } => CountedRound::Stop { rounds, why },
        }))
    }
    fn restart_rounds(&self, task_id: &str, project_id: &str) -> Result<(), String> {
        if !is_reconciler_on(self.db, project_id) {
            return Ok(());
        }
        bounce_rounds::reset_bounces(self.db, task_id).map(drop).map_err(|e| e.to_string())
    }
}

/// The comments a person wrote on the last delivered versions, with their tags.
fn feedback(db: &Connection, task_id: &str) -> rusqlite::Result<Vec<(String, String)>> {
    struct Row {
        id: String,
        author: String,
        content: String,
        kind: Option<String>,
        at: String,
    }
    let mut query = db.prepare("SELECT id, author, content, kind, created_at FROM task_comments WHERE task_id = ?")?;
    let mut thread: Vec<Row> = query
        .query_map([task_id], |r| Ok(Row { id: r.get(0)?, author: r.get(1)?, content: r.get(2)?, kind: r.get(3)?, at: r.get(4)? }))?
        .collect::<rusqlite::Result<_>>()?;
    thread.sort_by(|a, b| a.at.cmp(&b.at));
    let deliveries: Vec<&Row> = thread.iter().filter(|c| c.kind.as_deref() == Some("delivery")).collect();
    // Two delivered versions back, plus what was written since the last one.
    let since = deliveries.len().checked_sub(3).map_or("", |i| deliveries[i].at.as_str());
    Ok(thread
        .iter()
        .filter(|c| c.kind.as_deref().unwrap_or("comment") == "comment" && c.at.as_str() > since)
        .filter(|c| {
            let who = c.author.trim().to_lowercase();
            who == "user" || who.starts_with(GUEST_AUTHOR_PREFIX)
        })
        .filter_map(|c| {
            let text = without_zones(&c.content).trim().to_string();
            let tag: String = c.id.chars().filter(char::is_ascii_alphanumeric).take(6).collect();
            (text.encode_utf16().count() >= 8).then(|| (format!("f:{tag}"), text))
        })
        .collect())
}

/// The text without its ```` ```zone ```` blocks.
fn without_zones(text: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(at) = rest.find("```zone") {
        let Some(end) = rest[at + 7..].find("```") else { break };
        out.push_str(&rest[..at]);
        rest = &rest[at + 7 + end + 3..];
    }
    out.push_str(rest);
    out
}

/// Whether the summary carries `[tag] yes|no|si`.
fn is_answered(summary: &str, tag: &str) -> bool {
    let haystack = summary.to_lowercase();
    let needle = format!("[{}]", tag.to_lowercase());
    haystack.match_indices(&needle).any(|(at, _)| {
        let after = haystack[at + needle.len()..].trim_start();
        ["si", "sì", "no", "yes"].iter().any(|word| after.strip_prefix(word).is_some_and(|rest| !rest.starts_with(char::is_alphabetic)))
    })
}

fn git(cwd: &str, args: &[&str]) -> Option<String> {
    let run = super::runs::run_bounded(
        Command::new("git").args(args).current_dir(cwd).env("GIT_TERMINAL_PROMPT", "0").stdin(Stdio::null()),
        None,
        std::time::Duration::from_secs(5),
    )?;
    (run.0 == 0).then(|| run.1.trim().to_string())
}

impl StatusPorts for Board {
    fn card_closed(&self, task_id: &str) {
        crate::wire::worktrees::card_closed(&self.app, task_id);
    }

    fn asks_sight_ok(&self, ask: &str) -> bool {
        topics_server_review::evidence::api::asks_sight_ok(Some(ask))
    }

    fn zone_check(&self, db: &Connection, task_id: &str) -> Option<ZoneRed> {
        let Some(codec) = self.find::<ReviewHost>() else {
            not_wired("server-review::ports::evidence::PngCodec (zone check skipped)");
            return None;
        };
        let thread = read_thread_media(db, task_id).map_err(|e| eprintln!("[tasks] zone check: {e}")).ok()?;
        match run_zone_check(&*codec, &thread) {
            ZoneCheckOutcome::Red { reason, map_path, before, after } => {
                Some(ZoneRed { reason, files: [Some(before), Some(after), map_path].into_iter().flatten().collect() })
            }
            _ => None,
        }
    }

    fn open_review_thread(&self, _db: &Connection, card: &Value) {
        let config = read_review_thread_config(|name| std::env::var(name).ok());
        // Off until it is configured.
        if config.command.is_empty() {
            return;
        }
        let Ok(card) = serde_json::from_value::<ReviewThreadCard>(card.clone()) else {
            eprintln!("[tasks] review thread: unreadable card");
            return;
        };
        self.detach("review thread", move |board| {
            let Some(host) = board.find::<ReviewHost>() else {
                not_wired("server-review::evidence::review_thread::open_review_thread (no ReviewHost)");
                return;
            };
            let db = board.app.ctx.db.clone();
            if let Some(Err(error)) = board.wait(open_review_thread(&db, &*host, &*host, &card, &config)) {
                eprintln!("[tasks] review thread: {error}");
            }
        });
    }

    fn cap_review_bounce(&self, db: &Connection, task_id: &str, row: &Value, status: &str, description: &str, actor: &str, by: &str, reason: Option<&str>) -> Option<BounceCap> {
        let bounce = BounceMove {
            task_id,
            project_id: row["project_id"].as_str(),
            is_subtask: row["parent_task_id"].as_str().is_some_and(|p| !p.is_empty()),
            current: row["status"].as_str().unwrap_or(""),
            status: Some(status),
            description: Some(description),
            actor,
            by: Some(by).filter(|b| !b.is_empty()),
            reason,
        };
        match cap_review_bounce(&Desk { board: self, db }, db, &bounce) {
            Ok(CapOutcome::Unchanged) => None,
            Ok(CapOutcome::Answered { description }) => Some(BounceCap { description: Some(description), refused: false, note: None }),
            // The desk has already written the note of a first refusal.
            Ok(CapOutcome::Held { description }) => Some(BounceCap { description: Some(description), refused: true, note: None }),
            Err(error) => {
                eprintln!("[tasks] review bounce cap: {error}");
                None
            }
        }
    }

    fn unanswered_feedback(&self, db: &Connection, task_id: &str, summary: &str) -> Option<(usize, String)> {
        let items = feedback(db, task_id).map_err(|e| eprintln!("[tasks] feedback: {e}")).ok()?;
        let missing: Vec<String> = items
            .iter()
            .filter(|(tag, _)| !is_answered(summary, tag))
            .map(|(tag, text)| {
                let text: String = text.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(200).collect();
                format!("- [{tag}] {text}")
            })
            .collect();
        (!missing.is_empty()).then(|| (missing.len(), missing.join("\n")))
    }

    fn report_closes_itself(&self, db: &Connection, task_id: &str, has_real_question: bool, summary: Option<&str>) -> bool {
        topics_server_metering::schedule::card_action::report_closes_itself(db, task_id, has_real_question, summary)
            .map_err(|e| eprintln!("[tasks] report closes itself: {e:?}"))
            .unwrap_or(false)
    }

    fn mail_wait_hold_sql(&self, db: &Connection) -> String {
        topics_server_attention::post::waits::wake::mail_wait_hold_sql(db).map(str::to_string).unwrap_or_else(|error| {
            eprintln!("[tasks] mail wait hold: {error}");
            String::new()
        })
    }

    fn is_node_child_run(&self, claude_task_id: Option<&str>, base_branch: Option<&str>, dispatch_weight: Option<&str>) -> bool {
        topics_server_fleet::nodes::run_rules::is_node_child_run(claude_task_id, base_branch, dispatch_weight)
    }

    /// `liveAgentCount`: dispatched cards here, plus the live children of their chats.
    fn live_agent_count(&self, db: &Connection, project_id: Option<&str>) -> i64 {
        let project = project_id.filter(|p| !p.is_empty());
        let tasks = "SELECT COUNT(*) FROM tasks WHERE (?1 IS NULL OR project_id = ?1) AND status = 'in_progress' \
                     AND dispatch_state IN ('starting','working') AND archived = 0 \
                     AND NOT EXISTS (SELECT 1 FROM machines m WHERE m.id = tasks.machine_id AND m.base_url IS NOT NULL)";
        let children = "SELECT COUNT(*) FROM terminal_sessions ts WHERE ts.status = 'active' AND ts.parent_session_key LIKE 'topic:%' \
                        AND EXISTS (SELECT 1 FROM tasks t WHERE t.assigned_topic_id IS NOT NULL \
                        AND (ts.parent_session_key = 'topic:' || substr(t.assigned_topic_id, 1, 8) OR ts.parent_session_key = 'topic:' || t.assigned_topic_id) \
                        AND t.status = 'in_progress' AND t.archived = 0 AND (?1 IS NULL OR t.project_id = ?1))";
        [tasks, children]
            .iter()
            .map(|sql| {
                db.query_row(sql, [project], |r| r.get::<_, i64>(0)).unwrap_or_else(|e| {
                    eprintln!("[tasks] live agent count: {e}");
                    0
                })
            })
            .sum()
    }

    /// `readGlobalCap`: the cap as the reserved row writes it.
    fn read_global_cap(&self, db: &Connection) -> Value {
        use topics_server_tasks::pure::board_contract::{GLOBAL_CAP_MAX, GLOBAL_CAP_MIN, GLOBAL_CAP_OFF};
        type Row = (Option<f64>, Option<i64>, Option<String>, Option<f64>);
        let read = |sql: &str, wide: bool| {
            db.query_row(sql, [], |r| {
                Ok::<Row, _>((r.get(0)?, r.get(1)?, if wide { r.get(2)? } else { None }, if wide { r.get(3)? } else { None }))
            })
            .optional()
        };
        let row = read("SELECT max_agents, max_agents_auto, max_agents_mode, machine_budget_share FROM board_settings WHERE project_id = '*'", true)
            // A database older than the two newer columns.
            .or_else(|_| read("SELECT max_agents, max_agents_auto FROM board_settings WHERE project_id = '*'", false));
        let (max, auto, mode, share) = row.unwrap_or_else(|e| {
            eprintln!("[tasks] global cap: {e}");
            None
        })
        .unwrap_or_default();
        let max = max.unwrap_or(3.0).floor();
        let max = if max == GLOBAL_CAP_OFF { max } else { max.clamp(GLOBAL_CAP_MIN, GLOBAL_CAP_MAX) };
        let mut cap = json!({ "auto": auto.is_none_or(|a| a != 0), "max": max as i64 });
        if mode.as_deref() == Some("resources") {
            cap["mode"] = json!("resources");
        }
        if let Some(share) = share.filter(|s| s.is_finite()) {
            cap["budgetShare"] = json!(share);
        }
        cap
    }

    fn read_spend_caps(&self, db: &Connection) -> (i64, i64) {
        let caps = topics_server_capacity::capacity::settings::read_spend_caps(db);
        (caps.per_task_cents as i64, caps.per_day_cents as i64)
    }

    fn read_checks_mem_floor_gb(&self, db: &Connection) -> f64 {
        let written = db
            .query_row("SELECT checks_mem_floor_gb FROM board_settings WHERE project_id = '*'", [], |r| r.get::<_, Option<f64>>(0))
            .ok()
            .flatten();
        topics_server_prompt::memory_gate::checks_mem_floor_gb(written)
    }

    fn clamp_checks_mem_floor(&self, gb: f64) -> f64 {
        topics_server_prompt::memory_gate::checks_mem_floor_gb(Some(gb))
    }

    fn budget_share(&self, value: Option<f64>) -> f64 {
        use topics_server_capacity::ports::{BUDGET_SHARE_DEFAULT, BUDGET_SHARE_MAX, BUDGET_SHARE_MIN};
        value.filter(|v| v.is_finite()).map_or(BUDGET_SHARE_DEFAULT, |v| v.clamp(BUDGET_SHARE_MIN, BUDGET_SHARE_MAX))
    }

    fn mark_task_notifications_seen(&self, db: &Connection, task_id: &str) {
        use topics_server_db::notification_log::mark_target_notifications_seen;
        mark_target_notifications_seen(db, &topics_server_db::SystemEnv, "task", task_id, topics_server_core::js::now_ms());
    }

    /// `branchAheadOfMain` of the card's worktree.
    fn branch_ahead(&self, _task_id: &str, project_id: Option<&str>, topic_id: &str) -> Option<String> {
        let root = self.repo_root_for(project_id, Some(topic_id))?;
        let branch = git(&root, &["rev-parse", "--abbrev-ref", "HEAD"])?;
        if matches!(branch.as_str(), "" | "HEAD" | "main" | "master") {
            return None;
        }
        let base = if git(&root, &["rev-parse", "--verify", "--quiet", "origin/main^{commit}"]).is_some() { "origin/main" } else { "main" };
        let ahead = git(&root, &["rev-list", "--count", &format!("{base}..{branch}")])?;
        (ahead.parse::<u64>().ok()? > 0).then_some(branch)
    }
}
