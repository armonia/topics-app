//! What the end of a turn sets off: goals, hooks, checkpoints, usage.

use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_chat::api::{declared_wait, open_questions};
use topics_server_chat::resume::{plan_approval};
use topics_server_chat_api::api::TurnMessage;
use topics_server_chat_around::goal_continuation::{self, GoalContinuation, TurnEnd as GoalTurnEnd};
use topics_server_chat_around::hook_continuation::{continue_after_turn_end_hook, goal_bought_turn, HookContinuationInput, OwedNudge};
use topics_server_chat_around::{goals};
use topics_server_chat_around::{tool_finalize_status};
use topics_server_metering::money::pricing;
use topics_server_native_agent::subagent::NativeSubagents;
use topics_server_shared::services::lifecycle_hooks::LifecycleHooks;

use super::super::{around, background};
use super::super::ports::{lock, skipped, Ports};
use crate::wire::chat::TurnEnds;
use crate::wire::chat_around::AskPictures;
use super::*;

impl Ports {
    /// Before the route answers: whoever sent the turn asks then whether it opened.
    pub(super) fn record_turn_start(&self, session_key: &str, turn_id: &str, by_person: bool, key: &Value) {
        let Some(natives) = self.app.services.find::<NativeSubagents>() else {
            return skipped("server-native-agent::NativeSubagents (the start of a child's turn)");
        };
        if let Err(error) = around::blocking(|| natives.on_turn_start(session_key, turn_id, by_person, key.as_str())) {
            eprintln!("[subagent-native] {session_key}: the start of a turn was not recorded: {error}");
        }
    }

    pub(super) fn record_turn_end(&self, session_key: &str, info: Value) {
        match self.app.services.find::<TurnEnds>() {
            Some(ends) => ends.record(session_key, info.clone()),
            None => skipped("server-chat::TurnEnds"),
        }
        if let Some(ledger) = self.ledger() {
            lock(&ledger).note_end(session_key, topics_server_chat::api::TurnEnd { stopped: info["cause"] == "user", awaits_human: false });
        }
        if let Some(ended) = self.turn_ends() {
            ended.announce(session_key);
        }
    }

    pub(super) fn goal_on_turn_end(&self, turn: Value) {
        let Some(goals) = self.app.services.find::<GoalContinuation>() else { return skipped("server-chat-around::GoalContinuation") };
        let text = |name: &str| turn[name].as_str().unwrap_or_default().to_string();
        let flag = |name: &str| turn[name] == true;
        let info = GoalTurnEnd {
            session_key: text("sessionKey"),
            topic_id: text("topicId"),
            dispatched: flag("dispatched"),
            end: text("end"),
            cause: turn["cause"].as_str().map(str::to_string),
            discarded: flag("discarded"),
            pending_ask: flag("pendingAsk"),
            background_work: flag("backgroundWork"),
            background_wake_only: flag("backgroundWakeOnly"),
            from_human: flag("fromHuman"),
            woken: flag("woken"),
            used_tools: flag("usedTools"),
            last_assistant_text: text("lastAssistantText"),
        };
        lock(&self.live).goal = Some(tokio::spawn(async move { goals.on_turn_end(info).await }));
    }

    pub(super) fn reconcile_declared_wait(&self, session_key: &str, request: Value) -> bool {
        let topic_id = request["topicId"].as_str().unwrap_or_default();
        let report = request["report"].as_str().unwrap_or_default();
        let by_person = request["byPerson"] == true;
        let started_at_ms = request["startedAtMs"].as_i64().unwrap_or_default();
        let done = self.db("declared wait", |db| {
            let wait = declared_wait::reconcile_declared_wait(db, &AskPictures, topic_id, report, by_person, started_at_ms)?;
            let questions = if wait.changed { Some(open_questions::list_open_questions(db, &AskPictures, topic_id)?) } else { None };
            let ask = wait.ask_agent && !declared_wait::already_asked_to_pin(db, session_key)?;
            Ok((questions, ask))
        });
        let Some((questions, ask)) = done else { return false };
        if let Some(questions) = questions {
            self.publish(json!({ "type": "open-questions:updated", "topicId": topic_id, "questions": questions }));
        }
        ask
    }

    pub(super) fn run_turn_end_hook(&self, event: Value) {
        let Some(hooks) = self.app.services.find::<LifecycleHooks>() else { return skipped("server-shared::LifecycleHooks") };
        let (goal, inbox) = {
            let mut live = lock(&self.live);
            (live.goal.take(), live.inbox.clone())
        };
        let Some(inbox) = inbox else { return };
        tokio::spawn(async move {
            let payload = event.as_object().cloned().unwrap_or_default();
            let answer = hooks.run("turn-end", &payload).await;
            let mut verdict = json!({ "ok": answer.ok });
            if let Some(reason) = answer.reason {
                verdict["reason"] = reason.into();
            }
            if let Some(text) = answer.continue_with {
                verdict["continueWith"] = text.into();
            }
            if let Some(asked_by) = answer.asked_by {
                verdict["askedBy"] = json!(asked_by);
            }
            if !answer.requests.is_empty() {
                verdict["requests"] = json!(answer.requests);
            }
            // One turn per turn end: the hook yields only when the goal loop bought one.
            let goal_bought = match goal {
                Some(outcome) => outcome.await.is_ok_and(|o| goal_bought_turn(&o)),
                None => false,
            };
            let _ = inbox.send(TurnMessage::HookVerdict { verdict, goal_bought_turn: goal_bought });
        });
    }

    pub(super) fn continue_after_turn_end_hook(&self, request: Value) {
        let text = |name: &str| request[name].as_str().map(str::to_string);
        let flag = |name: &str| request[name] == true;
        let input = HookContinuationInput {
            session_key: text("sessionKey").unwrap_or_default(),
            subagent_chat: flag("subagentChat"),
            text: text("text").unwrap_or_default(),
            chain_length: request["chainLength"].as_u64().unwrap_or(0) as usize,
            turn_last_row_id: text("turnLastRowId"),
            ended_cleanly: flag("endedCleanly"),
            pending_ask: flag("pendingAsk"),
            goal_owns_turn: flag("goalOwnsTurn"),
            asked_by: Some(request["askedBy"].clone()).filter(Value::is_object),
            requests: request["requests"].as_array().map(|list| list.iter().map(OwedNudge::from_json).collect()),
        };
        let app = self.app.clone();
        tokio::spawn(async move {
            let db = app.ctx.db.clone();
            let owed = crate::wire::turn_ceiling::owed_nudges(&app);
            continue_after_turn_end_hook(&input, &db, Arc::new(Columns), &around::Resender { app, decided_on: input.turn_last_row_id.clone() }, &owed).await;
        });
    }

    pub(super) fn capture_turn_checkpoint(&self, project_path: &str, session_key: &str, label: &str) {
        // Not awaited: a slow git never delays the end of the turn.
        match around::checkpoint(&self.app, project_path, session_key, label, "after") {
            Ok(task) => {
                let key = session_key.to_string();
                tokio::spawn(async move {
                    if let Ok(Err(error)) = task.await {
                        eprintln!("[Chat] end-of-turn checkpoint failed for {key}: {error}");
                    }
                });
            }
            Err(error) => eprintln!("[solo] {error}"),
        }
    }

    pub(super) fn capture_provider_usage(&self, message: &Value) -> Value {
        let usage = &message["usage"];
        let count = |names: [&str; 3]| names.iter().find_map(|n| usage[n].as_f64());
        let input = count(["input_tokens", "inputTokens", "prompt_tokens"]);
        let output = count(["output_tokens", "outputTokens", "completion_tokens"]);
        let cache = |name: &str| usage[name].as_f64().unwrap_or(0.0);
        let (read, written) = (cache("cacheRead"), cache("cacheCreation"));
        if [input.unwrap_or(0.0), output.unwrap_or(0.0), read, written].iter().all(|n| *n == 0.0) {
            return json!({});
        }
        let mut out = json!({});
        let number = |n: f64| serde_json::Number::from_f64(n).map_or(Value::Null, |_| json!(n as i64));
        if let Some(input) = input {
            out["usagePromptTokens"] = number(input);
            let long = cache("cacheCreation1h").min(written);
            out["cacheReadTokens"] = number(read.min(input));
            out["cacheCreationTokens"] = number(written - long);
            out["cacheCreation1hTokens"] = number(long);
        }
        if let Some(output) = output {
            out["usageCompletionTokens"] = number(output);
        }
        if let Some(model) = message["model"].as_str() {
            out["usageModel"] = model.into();
        }
        if let Some(usd) = usage["costUsd"].as_f64() {
            out["costCents"] = number((usd * 100.0).round());
        }
        out
    }

    pub(super) fn background_of_turn(&self, session_key: &str, own_wake: Option<&str>) -> Value {
        use crate::wire::chat_around::wakes;
        let state = wakes::engine_background(&self.app, session_key);
        let card = if wakes::awaits_card(&self.app, session_key) { "running" } else { "none" };
        let command = background::command_wake(self, session_key, own_wake);
        let subagent = background::subagent_wake(self, session_key);
        let (work, wake_only) = goal_continuation::background_of_turn(state, false, command, subagent, card, wakes::server_waits(&self.app, session_key));
        json!({ "backgroundWork": work, "backgroundWakeOnly": wake_only })
    }

    pub(super) fn tool_outcome_at_turn_end(&self, reason: &str, turn_end: Option<&Value>, error: Option<&str>) -> Value {
        let text = |name: &str| turn_end.and_then(|e| e[name].as_str());
        let outcome = tool_finalize_status::tool_outcome_at_turn_end(&Stops, reason, text("end"), text("cause"), error);
        let mut out = json!({ "status": outcome.status });
        if let Some(error) = outcome.error {
            out["error"] = error.into();
        }
        out
    }

    pub(super) fn replace_goal_steps(&self, goal_id: &str, steps: Value) {
        let steps = steps.as_array().cloned().unwrap_or_default();
        self.db("goal steps", |db| {
            if let Err(error) = goals::replace_steps(db, goal_id, &steps, self.now()) {
                eprintln!("[goal] steps of {goal_id}: {error:?}");
            }
            Ok(())
        });
    }

    pub(super) fn plan_approval_schema(&self) -> Value {
        let words = topics_server_chat::ports::PlanWords {
            approve_label: "Approva ed esegui".into(),
            reject_label: "Rifiuta e riprova".into(),
            question: "Approvo questo piano?".into(), // allow-italian: text Bun stores
        };
        plan_approval::plan_approval_schema(&words)
    }

    pub(super) fn calls_cost_usd(&self, calls: &[Value], model: &str) -> Option<f64> {
        let calls: Vec<_> = calls
            .iter()
            .filter_map(|c| Some((serde_json::from_str(&c.to_string()).ok()?, c["model"].as_str().map(str::to_string))))
            .collect();
        pricing::model_price(model)?;
        Some(pricing::calls_cost_usd(&calls, model))
    }
}

#[cfg(test)]
mod quota_tests {
    use axum::http::HeaderMap;

    use super::*;

    /// The frames of a turn ask the server for their share: the reading answers.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_frames_figures_are_priced_by_the_last_reading() {
        let app = crate::wire::nodes::test_app("quota-frame");
        crate::wire::metering::money::quota_fixture::priced_chats(&app).await;
        let ports = Ports::new(app, HeaderMap::new(), None, false, false).expect("ports");
        let figures = json!({ "timestamp": iso_time(topics_server_core::js::now_ms()), "model": "claude-opus-5-5", "usagePromptTokens": 50_000, "usageCompletionTokens": 500 });
        let pct = StreamPorts::quota_pct(&ports, &figures, Some("topics")).expect("a priced frame");
        assert!(pct > 0.0, "{pct}");
        assert_eq!(StreamPorts::quota_pct(&ports, &figures, Some("claude")), None, "billed on a key");
    }
}
