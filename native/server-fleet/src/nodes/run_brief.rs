//! What a node is told about a card besides its title (`services/node-run-brief.ts`).
//! The thread travels inside the description: every node hands that to its agent.

use std::collections::HashSet;

use crate::nodes::jsval::{len16, slice16, trim};
use crate::nodes::run_rules::ThreadComment;
use crate::ports::nodes::ThreadWords;

pub const MAX_COMMENT_CHARS: usize = 2_000;
pub const MAX_THREAD_CHARS: usize = 8_000;
pub const MAX_REVIEW_CHARS: usize = 20_000;
const CLIP_TAIL_CHARS: usize = 600;

const THREAD_OPENING: &str = "--- THREAD OF THIS CARD (oldest first) ---
This card was worked on before and the people involved wrote to each other. Read it before you start.
The newest human comment is the review feedback: it takes priority over the description above, and every point in it is part of the job.
Your checkout is clean. A previous delivery described below is NOT in it, so do the whole task again with the feedback applied; do not assume the files already contain it.";

/// A cut comment keeps its end too: the request is usually the last paragraph.
fn clip(text: &str, limit: usize) -> String {
    let t = trim(text);
    let len = len16(t);
    if len <= limit {
        return t.to_string();
    }
    format!(
        "{}\n[...cut: {} characters of the middle are NOT reachable from this machine; if you need them, ask the reviewer...]\n{}",
        slice16(t, 0, limit - CLIP_TAIL_CHARS),
        len - limit,
        slice16(t, len - CLIP_TAIL_CHARS, len)
    )
}

fn entry(c: &ThreadComment, limit: usize) -> String {
    let delivery = c.kind.as_deref() == Some("delivery");
    let who = if delivery { format!("{}, previous delivery", c.author) } else { c.author.clone() };
    let files = if c.media.is_empty() { String::new() } else { format!("\n[+{} attached file(s), not carried to this machine]", c.media.len()) };
    format!("[{who}, {}]\n{}{files}", c.created_at, clip(&c.content, limit))
}

/// When the card's current round opened: its last move into or out of review, or the
/// system's last send-back (a delivery refused before review never gets there). Only
/// rows this board stamps with its own clock count: a node's delivery carries the node's.
pub fn last_round_at(words: &impl ThreadWords, thread: &[ThreadComment]) -> Option<String> {
    let opens = |c: &&ThreadComment| match c.kind.as_deref() {
        Some("status") => words.crosses_review(&c.content),
        _ => c.author == "system" && words.is_system_send_back(&c.content),
    };
    thread.iter().filter(opens).map(|c| c.created_at.clone()).max()
}

/// The card's own description and bar, then what was said on it.
pub fn node_run_description(words: &impl ThreadWords, description: Option<&str>, thread: &[ThreadComment], bar: Option<&str>) -> String {
    let own = match bar.filter(|b| !b.is_empty()) {
        Some(bar) => {
            let own = trim(description.unwrap_or(""));
            let block = words.acceptance_bar_block(bar);
            if own.is_empty() { block } else { format!("{own}\n\n{block}") }
        }
        None => description.unwrap_or("").to_string(),
    };
    let said: Vec<&ThreadComment> = thread
        .iter()
        .filter(|c| {
            !trim(&c.content).is_empty()
                && match c.kind.as_deref() {
                    Some("delivery") => true,
                    Some("comment") => c.author != "system" || words.is_system_send_back(&c.content),
                    _ => false,
                }
        })
        .collect();
    if said.is_empty() {
        return own;
    }
    let last_delivery = said.iter().rposition(|c| c.kind.as_deref() == Some("delivery"));
    let round: Vec<usize> = (0..said.len())
        .filter(|&i| last_delivery.is_none_or(|d| i > d) && said[i].kind.as_deref() == Some("comment"))
        .collect();
    let mut protected: HashSet<usize> = HashSet::new();
    if last_delivery.is_some() {
        let mut budget = MAX_REVIEW_CHARS;
        for &i in round.iter().rev() {
            let full = len16(&entry(said[i], MAX_REVIEW_CHARS));
            // The newest row of the round is always carried.
            if !protected.is_empty() && full > budget {
                break;
            }
            protected.insert(i);
            budget = budget.saturating_sub(full);
        }
    } else if let Some(&newest) = round.last() {
        protected.insert(newest);
        protected.insert(round.iter().rev().copied().find(|&i| !words.is_agent_author(&said[i].author)).unwrap_or(newest));
    }
    let mut kept: Vec<String> = Vec::new();
    let mut size = 0;
    for i in (0..said.len()).rev() {
        if protected.contains(&i) {
            kept.push(entry(said[i], MAX_REVIEW_CHARS));
            continue;
        }
        let e = entry(said[i], MAX_COMMENT_CHARS);
        let len = len16(&e);
        if size + len > MAX_THREAD_CHARS {
            break;
        }
        kept.push(e);
        size += len;
    }
    let omitted = said.len() - kept.len();
    kept.reverse();
    let mut lines = vec![trim(&own).to_string(), String::new(), THREAD_OPENING.to_string()];
    if omitted > 0 {
        lines.push(format!("[{omitted} older comment(s) left out: they are on the card]"));
    }
    lines.extend(kept);
    lines.push("--- END OF THREAD ---".into());
    trim(&lines.join("\n")).to_string()
}

/// The board's language as the closing block; `auto` adds nothing.
pub fn node_run_language(words: &impl ThreadWords, lang: &str) -> String {
    if lang == "auto" {
        return String::new();
    }
    [
        "--- LANGUAGE ---",
        &words.language_directive(lang),
        "This covers every comment you write on the card and your closing summary (the delivery). THE CODE IS ANOTHER MATTER: identifiers, strings and code comments are always English.",
    ]
    .join("\n")
}

pub fn with_node_run_language(words: &impl ThreadWords, description: &str, lang: Option<&str>) -> String {
    let block = lang.filter(|l| !l.is_empty()).map(|l| node_run_language(words, l)).unwrap_or_default();
    if block.is_empty() {
        return description.to_string();
    }
    match trim(description) {
        "" => block,
        own => format!("{own}\n\n{block}"),
    }
}
