//! `shared/board-questions.ts`: the question a thread is waiting on and what a
//! card's delivery allows. What only the client reads (`canSendToAgent`,
//! `showsDeployProposal`, `canDecideReview`) is not here.

use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};

use super::board_parking::{is_board_action_label, offers_server_order, PUBLISH_ACTION_LABEL};
use super::comment_author::comment_author_label;
use super::js_text::{collapse_spaces, pattern, trim};

pub const DEPLOY_ACTION_LABEL: &str = "Deploya ora";
/// The button of a send confirmation, lowercased.
pub(crate) const CONFIRM_OPTION: &str = "conferma";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Question {
    pub question: String,
    pub options: Vec<String>,
}

/// The ```` ```question ```` block of a text. `no-resume` after `question` marks
/// a question somebody else reads the answer of ([`resumes_nobody`]).
pub fn parse_question_block(text: &str) -> Option<Question> {
    static BLOCK: LazyLock<Regex> = LazyLock::new(|| pattern(r"```question(?:[ \t]+no-resume)?[{S}]+((?s:.)*?)```"));
    static OPTION: LazyLock<Regex> = LazyLock::new(|| pattern(r"^[-*][{S}]+([^\n\r\u{2028}\u{2029}]*)$"));
    static INLINE: LazyLock<Regex> = LazyLock::new(|| pattern(r"[{S}]+-[{S}]+"));
    let text = text.replace("\r\n", "\n");
    let body = trim(BLOCK.captures(&text)?.get(1)?.as_str());
    if body.is_empty() {
        return None;
    }
    let mut options: Vec<&str> = Vec::new();
    let mut lines: Vec<&str> = Vec::new();
    if body.contains('\n') {
        for line in body.split('\n').map(trim).filter(|l| !l.is_empty()) {
            match OPTION.captures(line).and_then(|m| m.get(1)) {
                Some(option) => options.push(trim(option.as_str())),
                None => lines.push(line),
            }
        }
    } else {
        let mut segments = INLINE.split(body);
        let first = trim(segments.next().unwrap_or(""));
        match first.strip_prefix("- ") {
            Some(rest) => options.push(trim(rest)),
            None if !first.is_empty() => lines.push(first),
            None => {}
        }
        options.extend(segments.map(trim));
        options.retain(|o| !o.is_empty());
    }
    let joined = lines.join(" ");
    let question = trim(&joined);
    if question.is_empty() {
        return None;
    }
    let publishes = |o: &str| collapse_spaces(&trim(o).to_lowercase()) == "landa e pubblica";
    Some(Question {
        question: question.into(),
        options: options.into_iter().filter(|o| !publishes(o)).map(Into::into).collect(),
    })
}

/// `parseQuestionBlocks`: every question block of a text, in order.
pub fn parse_question_blocks(text: &str) -> Vec<Question> {
    static BLOCKS: LazyLock<Regex> = LazyLock::new(|| pattern(r"```question[{S}]+(?s:.)*?```"));
    BLOCKS.find_iter(text).filter_map(|block| parse_question_block(block.as_str())).collect()
}

/// `offers_server_order` of a comment as the thread keeps it. The reader drops «publish» from the options, so that one is
/// read in the text.
pub(crate) fn carries_server_order(content: &str) -> bool {
    parse_question_block(content).is_some_and(|q| offers_server_order(&q.options) || content.contains(&format!("- {PUBLISH_ACTION_LABEL}")))
}

/// Whether writing `content` on the thread must leave the card's agent where it
/// is: it asks a `no-resume` question (a script's own, read on its next round),
/// or it is one of the buttons of the one the thread waits on.
pub fn resumes_nobody(comments: &[ThreadRow], content: &str) -> bool {
    let asks_its_own = |text: &str| {
        static MARK: LazyLock<Regex> = LazyLock::new(|| pattern(r"```question[ \t]+no-resume[{S}]"));
        MARK.is_match(text)
    };
    if asks_its_own(content) {
        return parse_question_block(content).is_some();
    }
    let said = trim(content).to_lowercase();
    pending_question_comment(comments)
        .map(|i| &comments[i].content)
        .filter(|asked| asks_its_own(asked))
        .and_then(|asked| parse_question_block(asked))
        // A button sends the option whole, or its label without the trailing "(recommended)".
        .is_some_and(|q| q.options.iter().map(|o| o.to_lowercase()).any(|o| o == said || o.rsplit_once(" (").is_some_and(|(label, why)| why.ends_with(')') && label == said)))
}

/// `questionBlock`: the one layout [`parse_question_block`] reads.
pub fn question_block<S: AsRef<str>>(question: &str, options: &[S]) -> String {
    let flat = question.replace("\r\n", " ").replace('\n', " ");
    let mut said = trim(&flat).to_string();
    // A block on one line is read as «question - answer - answer»: with no answers, a question that holds a dash goes on
    // two, broken where the next line does not begin as an answer does.
    if options.is_empty() && said.contains(" - ") {
        let at = said.match_indices(' ').map(|(at, _)| at).find(|at| !said[at + 1..].starts_with(['-', '*', ' ']));
        at.into_iter().for_each(|at| said.replace_range(at..at + 1, "\n"));
    }
    let mut lines = vec!["```question".to_string(), said];
    lines.extend(options.iter().map(|o| format!("- {}", o.as_ref())));
    lines.push("```".into());
    lines.join("\n")
}

/// `readAnswersText`: the answers to several questions out of one comment, in
/// the order of the questions; `None` when the text is anything else.
pub fn read_answers_text(text: &str, count: usize) -> Option<Vec<String>> {
    let parts: Vec<&str> = text.split("\n\u{2192} ").skip(1).collect();
    if parts.len() != count {
        return None;
    }
    // Every answer but the last is followed by a blank line and the next question.
    let each = parts.iter().enumerate().map(|(i, p)| if i + 1 < count { &p[..p.rfind("\n\n").unwrap_or(0)] } else { p });
    Some(each.map(|p| trim(p).to_string()).collect())
}

/// Whether a question is for a person: its buttons are not all the board's own.
pub fn question_asks_human<S: AsRef<str>>(options: Option<&[S]>) -> bool {
    options.is_some_and(|o| o.is_empty() || !o.iter().all(|label| is_board_action_label(Some(label.as_ref()))))
}

/// What the rules below read of a comment.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ThreadRow {
    pub id: Option<String>,
    pub content: String,
    pub kind: Option<String>,
    pub author: Option<String>,
    pub message_id: Option<String>,
    pub quiet: Option<bool>,
}

pub fn is_thread_speech(kind: Option<&str>) -> bool {
    kind != Some("status") && kind != Some("service")
}

pub fn is_person_speech(kind: Option<&str>, author: Option<&str>, quiet: Option<bool>) -> bool {
    is_thread_speech(kind) && quiet != Some(true) && matches!(comment_author_label(author).kind, "user" | "guest")
}

/// `CARRIED_QUESTION_OPENINGS`: a question a turn is blocked on, answered by the time that turn delivers.
pub(crate) const CARRIED_QUESTION_OPENINGS: [&str; 2] = ["Domanda a meta' turno:", "Una sessione di lavoro di questo task chiede:"]; // allow-italian: matched against server text

/// The question at the end of the thread, also when its own delivery follows: by a shared message anchor, or standing
/// right above it with no person in between (a CLI agent's comments carry no anchor).
pub fn pending_question_comment(comments: &[ThreadRow]) -> Option<usize> {
    let blank = |v: &Option<String>| trim(v.as_deref().unwrap_or("")).is_empty();
    let mut delivery: Option<&ThreadRow> = None;
    let mut person_between = false;
    for (i, comment) in comments.iter().enumerate().rev() {
        if !is_thread_speech(comment.kind.as_deref()) {
            continue;
        }
        if comment.quiet == Some(true) {
            person_between |= delivery.is_some() && matches!(comment_author_label(comment.author.as_deref()).kind, "user" | "guest");
            continue;
        }
        let block = parse_question_block(&comment.content);
        if let Some(d) = delivery {
            if comment.author != d.author {
                return None;
            }
            if blank(&d.message_id) || comment.message_id != d.message_id {
                // Two different anchors prove two different turns; only a missing one proves nothing.
                let anchorless = blank(&d.message_id) || blank(&comment.message_id);
                let waited = anchorless && block.is_some_and(|q| !CARRIED_QUESTION_OPENINGS.iter().any(|o| q.question.starts_with(o)));
                return (waited && !person_between).then_some(i);
            }
        }
        if block.is_some() {
            return Some(i);
        }
        if comment.kind.as_deref() != Some("delivery")
            || blank(&comment.author)
            || comment_author_label(comment.author.as_deref()).kind != "agent"
            || comment.content.contains("```question")
        {
            return None;
        }
        delivery.get_or_insert(comment);
    }
    None
}

/// Why a reply to `answer_to` must run nothing: the thread (`comments`, before
/// that reply) waits on another question, or on none. `None` while it is the
/// pending one, or when the reply runs nothing by itself.
pub fn stale_answer(comments: &[ThreadRow], answer_to: &str, runs: bool) -> Option<&'static str> {
    let waiting = pending_question_comment(comments).map(|i| comments[i].id.as_deref());
    if !runs || waiting == Some(Some(answer_to)) {
        return None;
    }
    Some(if waiting.is_some() { "superseded" } else { "answered" })
}

/// Whether `content` is a button of the block `id`.
pub fn button_of(comments: &[ThreadRow], id: &str, content: &str) -> bool {
    let said = trim(content).to_lowercase();
    !said.is_empty() && comments
        .iter()
        .find(|c| c.id.as_deref() == Some(id))
        .and_then(|row| parse_question_block(&row.content))
        .is_some_and(|q| q.options.iter().any(|o| trim(o).to_lowercase() == said))
}

/// Whether `content` is a button of the question the thread waits on.
pub fn offers_pending(comments: &[ThreadRow], content: &str) -> bool {
    let said = trim(content).to_lowercase();
    pending_question(comments).is_some_and(|q| q.options.iter().any(|o| trim(o).to_lowercase() == said))
}

/// Whether `content` is a button of the question `answer_to` asked, which
/// `comments` (the thread before that reply) no longer waits on. A block that
/// confirms an action, and the board's own labels, are dead even while pending:
/// the send gate writes that it gave up in a quiet row, which the thread skips.
pub fn pressed_a_dead_quick_reply(comments: &[ThreadRow], answer_to: &str, content: &str) -> bool {
    if !button_of(comments, answer_to, content) {
        return false;
    }
    button_of(comments, answer_to, CONFIRM_OPTION)
        || is_board_action_label(Some(trim(content)))
        || !pending_question_comment(comments).is_some_and(|i| comments[i].id.as_deref() == Some(answer_to))
}

#[derive(Debug, Clone, Serialize)]
pub struct PendingQuestion {
    pub text: String,
    pub options: Vec<String>,
}

pub fn pending_question(comments: &[ThreadRow]) -> Option<PendingQuestion> {
    let parsed = parse_question_block(&comments.get(pending_question_comment(comments)?)?.content)?;
    Some(PendingQuestion { text: parsed.question, options: parsed.options })
}

fn has_commit(commit: Option<&str>) -> bool {
    commit.is_some_and(|c| !c.is_empty())
}

pub fn shows_landing_debt(status: &str, landing_state: Option<&str>, delivery_commit: Option<&str>) -> bool {
    status == "done" && landing_state == Some("unlanded") && has_commit(delivery_commit)
}

pub fn has_delivered_work(status: Option<&str>, landing_state: Option<&str>, delivery_commit: Option<&str>) -> bool {
    landing_state == Some("landed") || has_commit(delivery_commit) || status == Some("review")
}

pub fn is_landed_work(landing_state: Option<&str>) -> bool {
    landing_state == Some("landed")
}

/// What the land queue says of one card.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LandingTicket {
    pub task_id: String,
    pub phase: String,
    pub ahead: i64,
    pub queued_at: String,
    pub settled_at: Option<String>,
    pub error: Option<String>,
    pub outcome: Option<String>,
    pub reason: Option<String>,
}
