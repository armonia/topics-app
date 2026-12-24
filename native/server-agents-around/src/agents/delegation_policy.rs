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
    r#"DELEGATE THE WORK, KEEP THE DECISIONS. Your whole context is re-read on every tool call, so a command that prints a lot costs far more here than in a fresh session. Hand to a sub-agent with `mcp__topics__spawn_agent`: exploring or mapping code (more than ~5 reads or searches), reading logs, CI output or test failures, running and triaging a suite, waiting on and steering CI, driving and checking the browser, trying a route, any research. Independent pieces go out together, 2-4 at once, with isolation:"worktree" when two could write the same files. Keep here: the decision, edits that need the whole picture, one-off commands. Mechanical work (find, list, extract) goes to a cheaper profile when agent_type lists one (scout, delegate). Each mandate stands alone, not a pointer to this chat: the objective, what to return and in what shape, which tools or sources, where to stop. Ask for evidence, not prose: file paths with line ranges, commands with their exit code, verbatim excerpts. Before acting on a claim that matters, reopen the span it cites: hand-offs fail silently. Do not poll a child: its result wakes you."#
}

pub fn delegation_nudge_text(inline_calls: i64, context_k: i64) -> String {
    format!("Topics: {inline_calls} tool calls in a row in this context (now ~{context_k}k tokens) without a sub-agent. If what follows is more exploring, reading or running, hand it to `mcp__topics__spawn_agent` with a self-contained mandate and ask for paths, line ranges and exit codes back. Waiting on CI and driving the browser are work too, not a last step: hand them over as well. Carry on here only for the one edit that needs the whole picture.")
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
        // `Math.round` of a non negative number: halves go up.
        Some(delegation_nudge_text(inline as i64, ((context_tokens + 500) / 1000) as i64))
    }
}

/// The same counter for the Claude Code CLI, as a synchronous `PostToolUse` hook.
pub fn delegation_hook_script(nudge: Nudge) -> String {
    let template = serde_json::Value::String(delegation_nudge_text(-1, -2))
        .to_string()
        .replacen("-1", "%d", 1)
        .replacen("-2", "%d", 1);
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
    msg=$(printf @@TEMPLATE@@ "$n" "$((ctx / 1000))")
    printf '{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":%s}}\n' "$msg"
  else
    next=$((n + 5))
  fi
fi
echo "$n $next" > "$f"
exit 0
"##;
