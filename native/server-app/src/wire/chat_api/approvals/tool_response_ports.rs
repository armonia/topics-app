//! [`ToolResponsePorts`]: what an answer to a paused question needs.

use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tokio::task::block_in_place;
use topics_server_chat::resume::plan_approval;
use topics_server_chat::ports::PlanWords;
use topics_server_chat::resume::question_outlives_asker::{self as outlives, AnswerRoute, AskRow as StoredRow, OpenAsk};
use topics_server_chat_api::ports::{AnswerBinding, ResumeProvider, ToolResponsePorts};
use topics_server_chat_around::ask_answer_routing::{self, AskRow};
use topics_server_core::js::now_ms;
use topics_server_shared::server::ask_user_bridge::{AskUserBridgeOptions, ASK_NOT_CURRENT_LINE};
use topics_server_shared::server::outbound_gate;
use topics_server_tasks::side::cards::chat_approval;

use super::permission_ports::{strings, Ports};
use crate::wire::chat_around::person::Person;

fn column(row: &Value, name: &str) -> Option<String> {
    row[name].as_str().map(str::to_string)
}

fn stored(rows: &[Value]) -> Vec<StoredRow> {
    rows.iter().map(|r| StoredRow { id: column(r, "id").unwrap_or_default(), tool_calls: column(r, "tool_calls"), blocks: column(r, "blocks") }).collect()
}

impl ToolResponsePorts for Ports {
    fn now_ms(&self) -> i64 {
        now_ms()
    }

    fn clean_approve_task_ids(&self, ids: &[String]) -> Vec<String> {
        chat_approval::clean_approve_task_ids(&json!(ids))
    }

    fn approvable_cards(&self, _session_key: &str, _ids: &[String]) -> Option<Value> {
        None
    }

    /// The saving hold opens its panels from the chat route, which does not hold turns here yet.
    fn saving_hold_answer(&self, _session_key: &str, _tool_call_id: &str, _answers: &Value) -> Option<Option<Value>> {
        None
    }

    fn row_carrying_ask(&self, rows: &[Value], tool_call_id: &str) -> Option<String> {
        let rows: Vec<AskRow> = rows.iter().map(|r| AskRow { id: column(r, "id"), tool_calls: column(r, "tool_calls"), blocks: column(r, "blocks") }).collect();
        ask_answer_routing::row_carrying_ask(&rows, tool_call_id).map(str::to_string)
    }

    fn stored_tool_call(&self, rows: &[Value], tool_call_id: &str) -> Option<Value> {
        outlives::stored_tool_call(&stored(rows), tool_call_id)
    }

    fn patch_live_tool(&self, session_key: &str, tool_call_id: &str, patch: Value) {
        if let Some(flushers) = self.app().services.find::<topics_server_chat::api::TurnBodyFlushers>() {
            flushers.patch_live_tool(session_key, tool_call_id, &patch);
        }
    }

    fn answers_confirm(&self, answers: &Value) -> bool {
        outbound_gate::answers_confirm(answers)
    }

    fn is_outbound_confirmation_tool(&self, name: &str) -> bool {
        outbound_gate::is_outbound_confirmation_tool(&Value::from(name))
    }

    fn outbound_hold_of_session(&self, session_key: &str) -> bool {
        outbound_gate::outbound_hold_of_session(session_key, now_ms() as f64)
    }

    fn is_person_by_interface(&self, request: &topics_server_chat_api::ports::RequestInfo) -> bool {
        let headers = super::permission_ports::header_map(request);
        block_in_place(|| self.person().by_interface(&headers))
    }

    fn person_only_body(&self, what: &str) -> Value {
        Person::only_body(what)
    }

    fn ask_still_polled(&self, session_key: &str) -> bool {
        self.bridge().is_some_and(|b| b.ask_still_polled(session_key, None))
    }

    fn has_pending_ask(&self, session_key: &str) -> bool {
        self.bridge().is_some_and(|b| b.has_pending_ask(session_key))
    }

    /// The mail ledger sends a confirmation whose turn died; it is not wired, so
    /// an answer about a waiting mail is refused instead of passing for a tool result.
    fn answer_mail_from_chat(&self, session_key: &str, _tool_call_id: &str, _questions: &[String], _said: &str) -> String {
        if outbound_gate::outbound_hold_of_session(session_key, now_ms() as f64) {
            self.host.not_wired("server-system-around::answerMailFromChat");
        }
        "none".into()
    }

    fn open_ask_identity(&self, session_key: &str) -> Option<Value> {
        serde_json::to_value(self.bridge()?.open_ask_identity(session_key)?).ok()
    }

    fn live_question_call_id(&self, rows: &[Value], questions: &Value) -> Option<String> {
        outlives::live_question_call_id(&stored(rows), strings(questions).as_deref())
    }

    fn route_answer(&self, question: Value) -> String {
        let open = Some(&question["open"]).filter(|o| !o.is_null()).map(|o| OpenAsk {
            tool_call_id: o["toolCallId"].as_str().map(str::to_string),
            questions: strings(&o["questions"]),
        });
        let route = outlives::route_answer(
            question["toolCallId"].as_str().unwrap_or_default(),
            Some(&question["clicked"]).filter(|c| !c.is_null()),
            open.as_ref(),
            question["legCallId"].as_str(),
        );
        match route {
            AnswerRoute::Asker => "asker".into(),
            AnswerRoute::NotCurrent => "not-current".into(),
            AnswerRoute::Message => {
                // Delivering it as a message runs a turn through the chat route.
                self.host.not_wired("server-chat-around::AnswerRelay");
                "message".into()
            }
        }
    }

    fn ask_not_current_line(&self) -> String {
        ASK_NOT_CURRENT_LINE.to_string()
    }

    /// Reached only on the message route, which is answered 501: nothing is written.
    fn queue_owed_answer(&self, _session_key: &str, _tool_call_id: &str, _row_id: &str, _patch: Value) {}

    fn enqueue_answer(&self, _owed: Value) {
        self.host.not_wired("server-chat-around::AnswerRelay");
    }

    fn question_texts(&self, call: &Value) -> Value {
        json!(outlives::question_texts(Some(call)))
    }

    fn answer_as_next_message(&self, question_texts: Value, answers: &Value) -> String {
        let texts = strings(&question_texts).unwrap_or_default();
        outlives::answer_as_next_message(&texts, answers.as_object().unwrap_or(&serde_json::Map::new()))
    }

    /// The board that records an approval is not wired.
    fn can_approve_cards(&self) -> bool {
        false
    }

    fn approvals_in_answer(&self, args: &Value, answers: &Value) -> Vec<Value> {
        chat_approval::approvals_in_answer(args, answers).iter().filter_map(|a| serde_json::to_value(a).ok()).collect()
    }

    fn approval_comment(&self, _approval: &Value, _topic_name: Option<&str>) -> String {
        String::new()
    }

    async fn approve_card_as_person(&self, _request: Value) -> Result<Value, String> {
        Err("not wired: server-tasks::approveCardAsPerson".into())
    }

    fn deliver_answer(&self, session_key: &str, answers: Value, binding: AnswerBinding) {
        let Some(bridge) = self.bridge() else { return };
        let unclaimed = Mutex::new(Some(binding.on_unclaimed));
        let options = AskUserBridgeOptions {
            tool_call_id: Some(binding.tool_call_id),
            questions: binding.questions.as_ref().and_then(strings),
            on_unclaimed: Some(Arc::new(move |answers: &Value| {
                if let Some(deliver) = unclaimed.lock().unwrap_or_else(std::sync::PoisonError::into_inner).take() {
                    deliver(answers.clone());
                }
                Ok(())
            })),
            ..Default::default()
        };
        bridge.deliver_answer(session_key, answers, options);
    }

    /// The provider holds nothing for an answered question beyond the bridge.
    fn clear_pending_input(&self, _topic: Option<&Value>, _session_key: &str, _tool_call_id: &str) {}

    fn is_plan_approval_answer(&self, response: &Value) -> bool {
        // `shared/plan-decision.ts`: stored text, matched as it is shown.
        let words = PlanWords { approve_label: "Approva ed esegui".into(), reject_label: "Rifiuta e riprova".into(), question: "Approvo questo piano?".into() }; // allow-italian
        plan_approval::is_plan_approval_answer(&words, response)
    }

    fn provider_of(&self, _topic: Option<&Value>) -> ResumeProvider {
        // Elicitations and raw answers go back to the provider that paused.
        self.host.not_wired("server-providers::resumeWithToolResponse");
        ResumeProvider { name: "unknown".into(), connected: false, can_resume: false }
    }

    async fn resume_with_tool_response(&self, _topic: Option<&Value>, _session_key: &str, _tool_call_id: &str, _response: Value) -> Result<(), String> {
        Err("not wired: server-providers::resumeWithToolResponse".into())
    }
}
