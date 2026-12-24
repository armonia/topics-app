//! Parity entry points of group g2. What belongs to other cards arrives as
//! arguments: the test computes it with Bun's own function and hands it over.

use std::borrow::Cow;
use std::collections::HashSet;

use serde_json::{json, Value};

use crate::ports::{CliCommandReader, TaskSlug, ToolDetailDeps};
use crate::server::{escape_html, secret_redaction, slash_command_source as slash};
use crate::shared::*;

/// Fake of the three dependencies of `derive_tool_detail`.
struct Given<'a>(&'a Value);

impl ToolDetailDeps for Given<'_> {
    fn is_plan_file(&self, _: &str) -> bool {
        self.0["plan"].as_bool().unwrap_or(false)
    }
    fn batch_edit_unified_diff(&self, _: &[Value]) -> Result<String, String> {
        match self.0["diffError"].as_str() {
            Some(error) => Err(error.into()),
            None => Ok(self.0["diff"].as_str().unwrap_or_default().into()),
        }
    }
    fn task_tool_call(&self, _: &str, _: Option<&Value>, _: Option<&str>) -> Option<Value> {
        Some(self.0["card"].clone()).filter(|c| !c.is_null())
    }
}

impl TaskSlug for Given<'_> {
    fn task_id_from_segment(&self, segment: &str) -> String {
        self.0[segment].as_str().unwrap_or(segment).into()
    }
}

impl CliCommandReader for Given<'_> {
    fn read_cli_command_list(&self, _: &Value) -> Option<Vec<slash::EngineCommand>> {
        serde_json::from_value(self.0.clone()).ok()
    }
}

/// A value and whether Bun would have returned its input itself.
fn shared_ref<T: ?Sized + ToOwned + serde::Serialize>(out: Cow<'_, T>) -> Value {
    json!({ "same": matches!(out, Cow::Borrowed(_)), "value": &*out })
}

fn dispatch(name: &str, args: &[Value]) -> Option<Result<Value, String>> {
    let null = Value::Null;
    let arg = |i: usize| args.get(i).unwrap_or(&null);
    let opt = |i: usize| args.get(i).and_then(Value::as_str);
    let text = |i: usize| opt(i).unwrap_or_default();
    let list = |i: usize| args.get(i).and_then(Value::as_array).map(Vec::as_slice);
    let items = |i: usize| list(i).unwrap_or_default();
    let number = |i: usize| arg(i).as_f64().unwrap_or(f64::NAN);
    let target = || serde_json::from_value::<tab_link::TabTarget>(arg(0).clone()).unwrap_or_default();
    let ids = || list(1).map(|l| l.iter().filter_map(|v| v.as_str().map(String::from)).collect::<HashSet<_>>());
    let (module, function) = name.split_once('.')?;
    let out: Value = match (module, function) {
        ("escape_html", "escapeHtml") => escape_html::escape_html(text(0)).into(),
        ("secret_redaction", "redactSecrets") => secret_redaction::redact_secrets(text(0)).into_owned().into(),
        ("secret_redaction", "redactDeep") => shared_ref(secret_redaction::redact_deep(arg(0))),
        ("slash", "isValidSlashCommandName") => slash::is_valid_slash_command_name(text(0)).into(),
        ("slash", "commandDirs") => json!(slash::command_dirs(text(0), text(1))),
        ("slash", "skillDirs") => json!(slash::skill_dirs(text(0))),
        ("slash", "readSlashCommandSource") => {
            json!(slash::read_slash_command_source(text(0), text(1), text(2), arg(3).as_u64().map(|n| n as usize)))
        }
        ("slash", "disabledSkillNames") => json!(slash::disabled_skill_names(text(0), text(1))),
        ("slash", "listSlashCommandFiles") => json!(slash::list_slash_command_files(text(0), text(1))),
        ("slash", "isKnownSlashCommand") => slash::is_known_slash_command(text(0), text(1), opt(2), opt(3)).into(),
        ("slash", "recordEngineCommands") => {
            let commands: Vec<slash::EngineCommand> = serde_json::from_value(arg(1).clone()).ok()?;
            slash::record_engine_commands(text(0), &commands, text(2), opt(3));
            Value::Null
        }
        ("slash", "engineCommandsFor") => json!(slash::engine_commands_for(opt(0), text(1), opt(2))),
        ("slash", "recordCliSlashCommands") => {
            slash::record_cli_slash_commands(&Given(arg(2)), text(0), arg(1));
            Value::Null
        }
        ("slash", "resetCliSlashCommands") => {
            slash::reset_cli_slash_commands();
            Value::Null
        }
        ("error_text", "readableErrorText") => error_text::readable_error_text(text(0)).into(),
        ("i18n", "it") => i18n_views_it::VIEWS_IT.iter().map(|e| json!(e)).collect(),
        ("i18n", "en") => i18n_views_en::VIEWS_EN.iter().map(|e| json!(e)).collect(),
        ("media_kind", "isVideoPath") => media_kind::is_video_path(opt(0)).into(),
        ("media_kind", "isImagePath") => media_kind::is_image_path(opt(0)).into(),
        ("media_kind", "isPreviewablePath") => media_kind::is_previewable_path(opt(0)).into(),
        ("media_kind", "isDeliverySheetPath") => media_kind::is_delivery_sheet_path(opt(0)).into(),
        ("media_kind", "isAutoCapturedPreview") => media_kind::is_auto_captured_preview(opt(0)).into(),
        ("reasoning", "splitSentences") => json!(reasoning_sentences::split_sentences(text(0))),
        ("reasoning", "isTranslatableSentence") => reasoning_sentences::is_translatable_sentence(text(0)).into(),
        ("prompt", "hasMachineMark") => prompt_number::has_machine_mark(args.first()).into(),
        ("prompt", "machineRowSql") => prompt_number::machine_row_sql().into(),
        ("prompt", "isPersonPrompt") => return Some(prompt_number::is_person_prompt(arg(0), ids().as_ref()).map(Value::from)),
        ("prompt", "promptNumbers") => return Some(prompt_number::prompt_numbers(items(0), ids().as_ref()).map(|n| json!(n))),
        ("lean", "containsSameString") => lean_tool_call::contains_same_string(arg(0), text(1), 0).into(),
        ("lean", "leanToolCall") => shared_ref(lean_tool_call::lean_tool_call(arg(0))),
        ("lean", "leanToolCalls") => shared_ref(lean_tool_call::lean_tool_calls(items(0))),
        ("lean", "leanBlocks") => shared_ref(lean_tool_call::lean_blocks(items(0))),
        ("lean", "leanMessageForWire") => shared_ref(lean_tool_call::lean_message_for_wire(arg(0))),
        ("lean", "leanMessagesForWire") => shared_ref(lean_tool_call::lean_messages_for_wire(items(0))),
        ("lean", "toolCallsForDisk") => json!(lean_tool_call::tool_calls_for_disk(list(0))),
        ("lean", "toolCallsColumnForRow") => json!(lean_tool_call::tool_calls_column_for_row(list(0), list(1))),
        ("lean", "blocksForDisk") => json!(lean_tool_call::blocks_for_disk(list(0))),
        ("lean", "toolCallResultText") => json!(lean_tool_call::tool_call_result_text(arg(0))),
        ("lean", "stripDetailText") => shared_ref(lean_tool_call::strip_detail_text(arg(0))),
        ("lean", "stripArgsText") => shared_ref(lean_tool_call::strip_args_text(arg(0))),
        ("lean", "leanToolCallForHistory") => shared_ref(lean_tool_call::lean_tool_call_for_history(arg(0))),
        ("lean", "leanMessagesForHistory") => shared_ref(lean_tool_call::lean_messages_for_history(items(0))),
        ("detail", "parseToolCallDetail") => match tool_call_detail::parse_tool_call_detail(arg(0)) {
            Ok(data) => json!({ "ok": true, "data": data }),
            Err(error) => json!({ "ok": false, "error": error }),
        },
        ("detail", "knownDetailTypes") => json!(tool_call_detail::known_detail_types()),
        ("result", "toolResultText") => tool_result_text::tool_result_text(arg(0)).into(),
        // Arguments: deps, name, args, result, failed.
        ("tool", "deriveToolDetail") => {
            let failed = arg(4).as_bool().unwrap_or(false);
            return Some(tool_detail::derive_tool_detail(&Given(arg(0)), text(1), args.get(2), opt(3), failed));
        }
        ("tool", "isGoalStepsTool") => tool_detail::is_goal_steps_tool(text(0)).into(),
        ("tool", "goalStepsAsTodo") => json!(tool_detail::goal_steps_as_todo(args.first())),
        ("views", "normalizeViewSpec") => {
            return Some(views::normalize_view_spec(arg(0)).map(|r| match r {
                Ok(spec) => json!({ "ok": true, "spec": spec }),
                Err(errors) => json!({ "ok": false, "errors": errors }),
            }));
        }
        ("views", "parseViewSpec") => json!(views::parse_view_spec(arg(0))),
        ("views", "metricLabelsInOrder") => json!(views::metric_labels_in_order(items(0))),
        ("views", "rankMetrics") => json!(views::rank_metrics(items(0))),
        ("views", "isViewId") => views::is_view_id(text(0)).into(),
        ("views", "viewPath") => views::view_path(text(0)).into(),
        ("views", "viewSummary") => views::view_summary(arg(0)),
        ("views", "viewIdFromResult") => json!(views::view_id_from_result(opt(0))),
        ("views", "rankColumns") => json!(views_table::rank_columns(arg(0))),
        ("views", "groupStepsByDay") => json!(views_timeline::group_steps_by_day(items(0))),
        ("format", "formatPrice") => views_format::format_price(number(0), text(1), text(2)).into(),
        ("format", "formatPriceNote") => views_format::format_price_note(arg(0), text(1)).into(),
        ("format", "formatMinutes") => views_format::format_minutes(number(0)).into(),
        ("format", "cellText") => json!(views_format::cell_text(arg(0), arg(1), text(2))),
        ("util", "str") => json!(views_util::str(args.first(), arg(1).as_u64().map_or(views_util::MAX_TEXT, |n| n as usize))),
        ("util", "parseAmount") => json!(views_util::parse_amount(args.first())),
        ("util", "currencyOf") => views_util::currency_of(args.first()).into(),
        ("util", "imageSrc") => return Some(views_util::image_src(args.first()).map(|s| json!(s))),
        ("tab", "encodeTabSegment") => tab_link::encode_tab_segment(text(0)).into(),
        ("tab", "decodeTabSegment") => json!(tab_link::decode_tab_segment(text(0))),
        ("tab", "buildTabPath") => json!(tab_link::build_tab_path(&target())),
        ("tab", "parseTabPath") => json!(tab_link::parse_tab_path(&Given(arg(0)), text(1), text(2))),
        ("tab", "parseTabRef") => json!(tab_link::parse_tab_ref(&Given(arg(0)), text(1))),
        ("tab", "describeTabTarget") => tab_link::describe_tab_target(&target()).into(),
        _ => return None,
    };
    Some(Ok(out))
}

/// `None`: not a function of this group.
pub fn call(name: &str, args: &[Value]) -> Option<Result<Value, String>> {
    dispatch(name, args)
}
