//! `history-repair.ts`: a turn that died between a `tool_use` and its result
//! leaves a history the API refuses for good. The unanswered calls are pruned.

use std::collections::HashSet;

use crate::api::{AgentMessage, Block, ChatRole, Content};

fn blocks_of(m: &AgentMessage) -> &[Block] {
    match &m.content {
        Content::Blocks(blocks) => blocks,
        Content::Text(_) => &[],
    }
}

/// The `tool_use` ids the message right after does not answer: the API wants the
/// result there, not merely somewhere later.
pub fn orphan_tool_use_ids(history: &[AgentMessage]) -> Vec<String> {
    let mut orphans = Vec::new();
    for (i, m) in history.iter().enumerate() {
        if m.role != ChatRole::Assistant {
            continue;
        }
        let answered: HashSet<&str> = history
            .get(i + 1)
            .filter(|next| next.role == ChatRole::User)
            .map(|next| blocks_of(next).iter().filter(|b| b.kind == "tool_result").filter_map(|b| b.tool_use_id.as_deref()).collect())
            .unwrap_or_default();
        for b in blocks_of(m) {
            if let Some(id) = b.id.as_deref().filter(|id| !id.is_empty()) {
                if b.kind == "tool_use" && !answered.contains(id) {
                    orphans.push(id.to_string());
                }
            }
        }
    }
    orphans
}

/// Removes the unanswered calls, and the messages that held nothing else.
pub fn prune_dangling_tool_uses(history: &mut Vec<AgentMessage>) {
    let orphans: HashSet<String> = orphan_tool_use_ids(history).into_iter().collect();
    if orphans.is_empty() {
        return;
    }
    history.retain_mut(|m| {
        if m.role != ChatRole::Assistant {
            return true;
        }
        let Content::Blocks(blocks) = &mut m.content else { return true };
        let before = blocks.len();
        blocks.retain(|b| !(b.kind == "tool_use" && b.id.as_ref().is_some_and(|id| orphans.contains(id))));
        blocks.len() == before || !blocks.is_empty()
    });
}
