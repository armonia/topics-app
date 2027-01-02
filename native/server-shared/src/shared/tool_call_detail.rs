//! `shared/tool-call-detail.ts`: the schema of `ToolCallDetail`, reproducing
//! what `zod/mini` answers: unknown keys dropped, keys in schema order, and
//! every issue as `path: Invalid input`.

use serde_json::{Map, Value};

use crate::shared::views::VIEW_SPEC_SCHEMA;

/// The part of a zod schema these contracts use.
pub(crate) enum Schema {
    Str,
    Num,
    Bool,
    Null,
    Lit(&'static str),
    Enum(&'static [&'static str]),
    Union(&'static [Schema]),
    /// A key that may be missing (not `null`).
    Opt(&'static Schema),
    Nullable(&'static Schema),
    Arr(&'static Schema),
    /// `z.record(z.string(), z.unknown())`.
    Record,
    Obj(&'static [(&'static str, Schema)]),
    /// `z.discriminatedUnion(tag, objects)`.
    Tagged(&'static str, &'static [(&'static str, &'static Schema)]),
}

impl Schema {
    fn check(&self, value: &Value, path: &mut Vec<String>, issues: &mut Vec<String>) -> Value {
        let fail = |path: &[String], issues: &mut Vec<String>| {
            let at = if path.is_empty() { "<root>".into() } else { path.join(".") };
            issues.push(format!("{at}: Invalid input"));
        };
        let fits = match self {
            Schema::Str => value.is_string(),
            Schema::Num => value.is_number(),
            Schema::Bool => value.is_boolean(),
            Schema::Null => value.is_null(),
            Schema::Lit(expected) => value.as_str() == Some(expected),
            Schema::Enum(allowed) => value.as_str().is_some_and(|v| allowed.contains(&v)),
            Schema::Union(options) => options.iter().any(|option| {
                let mut found = Vec::new();
                option.check(value, &mut Vec::new(), &mut found);
                found.is_empty()
            }),
            Schema::Opt(inner) => return inner.check(value, path, issues),
            Schema::Nullable(inner) if !value.is_null() => return inner.check(value, path, issues),
            Schema::Nullable(_) => true,
            Schema::Arr(item) => match value.as_array() {
                Some(items) => {
                    let mut out = Vec::with_capacity(items.len());
                    for (i, v) in items.iter().enumerate() {
                        path.push(i.to_string());
                        out.push(item.check(v, path, issues));
                        path.pop();
                    }
                    return Value::Array(out);
                }
                None => false,
            },
            Schema::Record => match value.as_object() {
                Some(map) => {
                    return Value::Object(map.iter().filter(|(k, _)| *k != "__proto__").map(|(k, v)| (k.clone(), v.clone())).collect())
                }
                None => false,
            },
            Schema::Obj(fields) => match value.as_object() {
                Some(map) => {
                    let mut out = Map::new();
                    for (key, schema) in *fields {
                        let found = map.get(*key);
                        if found.is_none() && matches!(schema, Schema::Opt(_)) {
                            continue;
                        }
                        path.push((*key).to_string());
                        match found {
                            Some(v) => {
                                out.insert((*key).to_string(), schema.check(v, path, issues));
                            }
                            None => fail(path, issues),
                        }
                        path.pop();
                    }
                    return Value::Object(out);
                }
                None => false,
            },
            Schema::Tagged(tag, variants) => match value.as_object() {
                Some(map) => {
                    let named = map.get(*tag).and_then(Value::as_str);
                    match variants.iter().find(|(name, _)| Some(*name) == named) {
                        Some((_, schema)) => return schema.check(value, path, issues),
                        None => {
                            path.push((*tag).to_string());
                            fail(path, issues);
                            path.pop();
                            return value.clone();
                        }
                    }
                }
                None => false,
            },
        };
        if !fits {
            fail(path, issues);
        }
        value.clone()
    }

    /// The parsed value, or the issues joined as `parseToolCallDetail` does.
    pub(crate) fn parse(&self, value: &Value) -> Result<Value, String> {
        let mut issues = Vec::new();
        let out = self.check(value, &mut Vec::new(), &mut issues);
        if issues.is_empty() {
            Ok(out)
        } else {
            Err(issues.join("; "))
        }
    }
}

macro_rules! detail_schema {
    ($($name:literal => [$($field:tt)*]),+ $(,)?) => {{
        use Schema::*;
        Tagged("type", &[$(($name, &Obj(&[("type", Lit($name)), $($field)*]))),+])
    }};
}

/// `toolCallDetailSchema`.
const TOOL_CALL_DETAIL_SCHEMA: Schema = detail_schema! {
    "shell" => [("command", Str), ("description", Opt(&Str)), ("cwd", Opt(&Str)), ("output", Opt(&Str)), ("exitCode", Opt(&Nullable(&Num))), ("background", Opt(&Bool))],
    "read" => [("filePath", Str), ("content", Opt(&Str)), ("offset", Opt(&Num)), ("limit", Opt(&Num))],
    "edit" => [("filePath", Str), ("oldString", Opt(&Str)), ("newString", Opt(&Str)), ("unifiedDiff", Opt(&Str))],
    "write" => [("filePath", Str), ("content", Opt(&Str))],
    "search" => [("query", Str), ("toolName", Opt(&Enum(&["search", "grep", "glob", "web_search", "tool_search"]))), ("content", Opt(&Str)), ("filePaths", Opt(&Arr(&Str))), ("numFiles", Opt(&Num)), ("numMatches", Opt(&Num)), ("mode", Opt(&Enum(&["content", "files_with_matches", "count"])))],
    "fetch" => [("url", Str), ("prompt", Opt(&Str)), ("result", Opt(&Str)), ("statusCode", Opt(&Num)), ("bytes", Opt(&Num))],
    "todo" => [("items", Arr(&Obj(&[("content", Str), ("status", Enum(&["pending", "in_progress", "completed"])), ("activeForm", Opt(&Str))])))],
    "sub_agent" => [("subAgentType", Opt(&Str)), ("description", Opt(&Str)), ("actions", Arr(&Obj(&[("index", Num), ("toolName", Str), ("summary", Opt(&Str)), ("status", Opt(&Enum(&["running", "success", "error"])))]))), ("result", Opt(&Str)), ("via", Opt(&Lit("spawn_agent"))), ("name", Opt(&Str)), ("model", Opt(&Str)), ("agentId", Opt(&Str))],
    "plan" => [("text", Str)],
    "mcp" => [("server", Str), ("tool", Str), ("args", Opt(&Record)), ("result", Opt(&Str))],
    "task_card" => [("tool", Str), ("action", Enum(&["created", "moved", "delivered", "resent", "closed", "landed", "commented", "read", "reviewed"])), ("taskId", Opt(&Str)), ("reason", Opt(&Str)), ("args", Opt(&Record)), ("result", Opt(&Str))],
    "monitor" => [("description", Str), ("command", Opt(&Str)), ("wsUrl", Opt(&Str)), ("persistent", Opt(&Bool)), ("result", Opt(&Str))],
    "wait" => [("processId", Str), ("until", Opt(&Str)), ("timeoutMs", Opt(&Num)), ("result", Opt(&Str))],
    "bash_output" => [("shellId", Str), ("filter", Opt(&Str)), ("output", Opt(&Str))],
    "kill_shell" => [("shellId", Str), ("result", Opt(&Str))],
    "notebook_edit" => [("notebookPath", Str), ("cellId", Opt(&Str)), ("editMode", Opt(&Str)), ("cellType", Opt(&Str))],
    "skill" => [("skill", Str), ("args", Opt(&Str)), ("result", Opt(&Str))],
    "slash_command" => [("command", Str), ("result", Opt(&Str))],
    "lsp" => [("operation", Str), ("filePath", Opt(&Str)), ("symbol", Opt(&Str)), ("result", Opt(&Str))],
    "agent_message" => [("to", Str), ("summary", Opt(&Str)), ("message", Opt(&Str)), ("result", Opt(&Str)), ("via", Opt(&Enum(&["send_chat_message", "send_to_agent"])))],
    "agent_control" => [("op", Enum(&["list", "output", "stop"])), ("target", Opt(&Str)), ("result", Opt(&Str))],
    "artifact" => [("action", Str), ("title", Opt(&Str)), ("url", Opt(&Str)), ("filePath", Opt(&Str)), ("result", Opt(&Str))],
    "ask_user" => [("questions", Arr(&Obj(&[("question", Str), ("header", Opt(&Str)), ("options", Opt(&Arr(&Str)))]))), ("result", Opt(&Str))],
    "browser" => [("url", Str), ("contextId", Opt(&Str)), ("title", Opt(&Str)), ("name", Opt(&Str)), ("visible", Opt(&Bool)), ("media", Opt(&Str)), ("result", Opt(&Str))],
    "view" => [("view", VIEW_SPEC_SCHEMA), ("viewId", Opt(&Str)), ("result", Opt(&Str))],
    "unknown" => [("raw", Obj(&[("args", Opt(&Record)), ("result", Opt(&Str))]))],
};

/// The discriminator values the schema knows, read off the union itself.
pub fn known_detail_types() -> Vec<&'static str> {
    match &TOOL_CALL_DETAIL_SCHEMA {
        Schema::Tagged(_, variants) => variants.iter().map(|(name, _)| *name).collect(),
        _ => Vec::new(),
    }
}

/// `Ok(detail)` or the joined issues.
pub fn parse_tool_call_detail(value: &Value) -> Result<Value, String> {
    TOOL_CALL_DETAIL_SCHEMA.parse(value)
}
