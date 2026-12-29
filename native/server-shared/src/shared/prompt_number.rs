//! `shared/prompt-number.ts`: the number of a prompt, counted on the whole
//! thread. Only what the person typed counts.

use std::collections::hash_map::Entry;
use std::collections::{HashMap, HashSet};

use serde_json::Value;

use crate::shared::views_util::{get, truthy};

/// The block kinds that mark a row as written by the machine.
pub const MACHINE_ROW_KINDS: [&str; 11] = [
    "goal-nudge",
    "hook-nudge",
    "goal-stop",
    "dispatched-envelope",
    "machine-stop",
    "background-notice",
    "process-exit",
    "subagent-result",
    "scheduled-job",
    "card-born",
    "request-audit",
];

/// The line a chat gets when its request becomes a card (`CARD_NOTICE_SQL`): it
/// sits under the report of the turn that opened the card, so the readers of a
/// chat's last words step over it.
pub const CARD_NOTICE_SQL: &str = r#"(typeof(blocks) = 'text' AND blocks LIKE '%"kind":"card-born"%')"#;

/// The line the request check writes in a chat it leaves open (`AUDIT_NOTICE_SQL`), whatever ended its row.
pub const AUDIT_NOTICE_SQL: &str = r#"(typeof(blocks) = 'text' AND blocks LIKE '%"kind":"request-audit"%')"#;

/// The gateway's context envelope: a user-role row that is not a prompt.
pub const CONTEXT_PREFIX: &str = "[Chat messages since your last reply";

/// How a user-role row nobody typed and nobody marked opens: the envelope above,
/// the server's own continuations and its board's. Whole sentences, not words, so
/// a person who writes about them is still counted.
pub const MACHINE_TEXT_PREFIXES: [&str; 6] = [
    CONTEXT_PREFIX,
    "[Topics] The server restarted in the middle of your previous turn.",
    "[Topics] Your previous turn was cut by an error before it finished.",
    "Interrupted again (resume #",
    "LAST TURN on `",
    "<system-reminder>",
];

/// A user-role row whose text says a machine wrote it.
pub fn opens_like_machine(content: &str) -> bool {
    MACHINE_TEXT_PREFIXES.iter().any(|prefix| content.starts_with(prefix))
}

/// A row another session wrote (an agent, a channel): shown as a message, but not the person's.
pub fn is_agent_block(block: &Value) -> bool {
    match get(block, "kind").and_then(Value::as_str) {
        Some("agent-message") => true,
        Some("steered") => get(block, "byAgent").and_then(Value::as_bool) == Some(true) || truthy(get(block, "route")),
        _ => false,
    }
}

fn is_machine_block(block: &Value) -> bool {
    get(block, "kind").and_then(Value::as_str).is_some_and(|k| MACHINE_ROW_KINDS.contains(&k))
}

/// Does a row carry one of those marks?
pub fn has_machine_mark(blocks: Option<&Value>) -> bool {
    blocks.and_then(Value::as_array).is_some_and(|b| b.iter().any(is_machine_block))
}

/// The same rule as SQL, for readers that do not load `blocks`.
pub fn machine_row_sql() -> String {
    let likes: Vec<String> = MACHINE_ROW_KINDS.iter().map(|k| format!(r#"blocks LIKE '%"kind":"{k}"%'"#)).collect();
    format!("(typeof(blocks) = 'text' AND ({}))", likes.join(" OR "))
}

/// `Err` is what Bun would have thrown on a `null` block.
pub fn is_person_prompt(m: &Value, machine_ids: Option<&HashSet<String>>) -> Result<bool, String> {
    let id = get(m, "id").and_then(Value::as_str);
    let marked = || id.is_some_and(|id| machine_ids.is_some_and(|ids| ids.contains(id)));
    if get(m, "role").and_then(Value::as_str) != Some("user") || marked() {
        return Ok(false);
    }
    if get(m, "content").and_then(Value::as_str).is_some_and(opens_like_machine) {
        return Ok(false);
    }
    let blocks = get(m, "blocks").filter(|b| truthy(Some(b))).and_then(Value::as_array);
    for block in blocks.into_iter().flatten() {
        if block.is_null() {
            return Err("null is not an object (evaluating 'b.kind')".into());
        }
        if is_machine_block(block) || is_agent_block(block) {
            return Ok(false);
        }
    }
    Ok(true)
}

/// `(id, 1-based number)` of each person prompt, in thread order.
pub fn prompt_numbers(thread: &[Value], machine_ids: Option<&HashSet<String>>) -> Result<Vec<(String, usize)>, String> {
    let mut out: Vec<(String, usize)> = Vec::new();
    // Where each id sits in `out`: a scan per prompt is quadratic on a long chat.
    let mut place: HashMap<&str, usize> = HashMap::new();
    let mut n = 0;
    for m in thread {
        if !is_person_prompt(m, machine_ids)? {
            continue;
        }
        n += 1;
        let id = get(m, "id").and_then(Value::as_str).unwrap_or_default();
        match place.entry(id) {
            Entry::Occupied(at) => out[*at.get()].1 = n,
            Entry::Vacant(free) => {
                free.insert(out.len());
                out.push((id.to_string(), n));
            }
        }
    }
    Ok(out)
}
