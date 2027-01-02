//! The ports that are a rule of a neighbour: holds, night mode, turn ends,
//! model routing, the kickoff texts, free models and prices.

use serde_json::{json, Value};
use topics_server_agents_around::agents::kickoff_lessons;
use topics_server_agents_around::agents::night_mode::{self, NightDecision, NightModeState};
use topics_server_agents_around::shared_ports::SettingsClock;
use topics_server_chat::checks::topics_agent_prompt;
use topics_server_core::js;
use topics_server_dispatcher::ports_claim::ClaimPorts;
use topics_server_dispatcher::ports_core::CorePorts;
use topics_server_dispatcher::ports_events::EventsPorts;
use topics_server_dispatcher::ports_helpers::{CostParts, FreeRules, Pricing, SupportHost};
use topics_server_dispatcher::ports_kickoff::KickoffPorts;
use topics_server_dispatcher::ports_turn_end::TurnEndPorts;
use topics_server_dispatcher::ports_usage::UsagePorts;
use topics_server_dispatcher::ports::HostPorts;
use topics_server_fleet::nodes::run_rules::PUBLISH_BLOCK_MS;
use topics_server_landing::records::feedback::{pick_feedback, ThreadComment, FEEDBACK_ANSWER_RULE};
use topics_server_metering::money::api::{CacheCost, TokenParts};
use topics_server_providers::api::TurnEndInfo;
use topics_server_providers::core::stop_reason;
use topics_server_review::ports::ci::{E2E_CI_CMD, UNIT_CI_CMD};
use topics_server_shared::api::process_env;
use topics_server_shared::server::device_time_zone::{clock_hm, day_of, device_time_zone};
use topics_server_shared::server::provider_hold::{self, HoldRequest, BOARD_HOLD_KEY};
use topics_server_shared::services::app_settings::resolve_output_language;
use topics_server_shared::shared::{comment_author, free_models, media_kind, provider_hold as hold_keys};
use topics_server_tasks::pure::board;
use topics_server_tasks::pure::task_coding_models::{self, Scope};
use topics_server_tasks::side::runs::ask_routing;

use super::{lock, not_wired_once, DispatcherHost};

const DISPATCH_EFFORT_SCOPES: [(&str, Scope); 3] = [("chat", Scope::Chat), ("task", Scope::Task), ("task-session", Scope::TaskSession)];

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

impl ClaimPorts for DispatcherHost {}

impl CorePorts for DispatcherHost {
    fn mark_replies_sent(&self, comment_ids: &[String]) -> Vec<String> {
        let now = topics_server_core::js::iso_time(topics_server_core::js::now_ms());
        let kept = self.app.ctx.db.write_blocking(|db| {
            let mut kept = Vec::new();
            for id in comment_ids {
                if ask_routing::mark_sent(db, id, &now)? {
                    kept.push(id.clone());
                }
            }
            Ok(kept)
        });
        // Not written: the message goes out, as it always did.
        kept.unwrap_or_else(|e| {
            eprintln!("[dispatcher] replies sent: {e}");
            comment_ids.to_vec()
        })
    }
    fn replies_held_by_asker(&self, comment_ids: &[String]) -> Vec<String> {
        let held = self.app.ctx.db.read_blocking(|db| Ok(comment_ids.iter().filter(|id| ask_routing::held_by_asker(db, id)).cloned().collect()));
        held.unwrap_or_default()
    }
    fn provider_hold(&self, now_ms: i64, key: Option<&str>) -> Option<Value> {
        serde_json::to_value(self.holds()?.provider_hold(now_ms as f64, key)?).ok()
    }
    fn claude_early_stop(&self, now_ms: i64, at: Option<f64>) -> Option<Value> {
        serde_json::to_value(self.holds()?.claude_early_stop(now_ms as f64, at)?).ok()
    }
    fn hold_asks_a_person(&self, hold: &Value, now_ms: i64) -> bool {
        hold.get("untilMs").and_then(Value::as_f64).is_some_and(|until| provider_hold::hold_asks_a_person(until, now_ms as f64))
    }
    fn hold_until_label(&self, until_ms: i64, now_ms: i64) -> String {
        match self.holds() {
            Some(holds) => holds.hold_until_label(until_ms as f64, now_ms as f64),
            None => clock_hm(until_ms, &device_time_zone(&self.app_settings(), &process_env())).unwrap_or_default(),
        }
    }
    fn provider_hold_key(&self, provider: &str) -> Option<String> {
        hold_keys::provider_hold_key(provider).map(str::to_string)
    }
    fn provider_hold_label(&self, hold_key: &str) -> String {
        hold_keys::provider_hold_label(hold_key).to_string()
    }
    fn effective_topics_routing(&self, task_switch: Option<bool>, selected: Option<&str>, scope: &str, created_at: Option<&str>) -> bool {
        let scope = DISPATCH_EFFORT_SCOPES.iter().find(|(name, _)| *name == scope).map_or(Scope::Task, |(_, scope)| *scope);
        task_coding_models::effective_topics_routing(task_switch, selected, scope, created_at)
    }
    fn task_model_selection(&self, model: Option<&str>) -> Value {
        let selection = task_coding_models::task_model_selection(model);
        json!({ "provider": selection.provider, "model": selection.model })
    }
    fn is_model_unavailable(&self, message: &str, code: Option<&str>) -> bool {
        // `String(error?.code || error?.message || "")`.
        let said = code.filter(|c| !c.is_empty()).unwrap_or(message);
        topics_server_capacity::api::is_model_unavailable(Some(said))
    }
    fn decide_night(&self, input: Value) -> Value {
        let number = |key: &str| input.get(key).and_then(Value::as_f64);
        let settings = self.app_settings();
        let decision = night_mode::decide_night(
            &SettingsClock(&settings),
            &NightModeState {
                enabled: input.get("enabled").and_then(Value::as_bool) == Some(true),
                until_hhmm: text(&input, "untilHHMM"),
                now_ms: number("now").unwrap_or_else(|| js::now_ms() as f64),
                load1: number("load1").unwrap_or(0.0),
                cores: number("cores").unwrap_or(1.0),
                busy_sessions: number("busySessions").unwrap_or(0.0),
                max_load_per_core: None,
                started_at_ms: number("startedAt"),
            },
        );
        match decision {
            NightDecision::Off => json!({ "action": "off" }),
            NightDecision::Dispatch => json!({ "action": "dispatch" }),
            NightDecision::Wait(reason) => json!({ "action": "wait", "reason": reason }),
            NightDecision::Expire(reason) => json!({ "action": "expire", "reason": reason }),
        }
    }
    fn deadline_from(&self, from_ms: i64, until_hhmm: &str) -> Option<i64> {
        let settings = self.app_settings();
        night_mode::deadline_from(&SettingsClock(&settings), from_ms as f64, until_hhmm).filter(|ms| ms.is_finite()).map(|ms| ms as i64)
    }
    fn publish_block(&self, machine_id: &str, project_id: &str, now_ms: i64) {
        lock(&self.state().publish_blocks).block(machine_id, project_id, now_ms, PUBLISH_BLOCK_MS);
    }
    fn set_held_resume_block(&self, task_id: &str, block: Option<Value>) {
        let block = block.and_then(|b| {
            Some(topics_server_capacity::api::DispatchBlock { kind: text(&b, "kind")?.to_string(), reason: text(&b, "reason")?.to_string(), heat: false, machine: text(&b, "machine").map(str::to_string) })
        });
        self.signal().set_held_resume(task_id, block);
    }
}

impl EventsPorts for DispatcherHost {
    fn has_delivered_work(&self, task: &Value) -> bool {
        board::has_delivered_work(text(task, "status"), text(task, "landingState"), text(task, "deliveryCommit"))
    }
}

/// `None`: not a turn end this build knows.
fn turn_end(end: &Value) -> Option<TurnEndInfo> {
    serde_json::from_value(end.clone()).ok()
}

impl TurnEndPorts for DispatcherHost {
    fn describe_turn_end(&self, end: &Value) -> String {
        turn_end(end).map_or_else(|| text(end, "end").unwrap_or_default().to_string(), |e| stop_reason::describe_turn_end(&e).to_string())
    }
    // An end nobody can read spends the attempt and goes to a person: never a free retry loop.
    fn consumes_attempt(&self, end: &Value) -> bool {
        turn_end(end).is_none_or(|e| stop_reason::consumes_attempt(&e))
    }
    fn should_resume(&self, end: &Value) -> bool {
        turn_end(end).is_some_and(|e| stop_reason::should_resume(&e))
    }
    fn needs_human(&self, end: &Value) -> bool {
        turn_end(end).is_none_or(|e| stop_reason::needs_human(&e))
    }
    fn set_board_hold_from_reset(&self, detail: Option<&str>) -> bool {
        let Some(holds) = self.holds() else { return false };
        let now = holds.now();
        let Some(wall) = provider_hold::hold_from_declared_reset(detail, now) else { return false };
        let request = HoldRequest { until_ms: wall.until_ms, window: wall.window, reason: wall.reason, provider: Some(BOARD_HOLD_KEY) };
        holds.set_provider_hold(request, now);
        true
    }
    fn is_agent_author(&self, author: Option<&str>) -> bool {
        comment_author::is_agent_author(author)
    }
    fn comment_asks_human(&self, content: Option<&str>) -> bool {
        let content = content.unwrap_or_default();
        match board::parse_question_block(content) {
            Some(parsed) => board::question_asks_human(Some(&parsed.options)),
            None => content.contains("```question"),
        }
    }
    fn status_event_enters(&self, content: &str, status: &str) -> bool {
        board::status_event_enters(content, status)
    }
    fn is_delivery_sheet_path(&self, path: &str) -> bool {
        media_kind::is_delivery_sheet_path(Some(path))
    }
}

impl UsagePorts for DispatcherHost {
    fn day_spend_sentence(&self, day_block: &str) -> String {
        topics_server_capacity::api::day_spend_sentence(day_block)
    }
    fn process_alive(&self, pid: i64) -> bool {
        topics_server_capacity::queues::heavy_slot_default::pid_alive(pid)
    }
}

impl KickoffPorts for DispatcherHost {
    fn card_evidence_dir(&self, task_id: &str) -> String {
        topics_server_worktrees::api::card_evidence_dir(&topics_server_core::dirs::app_data_dir(), task_id).to_string_lossy().into_owned()
    }
    fn work_branch(&self, project_id: &str) -> String {
        let repo = crate::wire::dispatcher::remote::project_path(&self.app, project_id);
        repo.map_or_else(|| "main".to_owned(), |repo| topics_server_core::work_branch::of(std::path::Path::new(&repo)))
    }
    fn board_text(&self) -> Value {
        json!({
            "landActionLabel": board::LAND_ACTION_LABEL,
            "commentAudienceRule": board::COMMENT_AUDIENCE_RULE,
            "reviewCardFields": board::REVIEW_CARD_FIELDS,
            "reviewCardNoDecision": board::REVIEW_CARD_NO_DECISION,
            "genericGatesRule": board::GENERIC_GATES_RULE,
            "acceptanceBarRule": board::ACCEPTANCE_BAR_RULE,
            "e2eCiCmd": E2E_CI_CMD,
            "unitCiCmd": UNIT_CI_CMD,
            "mainClaimRule": board::MAIN_CLAIM_RULE,
            "mainSyncRule": board::MAIN_SYNC_RULE,
            "realDataRule": board::REAL_DATA_RULE,
            "planApproveLabel": board::PLAN_APPROVE_LABEL,
            "planReviseLabel": board::PLAN_REVISE_LABEL,
            "outboundToolsRule": board::OUTBOUND_TOOLS_RULE,
            "workRefRule": board::WORK_REF_RULE,
            "feedbackAnswerRule": FEEDBACK_ANSWER_RULE,
        })
    }
    fn feedback_tags(&self, comments: &[Value]) -> Vec<String> {
        let field = |c: &Value, key: &str| text(c, key).unwrap_or_default().to_string();
        let thread: Vec<ThreadComment> = comments
            .iter()
            .map(|c| ThreadComment {
                id: field(c, "id"),
                author: field(c, "author"),
                content: field(c, "content"),
                kind: text(c, "kind").map(str::to_string),
                origin: text(c, "origin").map(str::to_string),
                created_at: field(c, "createdAt"),
            })
            .collect();
        pick_feedback(&thread).into_iter().map(|item| item.tag).collect()
    }
    fn acceptance_bar_line(&self, bar: &str) -> String {
        board::acceptance_bar_line(bar)
    }
    fn format_kickoff_rules(&self, rules: &str) -> Vec<String> {
        board::format_kickoff_rules(rules)
    }
    fn is_ci_evidence_check(&self, check: &Value) -> bool {
        text(check, "cmd").is_some_and(board::is_ci_evidence_check)
    }
    fn lessons_block(&self) -> Vec<String> {
        kickoff_lessons::lessons_block(&topics_server_core::dirs::app_data_dir())
    }
    fn process_platform(&self) -> String {
        topics_server_fleet::machine::host::platform().to_string()
    }
}

impl SupportHost for DispatcherHost {
    fn user_clock(&self, now_ms: i64) -> (String, String, String) {
        let zone = device_time_zone(&self.app_settings(), &process_env());
        let day = day_of(now_ms, &zone).unwrap_or_default();
        let time = clock_hm(now_ms, &zone).unwrap_or_default();
        (zone, day, time)
    }
    fn output_language(&self) -> String {
        resolve_output_language(&self.app_settings())
    }
    fn language_directive(&self, lang: Option<&str>) -> String {
        let lang = lang.map_or_else(|| self.output_language(), str::to_string);
        topics_agent_prompt::language_directive(&lang).to_string()
    }
}

impl FreeRules for DispatcherHost {
    fn is_free_auto_selection(&self, value: Option<&str>) -> bool {
        free_models::is_free_auto_selection(value)
    }
    fn is_free_task_model(&self, value: Option<&str>) -> bool {
        free_models::is_free_task_model(value)
    }
    fn count_free_gate_rejections(&self, comments: &[Value]) -> u32 {
        let found = free_models::count_free_gate_rejections(comments.iter().map(|c| text(c, "content")));
        u32::try_from(found).unwrap_or(u32::MAX)
    }
    fn free_route_verdict(&self, project_id: &str, board_path: Option<&str>, title: &str, description: Option<&str>, gate_rejections: u32) -> (bool, String) {
        let input = free_models::FreeRouteInput {
            board: free_models::FreeBoard { id: project_id.to_string(), path: board_path.map(str::to_string), ..Default::default() },
            text: title.to_string(),
            description: description.map(str::to_string),
            gate_rejections: Some(f64::from(gate_rejections)),
        };
        // With no name of the owner their private boards cannot be told apart: nothing goes free.
        let owners = self.app.ctx.db.read_blocking(|c| Ok(super::super::owner_names_or_profile(c))).unwrap_or_default();
        if owners.is_empty() {
            return (false, "nessun nome del proprietario (ownerNames): le board private non si riconoscono".into()); // allow-italian: thread note
        }
        let verdict = free_models::free_route_verdict(&input, &owners);
        (verdict.free, verdict.reason)
    }
    fn task_model_value(&self, provider: &str, model: &str) -> String {
        task_coding_models::task_model_value(provider, Some(model))
    }
    fn resolve_provider(&self, value: &str) -> Result<(), String> {
        match self.resolve_task_provider(Some(value), Some(false)) {
            Some(found) => found.map(drop).map_err(|e| e.message),
            None => {
                not_wired_once("DispatcherDeps.resolveTaskProvider");
                Err("not wired: resolveTaskProvider".into())
            }
        }
    }
}

impl Pricing for DispatcherHost {
    fn has_price(&self, model: &str) -> bool {
        topics_server_metering::money::api::model_price(model).is_some()
    }
    fn cost_with_cache(&self, parts: &CostParts) -> f64 {
        topics_server_metering::money::pricing::calculate_cost_with_cache(&CacheCost {
            model: &parts.model,
            fresh_input_tokens: parts.fresh_input_tokens,
            output_tokens: parts.output_tokens,
            fast_mode: false,
            cache_read_tokens: parts.cache_read_tokens,
            cache_creation_tokens: parts.cache_creation_tokens,
            cache_creation1h_tokens: parts.cache_creation_1h_tokens,
        })
    }
    fn cost_tokens(&self, billable: f64, cache_read: f64) -> f64 {
        topics_server_metering::money::pricing::cost_tokens(Some(&TokenParts { billable, cache_read }))
    }
}
