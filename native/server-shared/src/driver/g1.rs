//! The functions of group g1, by `<module>.<function>`.

use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::{json, Value};
use topics_server_core::js;

use crate::server::server_types as st;
use crate::shared::types as t;
use crate::shared::*;

fn parse<T: DeserializeOwned>(value: &Value) -> Result<T, String> {
    serde_json::from_value(value.clone()).map_err(|e| e.to_string())
}

fn out<T: Serialize>(value: T) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|e| e.to_string())
}

/// The answer as the string `JSON.stringify` writes; `null` stays `null`.
fn written<T: Serialize>(value: T) -> Result<Value, String> {
    let value = out(value)?;
    Ok(if value.is_null() { value } else { Value::from(js::stringify(&value)) })
}

/// The value read into its Rust type and written back as `JSON.stringify` would.
fn through<T: DeserializeOwned + Serialize>(value: &Value) -> Result<Value, String> {
    Ok(Value::from(js::stringify(&out(parse::<T>(value)?)?)))
}

macro_rules! round_trip {
    ($name:expr, $value:expr, [$($kind:ident: $ty:ty),* $(,)?]) => {
        match $name {
            $(stringify!($kind) => through::<$ty>($value),)*
            other => Err(format!("unknown type {other}")),
        }
    };
}

fn round_trip(name: &str, value: &Value) -> Result<Value, String> {
    round_trip!(name, value, [
        DiscordActivity: t::DiscordActivity, DiscordPresenceStatus: t::DiscordPresenceStatus, ProfileStats: t::ProfileStats,
        ToolPermissionRequest: t::ToolPermissionRequest, ToolPermissionOutcome: t::ToolPermissionOutcome, PresenceTab: t::PresenceTab,
        ToolGrant: t::ToolGrant, ApprovableCardView: t::ApprovableCardView, AskUserQuestionItem: t::AskUserQuestionItem,
        UserInputSchema: t::UserInputSchema, ToolUserResponse: t::ToolUserResponse, ProviderRequirement: t::ProviderRequirement,
        ProviderSnapshotEntry: t::ProviderSnapshotEntry, ModelInfo: t::ModelInfo, ProvidersSnapshot: t::ProvidersSnapshot,
        ClaudeSessionError: t::ClaudeSessionError, AcpUsageUpdate: t::AcpUsageUpdate, TurnCostProbe: t::TurnCostProbe,
        SessionCostProbe: t::SessionCostProbe, WSProvidersSnapshotMessage: t::WSProvidersSnapshotMessage,
        ToolCallDetail: t::ToolCallDetail, ToolCall: t::ToolCall, WakeEvent: t::WakeEvent, ContentBlock: t::ContentBlock,
        SubagentResultCard: t::SubagentResultCard, Topic: t::Topic, Project: t::Project, Worktree: t::Worktree, Machine: t::Machine,
        TopicsFilter: t::TopicsFilter, TopicsData: t::TopicsData, UnreadData: t::UnreadData, Checkpoint: t::Checkpoint,
        ProviderChatMessage: t::ProviderChatMessage, StoredCompactionMarker: t::StoredCompactionMarker,
        ClaudeSessionState: t::ClaudeSessionState, TopicGoal: t::TopicGoal, WSGoalUpdatedMessage: t::WSGoalUpdatedMessage,
        StoredMessage: st::StoredMessage, ReattachedPartial: st::ReattachedPartial, ThreadLoadOpts: st::ThreadLoadOpts,
        ThreadSkeletonNode: st::ThreadSkeletonNode, StreamRetryInfo: st::StreamRetryInfo, ActiveStream: st::ActiveStream,
        AccountState: account::AccountState, AgentStartCapabilityContract: agent_start_capability::AgentStartCapabilityContract,
        AgentToolsInventory: agent_tools::AgentToolsInventory, AgentToolsSettings: agent_tools::AgentToolsSettings,
        HealthProblem: agents_health::HealthProblem, RegistryIssue: agents_health::RegistryIssue,
        ConnectionRow: connections::ConnectionRow, PublicConnection: connections::PublicConnection,
        ConnectionRequest: connections::ConnectionRequest, FriendshipEdge: friendship::FriendshipEdge,
        ProfilePrivacy: profile::ProfilePrivacy, FollowCounts: profile::FollowCounts,
        DirectEndpointConfig: direct_endpoints::DirectEndpointConfig, DirectEndpointView: direct_endpoints::DirectEndpointView,
        DirectEndpointInput: direct_endpoints::DirectEndpointInput,
    ])
}

macro_rules! wire {
    ($($ty:ty),* $(,)?) => {
        vec![$((stringify!($ty).rsplit("::").next().unwrap_or_default().replace(' ', ""), <$ty>::ALL.iter().map(|v| v.as_str()).collect::<Vec<_>>())),*]
    };
}

/// Every closed union with the strings it writes.
fn unions() -> Value {
    let all = wire![
        t::OutputLanguage, t::DiscordDetailLevel, t::AgentRuntime, t::DiscordConnectionState, t::ToolCallStatus, t::PermissionDecision,
        t::ProviderStatus, t::ClaudeSessionPhase, t::AskEndReason, t::TurnEndCause, t::MachineStopCause, t::AutonomyLevel,
        t::PermissionPolicy,
        t::PublishMode, t::WorktreeSource, t::ProviderContextStrategy, t::GoalStatus, t::GoalStepStatus, t::GoalLoopState,
        st::MessageEndReason, account::CodiceAccount, agent_action::AgentAction, fallback_engines::FallbackEngine,
        friendship::FriendshipState,
    ];
    Value::Object(all.into_iter().map(|(name, values)| (name, json!(values))).collect())
}

fn constants() -> Value {
    json!({
        "DEFAULT_AGENT_RUNTIME": t::DEFAULT_AGENT_RUNTIME.as_str(),
        "SEND_NOW_STOP_CAUSE": t::SEND_NOW_STOP_CAUSE,
        "MAIN_AGENT": agent_home::MAIN_AGENT,
        "AGENT_WAIT_WINDOW_MINUTES": agent_wait_cap::AGENT_WAIT_WINDOW_MINUTES,
        "AGENT_WAIT_STREAK_CAP": agent_wait_cap::AGENT_WAIT_STREAK_CAP,
        "CLAUDE_NEWEST": [claude_model_id::CLAUDE_NEWEST.opus, claude_model_id::CLAUDE_NEWEST.sonnet, claude_model_id::CLAUDE_NEWEST.haiku, claude_model_id::CLAUDE_NEWEST.fable],
        "AGENT_AUTHOR_PREFIX": comment_author::AGENT_AUTHOR_PREFIX,
        "GUEST_AUTHOR_PREFIX": comment_author::GUEST_AUTHOR_PREFIX,
        "UNKNOWN_AGENT_ID": comment_author::UNKNOWN_AGENT_ID,
        "UNIDENTIFIED_AGENT_ID": comment_author::UNIDENTIFIED_AGENT_ID,
        "CONNECTION_EARLY_RENEW_MS": connections::CONNECTION_EARLY_RENEW_MS,
        "CONNECTION_MAX_RENEW_AGE_MS": connections::CONNECTION_MAX_RENEW_AGE_MS,
        "CONNECTION_ROUND_MS": connections::CONNECTION_ROUND_MS,
        "CREATED_BY_HUMAN": created_by::CREATED_BY_HUMAN,
        "API_CALLER_CREATED_BY": created_by::API_CALLER_CREATED_BY,
        "UNOWNED_BACKLOG_MS": created_by::UNOWNED_BACKLOG_MS,
        "EFFORT_TIERS": effort::EFFORT_TIERS,
        "CODEX_REASONING_EFFORTS": effort::CODEX_REASONING_EFFORTS,
        "MUSE_REASONING_EFFORTS": effort::MUSE_REASONING_EFFORTS,
        "SUBAGENT_MODELS": subagent_models::SUBAGENT_MODELS,
        "SUBAGENT_EFFORTS": subagent_models::SUBAGENT_EFFORTS,
        "FIXED_MAKERS": model_maker::FIXED_MAKERS,
        "MAKER_LABELS": model_maker::MAKER_LABELS.iter().map(|(k, v)| (k.to_string(), json!(v))).collect::<serde_json::Map<_, _>>(),
        "FREE_ENDPOINT_ID": free_models::FREE_ENDPOINT_ID,
        "FREE_RUNTIME": free_models::FREE_RUNTIME,
        "FREE_MODELS": free_models::FREE_MODELS,
        "DEFAULT_FREE_MODEL": free_models::DEFAULT_FREE_MODEL,
        "FREE_AUTO_SELECTION": free_models::FREE_AUTO_SELECTION,
        "FREE_GATE_MAX_REJECTIONS": free_models::FREE_GATE_MAX_REJECTIONS,
        "FREE_GATE_REJECT_MARK": free_models::FREE_GATE_REJECT_MARK,
        "FREE_GATE_FALLBACK_MARK": free_models::FREE_GATE_FALLBACK_MARK,
        "DIRECT_PROVIDER_PREFIX": direct_endpoints::DIRECT_PROVIDER_PREFIX,
        "STANDARD_CACHE_READ": model_pricing::STANDARD_CACHE_READ,
        "AGENT_ID_SHORT_CHARS": comment_author::AGENT_ID_SHORT_CHARS,
    })
}

fn dispatch(name: &str, args: &[Value]) -> Option<Result<Value, String>> {
    let arg = |i: usize| args.get(i).unwrap_or(&Value::Null);
    let text = |i: usize| arg(i).as_str();
    let string = |i: usize| text(i).unwrap_or("");
    let number = |i: usize| arg(i).as_f64().unwrap_or(f64::NAN);
    let numbers = |i: usize| arg(i).as_array().map(|a| a.iter().filter_map(Value::as_f64).collect::<Vec<_>>()).unwrap_or_default();
    let strings = |i: usize| arg(i).as_array().map(|a| a.iter().filter_map(Value::as_str).collect::<Vec<_>>()).unwrap_or_default();
    Some(match name {
        "types.round_trip" => round_trip(string(0), arg(1)),
        "types.unions" => Ok(unions()),
        "types.constants" => Ok(constants()),
        "types.is_awaiting_human" => Ok(json!(t::is_awaiting_human(text(0).and_then(t::ToolCallStatus::parse)))),
        "agent_action.is_agent_action" => Ok(json!(agent_action::is_agent_action(arg(0)))),
        "agent_action.is_tool_wait_name" => Ok(json!(agent_action::is_tool_wait_name(text(0)))),
        "agent_action.classify_tool_action" => Ok(json!(agent_action::classify_tool_action(string(0), arg(1) == &Value::Bool(true)).as_str())),
        "agent_action.is_command_call" => Ok(json!(agent_action::is_command_call(text(0), arg(1)))),
        "agent_action.stream_frame_action" => parse(arg(0)).map(|frame| {
            json!(agent_action::stream_frame_action(&frame, text(1).and_then(agent_action::AgentAction::parse)).map(|a| a.as_str()))
        }),
        "agent_home.agent_of_path" => Ok(json!(agent_home::agent_of_path(text(0)))),
        "agent_home.is_agent_path" => Ok(json!(agent_home::is_agent_path(text(0)))),
        "agent_home.agent_name" => Ok(json!(agent_home::agent_name(string(0)))),
        "agent_home.agent_id_of_name" => Ok(json!(agent_home::agent_id_of_name(text(0)))),
        "agent_identity.parse_identity" => out(agent_identity::parse_identity(string(0))),
        "agent_identity.write_identity" => parse(arg(1)).map(|change| json!(agent_identity::write_identity(string(0), &change))),
        "agent_owned.is_agent_owned_topic" => {
            parse::<Option<agent_owned::AgentOwnershipFields>>(arg(0)).map(|f| json!(agent_owned::is_agent_owned_topic(f.as_ref())))
        }
        "agent_wait_cap.agent_wait_window_minutes" => Ok(json!(agent_wait_cap::agent_wait_window_minutes(number(0)))),
        "claude_model_id.parse_claude_model_id" => out(claude_model_id::parse_claude_model_id(string(0))),
        "claude_model_id.newest_key_of_family" => {
            Ok(json!(claude_model_id::ClaudeFamily::parse(string(0)).and_then(|f| claude_model_id::newest_key_of_family(f, strings(1)))))
        }
        "claude_model_id.newer_than_table_key" => Ok(json!(claude_model_id::newer_than_table_key(string(0), &strings(1)))),
        "comment_author.recorded_actor" => Ok(json!(comment_author::recorded_actor(string(0), text(1)))),
        "comment_author.agent_author" => Ok(json!(comment_author::agent_author(text(0)))),
        "comment_author.canonical_agent_author" => Ok(json!(comment_author::canonical_agent_author(text(0)))),
        "comment_author.is_agent_author" => Ok(json!(comment_author::is_agent_author(text(0)))),
        "comment_author.agent_author_sql" => Ok(json!(comment_author::agent_author_sql(text(0)))),
        "comment_author.comment_author_label" => out(comment_author::comment_author_label(text(0))),
        "created_by.parse_created_by" => Ok(json!(created_by::parse_created_by(arg(0)))),
        "created_by.split_created_by" => out(created_by::split_created_by(text(0))),
        "direct_endpoints.slugify_endpoint_label" => Ok(json!(direct_endpoints::slugify_endpoint_label(string(0)))),
        "direct_endpoints.provider_name_for_endpoint" => Ok(json!(direct_endpoints::provider_name_for_endpoint(string(0)))),
        "direct_endpoints.is_direct_provider_name" => Ok(json!(direct_endpoints::is_direct_provider_name(string(0)))),
        "direct_endpoints.validate_direct_endpoint" => {
            written(direct_endpoints::validate_direct_endpoint(arg(0)))
        }
        "fallback_engines.is_fallback_engine" => Ok(json!(fallback_engines::is_fallback_engine(arg(0)))),
        "free_models.is_free_model_id" => Ok(json!(free_models::is_free_model_id(text(0)))),
        "free_models.is_free_task_model" => Ok(json!(free_models::is_free_task_model(text(0)))),
        "free_models.is_free_auto_selection" => Ok(json!(free_models::is_free_auto_selection(text(0)))),
        "free_models.is_private_board" => parse(arg(0)).map(|b| json!(free_models::is_private_board(&b, &parse::<Vec<String>>(arg(1)).unwrap_or_default()))),
        "free_models.free_route_verdict" => parse(arg(0)).and_then(|i| out(free_models::free_route_verdict(&i, &parse::<Vec<String>>(arg(1)).unwrap_or_default()))),
        "free_models.count_free_gate_rejections" => Ok(json!(free_models::count_free_gate_rejections(
            arg(0).as_array().map(Vec::as_slice).unwrap_or_default().iter().map(|c| c["content"].as_str())
        ))),
        "free_models.free_gate_outcome" => parse(arg(0)).and_then(|a| out(free_models::free_gate_outcome(&a))),
        "free_models.free_usage_rows" => parse(arg(0)).and_then(|r| out(free_models::free_usage_rows(r))),
        // Prices are written through `stringify`: `2` and not `2.0`.
        "model_pricing.model_price" => written(model_pricing::model_price(string(0))),
        "model_pricing.own_model_price" => written(model_pricing::own_model_price(string(0))),
        "model_pricing.cache_read_rate" => Ok(json!(model_pricing::cache_read_rate(text(0)))),
        "model_pricing.rates_for_prompt" => Ok(match model_pricing::model_price(string(0)) {
            Some(row) => Value::from(js::stringify(&json!(model_pricing::rates_for_prompt(&row, number(1), arg(2) == &Value::Bool(true))))),
            None => Value::Null,
        }),
        "model_maker.bare_model_id" => Ok(json!(model_maker::bare_model_id(string(0)))),
        "model_maker.maker_label" => Ok(json!(model_maker::maker_label(string(0)))),
        "model_maker.model_maker" => out(model_maker::model_maker(string(0), string(1), text(2))),
        "model_maker.engine_maker" => Ok(json!(model_maker::engine_maker(string(0)))),
        "model_merge_key.merge_key" => Ok(json!(model_merge_key::merge_key(string(0)))),
        "model_merge_key.family_version" => {
            written(model_merge_key::family_version(string(0)))
        }
        "model_merge_key.compare_versions" => Ok(json!(model_merge_key::compare_versions(&numbers(0), &numbers(1)))),
        "provider_labels.provider_label" => Ok(json!(provider_labels::provider_label(string(0)))),
        _ => return None,
    })
}

/// `None`: not a function of this group.
pub fn call(name: &str, args: &[Value]) -> Option<Result<Value, String>> {
    dispatch(name, args)
}
