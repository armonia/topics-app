//! When a Topics agent hands work to a sub-agent, and how
//! (`server/lib/delegation-policy.ts`).

use serde::{Deserialize, Serialize};

/// How many inline work calls in a row before the nudge, and from what context size.
#[derive(Clone, Copy, Debug)]
pub struct Nudge {
    pub every_inline_calls: u64,
    pub min_context_tokens: u64,
}

pub const DELEGATION_NUDGE: Nudge = Nudge { every_inline_calls: 25, min_context_tokens: 120_000 };

const INLINE_SOURCE: &str = "(Bash|Read|Grep|Glob|bash|read_file|grep|glob|(mcp__topics__)?(run_command|read_process_output|wait_for_process|browser_eval))";
const DELEGATION_SOURCE: &str = "((mcp__topics__)?spawn_agent|Agent|Task)";

/// A call that does work in the caller's context: shell, reads, searches, process output.
pub fn is_inline_work_tool(name: &str) -> bool {
    if matches!(name, "Bash" | "Read" | "Grep" | "Glob" | "bash" | "read_file" | "grep" | "glob") {
        return true;
    }
    let name = name.strip_prefix("mcp__topics__").unwrap_or(name);
    matches!(name, "run_command" | "read_process_output" | "wait_for_process" | "browser_eval")
}

/// A call that hands work to another session.
pub fn is_delegation_tool(name: &str) -> bool {
    matches!(name, "spawn_agent" | "mcp__topics__spawn_agent" | "Agent" | "Task")
}

/// The system prompt paragraph.
pub fn delegation_policy() -> &'static str {
    r#"Delegate when it pays, and keep the decisions. Your whole context is re-read on every tool call, so a command that prints a lot costs far more here than in a fresh session. A sub-agent (`mcp__topics__spawn_agent`) usually pays off for exploring or mapping code, reading long logs, CI output or test failures, running and triaging a suite, waiting on CI, driving the browser or research; a few reads, a short command or a small edit are cheaper done here. Independent pieces go out together, 2-4 at once, with isolation:"worktree" when two could write the same files. Keep here: the decision, edits that need the whole picture, one-off commands. Mechanical work (find, list, extract) goes to a cheaper profile when agent_type lists one (scout, delegate). Each mandate stands alone, not a pointer to this chat: the objective, what to return and in what shape, which tools or sources, where to stop. When the work comes from a person, put their message into the mandate whole and quoted, beside your objective: your summary never replaces their words. Ask for evidence, not prose: file paths with line ranges, commands with their exit code, verbatim excerpts. Before acting on a claim that matters, reopen the span it cites: hand-offs fail silently. Do not poll a child: its result wakes you."#
}

pub fn delegation_nudge_text(inline_calls: i64) -> String {
    format!("Topics: {inline_calls} tool calls in a row in this context without a sub-agent. If what follows is a long stretch of exploring, reading, running, waiting on CI or driving the browser, consider handing it to `mcp__topics__spawn_agent` with a self-contained mandate, asking for paths, line ranges and exit codes back. If it is nearly done, or needs the whole picture, carry on here.")
}

/// The counter, serializable: a detached turn carries it across processes.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq)]
pub struct DelegationState {
    pub inline: u64,
    pub next: u64,
}

pub struct DelegationTracker {
    nudge: Nudge,
    state: DelegationState,
}

impl DelegationTracker {
    pub fn new(nudge: Nudge, from: Option<DelegationState>) -> Self {
        let state = from.unwrap_or(DelegationState { inline: 0, next: nudge.every_inline_calls });
        Self { nudge, state }
    }

    pub fn state(&self) -> DelegationState {
        self.state
    }

    /// The nudge text when it is due.
    pub fn observe(&mut self, tool_names: &[&str], context_tokens: u64) -> Option<String> {
        if tool_names.iter().any(|n| is_delegation_tool(n)) {
            self.state = DelegationState { inline: 0, next: self.nudge.every_inline_calls };
            return None;
        }
        self.state.inline += tool_names.iter().filter(|n| is_inline_work_tool(n)).count() as u64;
        let inline = self.state.inline;
        if inline < self.state.next {
            return None;
        }
        if context_tokens < self.nudge.min_context_tokens {
            self.state.next = inline + 5;
            return None;
        }
        self.state.next = inline + self.nudge.every_inline_calls;
        Some(delegation_nudge_text(inline as i64))
    }
}

/// The same counter for the Claude Code CLI, as a synchronous `PostToolUse` hook.
pub fn delegation_hook_script(nudge: Nudge) -> String {
    let template = serde_json::Value::String(delegation_nudge_text(-1)).to_string().replacen("-1", "%d", 1);
    let quoted = format!("'{}'", template.replace('\'', "'\\''"));
    SCRIPT
        .replace("@@DELEGATION@@", DELEGATION_SOURCE)
        .replace("@@INLINE@@", INLINE_SOURCE)
        .replace("@@EVERY@@", &nudge.every_inline_calls.to_string())
        .replace("@@MIN@@", &nudge.min_context_tokens.to_string())
        .replace("@@TEMPLATE@@", &quoted)
}

const SCRIPT: &str = r##"#!/bin/sh
# Topics: delegation nudge (generated by server/lib/delegation-policy.ts, do not edit).
# Always exits 0: an error here must never stop a tool.
input=$(cat)
first() { printf '%s' "$input" | grep -o "\"$1\":\"[^\"]*\"" | head -1 | sed 's/.*:"\(.*\)"/\1/'; }
sid=$(first session_id); tool=$(first tool_name); tr=$(first transcript_path)
[ -n "$sid" ] && [ -n "$tool" ] || exit 0
dir="${TMPDIR:-/tmp}/topics-delegation"; mkdir -p "$dir" 2>/dev/null || exit 0
f="$dir/$(printf '%s' "$sid" | tr -cd 'A-Za-z0-9_-')"
if printf '%s' "$tool" | grep -Eq '^(@@DELEGATION@@)$'; then echo "0 @@EVERY@@" > "$f"; exit 0; fi
printf '%s' "$tool" | grep -Eq '^(@@INLINE@@)$' || exit 0
set -- $(cat "$f" 2>/dev/null); n=$((${1:-0} + 1)); next=${2:-@@EVERY@@}
if [ "$n" -ge "$next" ]; then
  ctx=0
  if [ -f "$tr" ]; then
    u=$(tail -c 400000 "$tr" | grep -o '"usage":{[^}]*}' | tail -1)
    for k in input_tokens cache_read_input_tokens cache_creation_input_tokens; do
      v=$(printf '%s' "$u" | grep -o "\"$k\":[0-9]*" | head -1 | sed 's/.*://'); ctx=$((ctx + ${v:-0}))
    done
  fi
  if [ "$ctx" -ge @@MIN@@ ]; then
    next=$((n + @@EVERY@@))
    msg=$(printf @@TEMPLATE@@ "$n")
    printf '{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":%s}}\n' "$msg"
  else
    next=$((n + 5))
  fi
fi
echo "$n $next" > "$f"
exit 0
"##;
