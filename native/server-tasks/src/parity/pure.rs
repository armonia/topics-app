//! `pure.<function>`: the rules of `shared/*` on the arguments of the test.

use serde::de::DeserializeOwned;
use serde_json::{json, Value};

use super::{to_value, Answer};
use crate::api::TaskError;
use crate::pure::*;

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}

fn of<T: DeserializeOwned + Default>(v: &Value) -> T {
    serde_json::from_value(v.clone()).unwrap_or_default()
}

fn maybe<T: DeserializeOwned>(v: &Value) -> Option<T> {
    serde_json::from_value(v.clone()).ok()
}

fn list(v: &Value) -> Vec<String> {
    of(v)
}

fn provider_error(e: task_coding_models::ProviderError) -> TaskError {
    use task_coding_models::ProviderError;
    let code = match e {
        ProviderError::Pending { .. } => ProviderError::PENDING_CODE,
        ProviderError::Unavailable(_) => "internal",
    };
    TaskError::new(code, e.message())
}

/// `args` is the array of arguments of the TypeScript function.
pub(crate) fn call(name: &str, args: &Value) -> Answer {
    use board_contract as contract;
    use board_parking as parking;
    use board_questions as questions;
    use task_coding_models as coding;
    let a = &args[0];
    let b = &args[1];
    let c = &args[2];
    let s = a.as_str();
    let snapshot = |v: &Value| maybe::<coding::ProvidersSnapshot>(v);
    let value: Value = match name {
        "constants" => json!(board_base::ALL.iter().map(|(k, v)| (k.to_string(), json!(v))).collect::<serde_json::Map<_, _>>()),
        "datesParse" => json!(list(a).iter().map(|d| js_text::date_parse(d)).collect::<Vec<_>>()),

        "agentCardGaps" => json!(agent_card_contract::agent_card_gaps(
            a["description"].as_str(),
            a["bar"].as_str(),
            a["source"].as_str(),
            a["hasDirectory"].as_bool().unwrap_or(false)
        )),
        "isReminderSyncSource" => json!(agent_card_contract::is_reminder_sync_source(s)),
        "automationCardReason" => json!(agent_card_contract::automation_card_reason(a["blocks"].as_str(), a["source"].as_str(), a["kind"].as_str())),

        "projectIdForPath" => json!(board_base::project_id_for_path(text(a))),
        "formatStatusEvent" => json!(board_base::format_status_event(text(a), text(b), c.as_str())),
        "parseStatusEvent" => json!(board_base::parse_status_event(text(a))),
        "statusEventEnters" => json!(board_base::status_event_enters(text(a), text(b))),
        "missingReviewCardFields" => json!(board_base::missing_review_card_fields(text(a))),
        "formatKickoffRules" => json!(board_base::format_kickoff_rules(text(a))),
        "acceptanceBarLine" => json!(board_base::acceptance_bar_line(text(a))),
        "readTaskWeight" => json!(board_base::read_task_weight(s)),
        "isAgentWorking" => json!(board_base::is_agent_working(s)),

        "isCiEvidenceCheck" => json!(contract::is_ci_evidence_check(text(&a["cmd"]))),
        "ciVerdictMissing" => json!(contract::ci_verdict_missing(a["checksState"].as_str(), maybe::<Vec<contract::CheckRun>>(&a["checks"]).as_deref())),
        "ciEvidenceNamesAJob" => json!(contract::ci_evidence_names_a_job(text(&a["cmd"]))),
        "ciEvidenceJobName" => json!(contract::ci_evidence_job_name(text(&a["cmd"]))),
        "ciEvidenceWorkflow" => json!(contract::ci_evidence_workflow(text(&a["cmd"]))),
        "clampGlobalCap" => json!(contract::clamp_global_cap(a.as_f64().unwrap_or(f64::NAN))),
        "isGlobalCapOff" => json!(contract::is_global_cap_off(a["auto"].as_bool().unwrap_or(false), a["max"].as_f64().unwrap_or(f64::NAN))),
        "effectiveDispatchCap" => json!(contract::effective_dispatch_cap(a["auto"].as_bool().unwrap_or(false), a["max"].as_f64().unwrap_or(f64::NAN), b.as_f64())),
        "sizingDispatchCap" => json!(contract::sizing_dispatch_cap(a["auto"].as_bool().unwrap_or(false), a["max"].as_f64().unwrap_or(f64::NAN), b.as_f64())),
        "boardSettings" => json!(of::<contract::BoardSettings>(a)),
        "checkRuns" => json!(of::<Vec<contract::CheckRun>>(a)),

        "toFeedTask" => Value::Object(board_feed::to_feed_task(&of(a))),
        "toProjectListTask" => Value::Object(board_feed::to_project_list_task(&of(a))),

        "noteParkedChildrenResolved" => json!(parking::note_parked_children_resolved(text(a), b.as_i64().unwrap_or(0))),
        "isMachineNote" => json!(parking::is_machine_note(text(a))),
        "waitReasonKey" => json!(parking::wait_reason_key(text(a))),
        "parseWaitUntil" => json!(parking::parse_wait_until(text(a), b.as_i64().unwrap_or(0))),
        "normalizeActionLabel" => json!(parking::normalize_action_label(text(a))),
        "hasPlanApproveOption" => json!(parking::has_plan_approve_option(&list(a))),
        "isLandActionLabel" => json!(parking::is_land_action_label(s)),
        "isPublishActionLabel" => json!(parking::is_publish_action_label(s)),
        "isRequeueParkedLabel" => json!(parking::is_requeue_parked_label(s)),
        "isArchiveParkedLabel" => json!(parking::is_archive_parked_label(s)),
        "isTakeOverParkedLabel" => json!(parking::is_take_over_parked_label(s)),
        "isPromoteParkedLabel" => json!(parking::is_promote_parked_label(s)),
        "isBoardActionLabel" => json!(parking::is_board_action_label(s)),
        "isAncestorAtWork" => json!(parking::is_ancestor_at_work(&of(a))),
        "isUnattributedSubtask" => json!(parking::is_unattributed_subtask(&of(a))),
        "deriveSubtaskWork" => json!(parking::derive_subtask_work(&of(a), &of::<Vec<parking::WorkRow>>(b))),

        "parseQuestionBlock" => json!(questions::parse_question_block(text(a))),
        "questionAsksHuman" => json!(questions::question_asks_human(maybe::<Vec<String>>(&a["options"]).as_deref())),
        "isThreadSpeech" => json!(!a.is_null() && questions::is_thread_speech(a["kind"].as_str())),
        "isPersonSpeech" => json!(!a.is_null() && questions::is_person_speech(a["kind"].as_str(), a["author"].as_str(), a["quiet"].as_bool())),
        "pendingQuestionComment" => {
            let rows: Vec<questions::ThreadRow> = of(a);
            questions::pending_question_comment(&rows).map_or(Value::Null, |i| a[i].clone())
        }
        "pressedADeadQuickReply" => json!(questions::pressed_a_dead_quick_reply(&of::<Vec<questions::ThreadRow>>(a), text(b), text(c))),
        "pendingQuestion" => json!(questions::pending_question(&of::<Vec<questions::ThreadRow>>(a))),
        "showsLandingDebt" => json!(questions::shows_landing_debt(text(&a["status"]), a["landingState"].as_str(), a["deliveryCommit"].as_str())),
        "hasDeliveredWork" => json!(questions::has_delivered_work(a["status"].as_str(), a["landingState"].as_str(), a["deliveryCommit"].as_str())),
        "isLandedWork" => json!(questions::is_landed_work(a["landingState"].as_str())),
        "hasCodeToLand" => json!(board::has_code_to_land(&of(a))),

        "recordedActor" => json!(comment_author::recorded_actor(text(a), b.as_str())),
        "agentAuthor" => json!(comment_author::agent_author(s)),
        "canonicalAgentAuthor" => json!(comment_author::canonical_agent_author(s)),
        "commentAuthorLabel" => json!(comment_author::comment_author_label(s)),
        "agentAuthorSql" => json!(comment_author::agent_author_sql(s.unwrap_or("author"))),
        "parseClaudeModelId" => json!(claude_model_id::parse_claude_model_id(text(a))
            .map(|p| json!({ "family": p.family, "major": p.major, "minor": p.minor, "rank": p.rank }))),

        "taskModelSelection" => json!(coding::task_model_selection(s)),
        "taskModelValue" => json!(coding::task_model_value(text(a), b.as_str())),
        "taskExecutionOptions" => json!(coding::task_execution_options(snapshot(a).as_ref())),
        "availableTaskModels" => json!(coding::available_task_models(snapshot(a).as_ref())),
        "nativeModelId" => json!(coding::native_model_id(text(a))),
        "isTopicsModelServed" => json!(coding::is_topics_model_served(s, maybe::<Vec<String>>(b).as_deref())),
        "topicsCatalogPending" => json!(coding::topics_catalog_pending(snapshot(a).as_ref())),
        "automaticChatTarget" => json!(coding::automatic_chat_target(a.as_bool(), b.as_str(), c.as_str())),
        "effectiveTopicsRouting" => json!(coding::effective_topics_routing(
            a.as_bool(),
            b.as_str(),
            maybe(c).unwrap_or(coding::Scope::Task),
            args[3].as_str()
        )),
        "topicsRoute" => json!(coding::topics_route(
            a.as_bool(),
            b["provider"].as_str(),
            b["model"].as_str(),
            snapshot(c).as_ref(),
            maybe(&args[3]).unwrap_or(coding::Scope::Task),
            args[4].as_str(),
            args[5].as_str()
        )),
        "taskProviderForModel" => {
            return Some(
                coding::task_provider_for_model(s, snapshot(b).as_ref(), c.as_bool().unwrap_or(false))
                    .map(|p| json!(p))
                    .map_err(provider_error),
            )
        }
        "reusedSessionRouting" => json!(coding::reused_session_routing(s, maybe::<coding::Session>(b).as_ref(), c.as_bool())),
        "reusedSessionRouteConflict" => json!(coding::reused_session_route_conflict(s, maybe::<coding::Session>(b).as_ref(), c.as_bool())),
        "taskModelMatchesSession" => json!(coding::task_model_matches_session(s, maybe::<coding::Session>(b).as_ref(), c.as_bool())),

        "estimateBasis" => json!(task_countdown::estimate_basis(&of::<Vec<Value>>(a).iter().map(|d| d["agentMs"].as_f64().unwrap_or(f64::NAN)).collect::<Vec<_>>())),
        "revisedEstimate" => {
            let basis = task_countdown::EstimateBasis {
                departure_ms: a["departureMs"].as_f64().unwrap_or(0.0),
                history_ms: of(&a["historyMs"]),
            };
            json!(task_countdown::revised_estimate(&basis, b.as_f64().unwrap_or(0.0)))
        }

        "isTaskLabel" => json!(s.is_some_and(task_labels::is_task_label)),
        "isCloserLabel" => json!(s.is_some_and(task_labels::is_closer_label)),
        "isKindLabel" => json!(s.is_some_and(task_labels::is_kind_label)),
        "isUserVisibleFile" => json!(task_labels::is_user_visible_file(text(a))),
        "isDocumentFile" => json!(task_labels::is_document_file(text(a))),
        "isTestFile" => json!(task_labels::is_test_file(text(a))),
        "isBuildFile" => json!(task_labels::is_build_file(text(a))),
        "deriveCloser" => json!(task_labels::derive_closer(&list(a))),
        "deriveKind" => json!(task_labels::derive_kind(&of::<Vec<task_labels::TaskFile>>(a))),
        "whoCloses" => json!(task_labels::who_closes(&list(a), b.as_str())),
        "normalizeLabels" => json!(task_labels::normalize_labels(&of::<Vec<Value>>(a))),

        "selectTaskSessionPeek" => json!(task_session_peek::select_task_session_peek(
            &of(a),
            &of::<Vec<task_session_peek::PeekMessage>>(b),
            c.as_str(),
            maybe::<task_session_peek::PeekStream>(&args[3]).as_ref()
        )),
        "lastMessageLines" => json!(task_session_peek::last_message_lines(text(a), b.as_i64().unwrap_or(3))),

        "attemptHasWork" => json!(task_attempt::attempt_has_work(&of(a))),
        "formatAttemptStat" => json!(task_attempt::format_attempt_stat(&of(a))),
        "formatFanoutComment" => json!(task_attempt::format_fanout_comment(&of::<Vec<task_attempt::TaskAttempt>>(a))),

        "normalizeTaskText" => json!(task_similarity::normalize_task_text(text(a))),
        "tokenizeTaskText" => json!(task_similarity::tokenize_task_text(text(a))),
        "compareTasks" => json!(task_similarity::compare_tasks(
            text(a),
            text(b),
            c.as_f64().unwrap_or(task_similarity::DUPLICATE_THRESHOLD),
            args[3].as_str(),
            args[4].as_str()
        )),
        "findNeighbours" => {
            let opts = task_similarity::NeighbourOptions {
                limit: c["limit"].as_u64().map(|n| n as usize),
                min_score: c["minScore"].as_f64(),
                description: c["description"].as_str(),
            };
            json!(task_similarity::find_neighbours(text(a), &of::<Vec<Value>>(b), &opts))
        }
        "findDuplicateGroups" => json!(task_similarity::find_duplicate_groups(&of::<Vec<Value>>(a))),

        "taskIdFromSegment" => json!(task_slug::task_id_from_segment(text(a))),
        "taskToolName" => json!(task_tool::task_tool_name(text(a))),
        "taskIdOf" => json!(task_tool::task_id_of(a, b.as_str())),
        "taskToolCall" => json!(task_tool::task_tool_call(text(a), b, c.as_str())),
        _ => return None,
    };
    Some(to_value(value))
}
