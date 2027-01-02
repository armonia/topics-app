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

fn thread_opening(feedback_rules: &[&str]) -> String {
    let mut lines = vec![
        "--- THREAD OF THIS CARD (oldest first) ---",
        "This card was worked on before and the people involved wrote to each other. Read it before you start.",
    ];
    lines.extend(feedback_rules);
    lines.push("Your checkout is clean. A previous delivery described below is NOT in it, so do the whole task again with the feedback applied; do not assume the files already contain it.");
    lines.join("\n")
}

const NEWEST_IS_FEEDBACK: &str = "The newest human comment is the review feedback: it takes priority over the description above, and every point in it is part of the job.";

/// A send-back is about one thing: told that the newest comment is the feedback, a node
/// cured the red and delivered without the request written just before it.
const SENT_BACK_ADDS: [&str; 2] = [
    "The last message is an automatic send-back (a red check, a conflict with main, a refused delivery): it ADDS to the requests still open on this card and does not replace them. Curing it alone is not the whole job.",
    "Comments written by people take priority over the description above, and every point in them is part of the job.",
];
const ANSWER_EACH_OPEN: &str = "The comments marked STILL OPEN have not been answered by any delivery that stood: every request in them is still part of the job, and your delivery answers each one: done, or not done and why. (A marked comment that asks for nothing needs no answer.)";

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

fn entry(c: &ThreadComment, limit: usize, open: bool) -> String {
    let delivery = c.kind.as_deref() == Some("delivery");
    let who = if delivery { format!("{}, previous delivery", c.author) } else { c.author.clone() };
    let files = if c.media.is_empty() { String::new() } else { format!("\n[+{} attached file(s), not carried to this machine]", c.media.len()) };
    let mark = if open { ", STILL OPEN" } else { "" };
    format!("[{who}, {}{mark}]\n{}{files}", c.created_at, clip(&c.content, limit))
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

fn is_agent_signed(author: &str) -> bool {
    author == "agent" || author.starts_with("agent:")
}

fn is_delivery(c: &ThreadComment) -> bool {
    c.kind.as_deref() == Some("delivery")
}

fn is_send_back_row(words: &impl ThreadWords, c: &ThreadComment) -> bool {
    c.kind.as_deref() == Some("comment") && c.author == "system" && words.is_system_send_back(&c.content)
}

/// What stays open when the last message is a system send-back.
struct SentBack {
    last: usize,
    /// The last delivery the system did not send back.
    standing: Option<usize>,
    open: HashSet<usize>,
}

/// `openAfterSendBack`: the last message is the last one not signed by an agent; a delivery closes
/// what came before it only if it stood; the deliverers' own notes are not requests.
fn open_after_send_back(words: &impl ThreadWords, said: &[&ThreadComment]) -> Option<SentBack> {
    let last = said.iter().rposition(|c| is_delivery(c) || !is_agent_signed(&c.author))?;
    if !is_send_back_row(words, said[last]) {
        return None;
    }
    let mut standing = None;
    let mut bounced = false;
    for i in (0..said.len()).rev() {
        if is_send_back_row(words, said[i]) {
            bounced = true;
        }
        if !is_delivery(said[i]) {
            continue;
        }
        if !bounced {
            standing = Some(i);
            break;
        }
        bounced = false;
    }
    let workers: HashSet<&str> = said.iter().filter(|c| is_delivery(c)).map(|c| c.author.as_str()).collect();
    let open = (0..said.len())
        .filter(|&i| standing.is_none_or(|d| i > d) && said[i].kind.as_deref() == Some("comment"))
        .filter(|&i| said[i].author != "system" && !workers.contains(said[i].author.as_str()))
        .collect();
    Some(SentBack { last, standing, open })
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
    let last_delivery = said.iter().rposition(|c| is_delivery(c));
    let sent_back = open_after_send_back(words, &said);
    let is_open = |i: usize| sent_back.as_ref().is_some_and(|b| b.open.contains(&i));
    let after = match &sent_back {
        Some(back) => back.standing,
        None => last_delivery,
    };
    let round: Vec<usize> = (0..said.len())
        .filter(|&i| after.is_none_or(|d| i > d) && said[i].kind.as_deref() == Some("comment"))
        .collect();
    let mut protected: HashSet<usize> = HashSet::new();
    if sent_back.is_some() || last_delivery.is_some() {
        // After a send-back the open requests take the budget right after it.
        let mut order: Vec<usize> = Vec::new();
        if let Some(back) = &sent_back {
            order.push(back.last);
            order.extend(round.iter().rev().copied().filter(|&i| back.open.contains(&i) && i != back.last));
        }
        let rest: Vec<usize> = round.iter().rev().copied().filter(|i| !order.contains(i)).collect();
        order.extend(rest);
        let mut budget = MAX_REVIEW_CHARS;
        for i in order {
            let full = len16(&entry(said[i], MAX_REVIEW_CHARS, is_open(i)));
            // The first row is always carried.
            if protected.is_empty() || full <= budget {
                protected.insert(i);
                budget = budget.saturating_sub(full);
            } else if sent_back.is_none() {
                break;
            }
        }
    } else if let Some(&newest) = round.last() {
        protected.insert(newest);
        protected.insert(round.iter().rev().copied().find(|&i| !words.is_agent_author(&said[i].author)).unwrap_or(newest));
    }
    let mut kept: Vec<String> = Vec::new();
    let mut size = 0;
    for i in (0..said.len()).rev() {
        if protected.contains(&i) {
            kept.push(entry(said[i], MAX_REVIEW_CHARS, is_open(i)));
            continue;
        }
        let e = entry(said[i], MAX_COMMENT_CHARS, is_open(i));
        let len = len16(&e);
        if size + len > MAX_THREAD_CHARS {
            break;
        }
        kept.push(e);
        size += len;
    }
    let omitted = said.len() - kept.len();
    kept.reverse();
    let rules = match &sent_back {
        Some(back) => {
            let mut rules = SENT_BACK_ADDS.to_vec();
            if !back.open.is_empty() {
                rules.push(ANSWER_EACH_OPEN);
            }
            rules
        }
        None => vec![NEWEST_IS_FEEDBACK],
    };
    let mut lines = vec![trim(&own).to_string(), String::new(), thread_opening(&rules)];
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ports::nodes::TaskState;

    struct Words;

    impl ThreadWords for Words {
        fn is_person_speech(&self, _: &ThreadComment) -> bool {
            false
        }
        fn is_machine_note(&self, _: &str) -> bool {
            false
        }
        fn is_parked(&self, _: &TaskState) -> bool {
            false
        }
        fn acceptance_bar_block(&self, bar: &str) -> String {
            bar.into()
        }
        fn is_system_send_back(&self, content: &str) -> bool {
            content.starts_with("SENT BACK")
        }
        fn is_agent_author(&self, author: &str) -> bool {
            author.starts_with("agent:")
        }
        fn crosses_review(&self, _: &str) -> bool {
            false
        }
        fn language_directive(&self, lang: &str) -> String {
            lang.into()
        }
    }

    fn row(author: &str, kind: &str, content: &str) -> ThreadComment {
        ThreadComment { author: author.into(), kind: Some(kind.into()), content: content.into(), created_at: "2026-12-28T10:00:00.000Z".into(), ..Default::default() }
    }
    fn delivery(content: &str) -> ThreadComment {
        row("agent:worker", "delivery", content)
    }
    fn said(author: &str, content: &str) -> ThreadComment {
        row(author, "comment", content)
    }
    fn red(content: &str) -> ThreadComment {
        said("system", &format!("SENT BACK {content}"))
    }
    fn brief(thread: &[ThreadComment]) -> String {
        node_run_description(&Words, Some("d"), thread, None)
    }
    /// The entry of `content` in the brief, header included.
    fn entry_of(out: &str, content: &str) -> String {
        out.split("\n[").find(|block| block.contains(content)).unwrap_or_default().to_string()
    }

    /// @covers KANBAN-SENDBACK-OPEN-01
    #[test]
    fn a_request_written_before_the_ci_red_is_still_open_and_the_delivery_answers_it() {
        let out = brief(&[delivery("FIRST DELIVERY"), said("agent:coordinator", "PORT THE SAME RULE TO THE RUST SERVER"), red("unit-ci")]);
        assert!(out.contains("ADDS to the requests still open"), "{out}");
        assert!(out.contains("done, or not done and why"), "{out}");
        assert!(entry_of(&out, "PORT THE SAME RULE").contains("STILL OPEN"), "{out}");
        assert!(!entry_of(&out, "FIRST DELIVERY").contains("STILL OPEN"));
        assert!(!entry_of(&out, "unit-ci").contains("STILL OPEN"));
        assert!(!out.contains("The newest human comment is the review feedback"));
    }

    #[test]
    fn a_delivery_the_system_sent_back_closes_nothing() {
        let out = brief(&[delivery("FIRST DELIVERY"), said("user", "PORT THE SAME RULE"), red("first"), delivery("ONLY THE RED IS CURED"), red("second")]);
        assert!(entry_of(&out, "PORT THE SAME RULE").contains("STILL OPEN"), "{out}");
    }

    #[test]
    fn what_a_delivery_that_stood_answered_is_not_reopened_and_the_workers_notes_are_not_requests() {
        let out = brief(&[
            said("user", "OLD REQUEST"),
            delivery("STOOD"),
            said("user", "a person sends it back"),
            delivery("STOOD AGAIN"),
            said("user", "NEW REQUEST"),
            delivery("RED ONE"),
            said("agent:worker", "RESTARTING FROM THE BRANCH"),
            red("unit-ci"),
        ]);
        assert!(!entry_of(&out, "OLD REQUEST").contains("STILL OPEN"), "{out}");
        assert!(entry_of(&out, "NEW REQUEST").contains("STILL OPEN"), "{out}");
        assert!(!entry_of(&out, "RESTARTING FROM").contains("STILL OPEN"), "{out}");
    }

    #[test]
    fn an_open_request_is_carried_whole_when_nobody_delivered_and_the_red_is_long() {
        let request = format!("REQUEST-START\n{}REQUEST-END", "one more point\n".repeat(300));
        let out = brief(&[said("user", &request), red(&"x".repeat(MAX_THREAD_CHARS))]);
        assert!(out.contains(&request), "{out}");
    }

    #[test]
    fn with_no_send_back_as_the_last_message_the_brief_reads_as_before() {
        for thread in [vec![delivery("D"), red("x"), said("user", "a person speaks after the red")], vec![red("x"), delivery("CURED")]] {
            let out = brief(&thread);
            assert!(!out.contains("STILL OPEN"), "{out}");
            assert!(!out.contains("ADDS to the requests"));
            assert!(out.contains("The newest human comment is the review feedback"));
        }
    }
}
