//! [`ToolResponsePorts`]: what an answer to a paused question needs.

use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tokio::task::block_in_place;
use topics_server_chat::resume::plan_approval;
use topics_server_chat::ports::PlanWords;
use topics_server_chat::resume::question_outlives_asker::{self as outlives, AnswerRoute, AskRow as StoredRow, OpenAsk};
use topics_server_attention::api::MailSender;
use topics_server_chat_api::ports::{AnswerBinding, RequestInfo, ResumeProvider, ToolResponsePorts};
use topics_server_chat_around::answer_relay::AnswerRelay;
use topics_server_chat_around::ask_answer_routing::{self, AskRow};
use topics_server_chat_around::saving_hold::SavingHold;
use topics_server_core::js::now_ms;
use topics_server_core::rusqlite::{Transaction, TransactionBehavior};
use topics_server_shared::server::ask_user_bridge::{AskUserBridgeOptions, ASK_NOT_CURRENT_LINE};
use topics_server_shared::server::command_permit::{was_drawn, ApprovedCommand, COMMAND_PERMITS};
use topics_server_shared::server::ssh_landing::read_landing;
use topics_server_shared::server::outbound_gate;
use topics_server_system_around::integrations::owed_answers;
use topics_server_tasks::side::cards::chat_approval;

use super::permission_ports::{strings, Ports};
use super::{cards, relay};
use super::super::topics::host::Host;
use crate::wire::chat_api::topics::provider_for;
use crate::wire::chat_around::outbound::answered_on_card;
use crate::wire::chat_around::person::Person;
use crate::wire::metering::schedule::chat_switch;
use crate::wire::tasks::Board;
use crate::wire::tasks_api::request_author;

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

    fn approvable_cards(&self, session_key: &str, ids: &[String]) -> Option<Value> {
        let board = self.board()?;
        let host = Host::new(self.app(), self.host.ctx.clone());
        Some(block_in_place(|| cards::approvable(self.app().clone(), board, host, session_key, ids)))
    }

    fn askable_jobs(&self, ids: &[String], asked_at: Option<f64>) -> Option<Result<Vec<Value>, String>> {
        block_in_place(|| chat_switch::look(self.app(), ids, asked_at))
    }

    fn switch_jobs_on(&self, ids: &[String], asked_at: Option<f64>, request: &RequestInfo) -> Result<Vec<Value>, String> {
        let author = request_author(self.app(), &super::permission_ports::header_map(request));
        block_in_place(|| chat_switch::switch_on(self.app(), ids, asked_at, &author))
    }

    fn grant_command(&self, session_key: &str, tool_call_id: &str, approved: &ApprovedCommand, lands: &Value) -> bool {
        let mut landing = None;
        if topics_server_native_agent::guard::ssh_alone(&approved.command).is_some() {
            landing = COMMAND_PERMITS.shown_landing(session_key, tool_call_id, &approved.command);
            // What is kept can be read anew after a restart: it counts only as the panel drew it.
            let drawn = landing.as_deref().and_then(|text| read_landing(text).ok()).is_some_and(|at| was_drawn(lands, &at.to_string()));
            if !drawn {
                return false;
            }
        }
        COMMAND_PERMITS.grant(session_key, approved, landing, now_ms());
        true
    }

    fn is_person_for_own_setting(&self, request: &RequestInfo) -> bool {
        let headers = super::permission_ports::header_map(request);
        block_in_place(|| self.person().own_setting(&request.method, &request.target, &headers, &request.body))
    }

    /// Only by a key an administrator installed, or a passkey: the key file in the
    /// home folder, which counts elsewhere, is one an agent can write.
    fn is_signed_by_person(&self, request: &RequestInfo) -> bool {
        let headers = super::permission_ports::header_map(request);
        block_in_place(|| self.person().signed_by_installed_key(&request.method, &request.target, &headers, &request.body))
    }

    fn person_can_sign(&self) -> bool {
        block_in_place(|| self.person().has_installed_key())
    }

    /// The saving-phase panel has no turn: its click goes to the hold.
    fn saving_hold_answer(&self, session_key: &str, tool_call_id: &str, answers: &Value) -> Option<Option<Value>> {
        let hold = self.app().services.find::<SavingHold>()?;
        if !hold.owns(session_key, tool_call_id) {
            return None;
        }
        let answers = answers.as_object().cloned().unwrap_or_default();
        let done = block_in_place(|| hold.answer(session_key, tool_call_id, &answers));
        let (choice, release) = match done {
            Ok(done) => done,
            Err(error) => {
                eprintln!("[saving-hold] the click on {session_key} failed: {error}");
                return Some(None);
            }
        };
        if let Some(release) = release {
            tokio::runtime::Handle::current().spawn(async move { hold.deliver(release).await });
        }
        Some(choice.map(Value::from))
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

    fn is_person_by_interface(&self, request: &RequestInfo) -> bool {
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

    /// The mail ledger sends a confirmation whose turn died with the server.
    fn answer_mail_from_chat(&self, session_key: &str, tool_call_id: &str, questions: &[String], said: &str) -> String {
        let Some(mail) = self.app().services.find::<MailSender>() else {
            // Without the register only a session with a mail waiting is at stake.
            if outbound_gate::outbound_hold_of_session(session_key, now_ms() as f64) {
                self.host.not_wired("server-attention::MailSend");
            }
            return "none".into();
        };
        block_in_place(|| mail.answer_mail_from_chat(session_key, tool_call_id, questions, said)).as_str().into()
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
            AnswerRoute::Message => "message".into(),
        }
    }

    fn ask_not_current_line(&self) -> String {
        ASK_NOT_CURRENT_LINE.to_string()
    }

    /// The row's mark and its entry in `owed_answers` in one transaction: the
    /// boot loads owed answers from there, whatever the question's age.
    fn queue_owed_answer(&self, session_key: &str, tool_call_id: &str, row_id: &str, patch: Value) {
        if let Value::Object(fields) = patch.clone() {
            let Some(prompt) = self.host.prompt() else { return };
            let (session, tool, row) = (session_key.to_string(), tool_call_id.to_string(), row_id.to_string());
            let at = now_ms();
            block_in_place(|| {
                self.host.write(move |db| {
                    // The lock first: the row is read, changed and written back, and its turn may end meanwhile.
                    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
                    if let Err(error) = prompt.thread(&tx).update_tool_call_fields(&session, &tool, &fields, Some(&row)) {
                        return Ok(Err(error.to_string()));
                    }
                    owed_answers::mark_answer_owed(&tx, &tool, &session, &row, at)?;
                    tx.commit()?;
                    Ok(Ok(()))
                })
            })
            .into_iter()
            .for_each(|done| {
                if let Err(error) = done {
                    self.host.fail(error);
                }
            });
        }
        self.patch_live_tool(session_key, tool_call_id, patch);
    }

    fn enqueue_answer(&self, owed: Value) {
        let Some(relay) = self.app().services.find::<AnswerRelay>() else {
            return self.host.not_wired("server-chat-around::AnswerRelay");
        };
        // A row no tool call was found on is still owed, only not in the index.
        if let Some(owed) = relay::owed_of(&owed) {
            relay::enqueue(relay, &self.runtime, owed);
        }
    }

    fn answered_without_asker(&self, session_key: &str, call: &Value) {
        let (Some(board), Some(asks)) = (self.board(), self.routed_asks()) else { return };
        let questions = call["args"]["questions"].as_array().cloned().unwrap_or_default();
        if let Err(error) = answered_on_card(&self.host.ctx, &board, &asks, session_key, questions) {
            eprintln!("[ask] {session_key}: the card was not told that its question has an answer: {error}");
        }
    }

    fn question_texts(&self, call: &Value) -> Value {
        json!(outlives::question_texts(Some(call)))
    }

    fn answer_as_next_message(&self, question_texts: Value, answers: &Value) -> String {
        let texts = strings(&question_texts).unwrap_or_default();
        outlives::answer_as_next_message(&texts, answers.as_object().unwrap_or(&serde_json::Map::new()))
    }

    fn can_approve_cards(&self) -> bool {
        self.app().services.find::<Board>().is_some()
    }

    fn approvals_in_answer(&self, args: &Value, answers: &Value) -> Vec<Value> {
        chat_approval::approvals_in_answer(args, answers).iter().filter_map(|a| serde_json::to_value(a).ok()).collect()
    }

    fn approval_comment(&self, approval: &Value, topic_name: Option<&str>) -> String {
        serde_json::from_value(approval.clone()).map(|a| chat_approval::approval_comment(&a, topic_name)).unwrap_or_default()
    }

    /// Only reached after [`ToolResponsePorts::is_person_by_interface`] said yes.
    async fn approve_card_as_person(&self, request: Value) -> Result<Value, String> {
        let board = self.board().ok_or("not wired: server-tasks::TaskService")?;
        let host = Host::new(self.app(), self.host.ctx.clone());
        let app = self.app().clone();
        let text = |name: &str| request[name].as_str().unwrap_or_default().to_string();
        let (task, content, session) = (text("taskId"), text("content"), text("sessionKey"));
        let approved = block_in_place(|| cards::person_ok(app, board, host).approve_card_as_person(&task, &content, &session))?;
        serde_json::to_value(approved).map_err(|e| e.to_string())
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

    /// A reattach replay must not reopen an answered panel.
    fn clear_pending_input(&self, topic: Option<&Value>, session_key: &str, tool_call_id: &str) {
        if let Some(provider) = provider_for(self.app(), topic) {
            provider.clear_pending_input(session_key, tool_call_id);
        }
    }

    fn is_plan_approval_answer(&self, response: &Value) -> bool {
        // `shared/plan-decision.ts`: stored text, matched as it is shown.
        let words = PlanWords { approve_label: "Approva ed esegui".into(), reject_label: "Rifiuta e riprova".into(), question: "Approvo questo piano?".into() }; // allow-italian
        plan_approval::is_plan_approval_answer(&words, response)
    }

    fn provider_of(&self, topic: Option<&Value>) -> ResumeProvider {
        match provider_for(self.app(), topic) {
            Some(p) => ResumeProvider { name: p.name().to_string(), connected: p.connected(), can_resume: p.resumes_tool_responses() },
            None => {
                self.host.not_wired("server-providers::resumeWithToolResponse (no provider resolved for this chat)");
                ResumeProvider { name: "unknown".into(), connected: false, can_resume: false }
            }
        }
    }

    async fn resume_with_tool_response(&self, topic: Option<&Value>, session_key: &str, tool_call_id: &str, response: Value) -> Result<(), String> {
        let provider = provider_for(self.app(), topic).ok_or("no provider for this chat")?;
        provider.resume_with_tool_response(session_key, tool_call_id, response).await.map_err(|e| e.0)
    }
}
