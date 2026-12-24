//! What the modules of group g2 ask of code translated elsewhere.

use serde_json::Value;

/// `shared/task-slug.ts` (card `tasks`).
pub trait TaskSlug {
    /// `taskIdFromSegment`: the task id inside a deep-link segment.
    fn task_id_from_segment(&self, segment: &str) -> String;
}

/// What `derive_tool_detail` needs.
pub trait ToolDetailDeps {
    /// `isPlanFile` of `shared/plan-file.ts` (crate module `shared::plan_file`, another group).
    fn is_plan_file(&self, file_path: &str) -> bool;
    /// `batchEditUnifiedDiff` of `shared/multi-edit-diff.ts` (card `worktree`).
    /// `Err` is the message it throws on a `null` edit.
    fn batch_edit_unified_diff(&self, edits: &[Value]) -> Result<String, String>;
    /// `taskToolCall` of `shared/task-tool.ts` (card `tasks`): `{tool, action, taskId?, reason?}`.
    fn task_tool_call(&self, name: &str, args: Option<&Value>, result: Option<&str>) -> Option<Value>;
}

/// `readCliCommandList` of `server/providers/claude/events.ts` (card `claude`).
pub trait CliCommandReader {
    /// The commands a CLI line lists, `None` for any other line.
    fn read_cli_command_list(&self, line: &Value) -> Option<Vec<crate::server::slash_command_source::EngineCommand>>;
}
