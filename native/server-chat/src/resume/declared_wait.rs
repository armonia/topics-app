//! `server/services/declared-wait.ts`: a wait written in a report is pinned
//! above its chat (OPENQ-14). The two must read the same reports the same way.

use std::sync::LazyLock;

use regex::Regex;
use serde_json::{json, Value};
use topics_server_core::rusqlite::{params, types::Value as SqlValue, Connection, OptionalExtension, Result};
use topics_server_shared::shared::channel_origin::channel_kind_of_icon;

use super::open_questions::{ask_open_question, close_open_question, list_declared_questions, list_open_questions, QuestionBody};
use super::{js_prefix, js_round, js_space, js_trim, parse_time, text_of};
use crate::ports::AskImages;
use crate::turn::shared_message_blob::decode_col;

/// What marks a decision line when the `decisionMarkers` setting is empty.
pub const DEFAULT_DECISION_MARKERS: [&str; 2] = ["da decidere", "to decide"]; // allow-italian: the form chats write
const MAX_MARKERS: usize = 10;
const MAX_MARKER_UNITS: usize = 60;

/// Only the end of a report says what it waits for, in UTF-16 units as Bun counts.
const TAIL_UNITS: usize = 1500;

/// How far back a restart looks for a report whose turn end never ran.
const MISSED_WINDOW_MS: f64 = 48.0 * 60.0 * 60.0 * 1000.0;

pub const PIN_YOUR_QUESTION: &str = "Your report says you are waiting for the person's choice, but no question is pinned in this chat, so they do not see one. \
If the choice is really theirs, ask it now with ask_open_question: one call per decision, self-contained, with its class, \
its options and your pick first. If you wait for something else, or can decide it yourself, say so in one line. \
Do not write the report again.";

/// The patterns are constants: a test compiles every one of them.
fn pattern(source: &str) -> Regex {
    #[allow(clippy::unwrap_used)]
    Regex::new(source).unwrap()
}

// `(?-u:\b)` is the word boundary of JavaScript, which only knows ASCII letters.
static RECOMMENDED: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i)[\s*_(]*(?-u:\b)(?:consigliat[ao]|recommended)\s*:\s*([^)\n]*)")); // allow-italian: the form chats write
static YES_NO: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i)^(s[iì]|yes|no)((?:[^\p{L}].*)?)$")); // allow-italian: the form chats write
static ENGLISH: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i)(?-u:\b)(?:recommended\s*:|to decide\))"));
static WAITS: LazyLock<Regex> = LazyLock::new(|| {
    let forms = [
        r"(?-u:\b)aspett(?:a|o|ano|iamo) (?:il s[iì](?:[^\p{L}]|$)|(?:(?:il|la|un|una) )?tu[oa] (?:s[iì](?:[^\p{L}]|$)|ok|scelta|risposta|conferma|decisione|parere))", // allow-italian: what reports write
        r"(?-u:\b)(?:waits?|waiting) for your (?:yes|ok|choice|answer|reply|decision|approval|go-ahead)(?-u:\b)",
        r"(?-u:\b)awaiting your (?:choice|answer|reply|decision|approval)(?-u:\b)",
        r"^[#*_\s]*(?:da decidere|to decide)[*_:\s]*$", // allow-italian: a heading of a report
    ];
    pattern(&format!("(?im){}", forms.join("|")))
});
static CODE_FENCE: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?s)```.*?(?:```|$)"));
static QUOTED: LazyLock<Regex> = LazyLock::new(|| pattern("«[^»\n]*»|“[^”\n]*”|`[^`\n]*`"));

/// The `decisionMarkers` setting as a list: one marker per line, the default when empty.
pub fn parse_decision_markers(raw: Option<&str>) -> Vec<String> {
    let listed: Vec<String> = raw
        .unwrap_or_default()
        .split('\n')
        .map(|line| js_prefix(js_trim(line), MAX_MARKER_UNITS))
        .filter(|line| !line.is_empty())
        .take(MAX_MARKERS)
        .collect();
    if listed.is_empty() {
        DEFAULT_DECISION_MARKERS.iter().map(ToString::to_string).collect()
    } else {
        listed
    }
}

fn read_decision_markers(db: &Connection) -> Vec<String> {
    // A database without the settings table reads as the default.
    let stored = db.query_row("SELECT decision_markers FROM app_settings WHERE id = 1", [], |row| row.get::<_, Option<String>>(0));
    parse_decision_markers(stored.ok().flatten().as_deref())
}

/// The end of the report, code blocks left out: what it quotes there is not what it says.
fn report_tail(text: &str) -> String {
    let prose = CODE_FENCE.replace_all(text, "\n");
    let mut used = 0;
    let start = prose
        .char_indices()
        .rev()
        .take_while(|(_, c)| {
            used += c.len_utf16();
            used <= TAIL_UNITS
        })
        .last()
        .map_or(prose.len(), |(at, _)| at);
    prose[start..].to_string()
}

#[derive(Debug, Clone, PartialEq)]
pub struct DeclaredDecision {
    pub question: String,
    /// The option list, as `open_questions` stores it.
    pub options: Value,
}

fn trim_end_of(text: &str, marks: &[char]) -> String {
    js_trim(text.trim_end_matches(|c| js_space(c) || marks.contains(&c))).to_string()
}

/// The last «(…, to decide): question (recommended: yes)» line of a report.
pub fn declared_decision(report: &str, markers: &[String]) -> Option<DeclaredDecision> {
    let names = markers.iter().map(|m| regex::escape(m)).collect::<Vec<_>>().join("|");
    // The marker stands alone inside the parentheses: no letter or digit glued before it.
    let line = Regex::new(&format!(r"(?im)\((?:[^()\n]*[^()\n\p{{L}}\p{{N}}])?(?:{names})\)[*_]*\s*:[*_]*\s*(\S.*)$")).ok()?;
    let tail = report_tail(report);
    let last = line.captures_iter(&tail).last()?;
    let body = last.get(1)?.as_str();
    let pick_match = RECOMMENDED.captures(body);
    let before = pick_match.as_ref().and_then(|p| p.get(0)).map_or(body, |m| &body[..m.start()]);
    let question = trim_end_of(before, &['*', '_', '(']);
    // Without a pick or a question mark it is a sentence about a decision, not one.
    if question.is_empty() || (pick_match.is_none() && !question.contains('?')) {
        return None;
    }
    let pick = pick_match.as_ref().and_then(|p| p.get(1)).map(|m| trim_end_of(m.as_str(), &['*', '_', '.'])).unwrap_or_default();
    let yes_no = YES_NO.captures(&pick);
    if !pick.is_empty() && yes_no.is_none() {
        return Some(DeclaredDecision { question, options: json!([{ "label": pick, "recommended": true }]) });
    }
    let recommended = yes_no.as_ref().map(|y| !y[1].eq_ignore_ascii_case("no"));
    let why = yes_no.as_ref().map(|y| js_trim(y[2].trim_start_matches(|c| js_space(c) || ".,;:".contains(c))).to_string()).unwrap_or_default();
    let english = ENGLISH.is_match(last.get(0)?.as_str());
    let option = |label: &str, is_pick: bool| {
        let mut out = json!({ "label": label });
        if is_pick {
            out["recommended"] = true.into();
            if !why.is_empty() {
                out["description"] = why.clone().into();
            }
        }
        out
    };
    let yes = if english { "Yes" } else { "Sì" }; // allow-italian: the answer to an Italian line
    Some(DeclaredDecision { question, options: json!([option(yes, recommended == Some(true)), option("No", recommended == Some(false))]) })
}

/// True when the report says it waits for the person, in any of the usual forms.
pub fn declares_wait(report: &str) -> bool {
    // A quoted sentence is what somebody else wrote.
    WAITS.is_match(&QUOTED.replace_all(&report_tail(report), " "))
}

/// Two writings of one question: case, spacing and the final mark do not count.
fn sentence_key(question: &str) -> String {
    let joined = question.to_lowercase().split(js_space).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ");
    trim_end_of(&joined, &['?', '.', '!', ':', ';', ','])
}

fn has_row(db: &Connection, topic_id: &str, question: &str, status: Option<&str>) -> Result<bool> {
    let key = sentence_key(question);
    let mut statement = db.prepare("SELECT question, status FROM open_questions WHERE topic_id = ?")?;
    let mut rows = statement.query([topic_id])?;
    while let Some(row) = rows.next()? {
        let stored = text_of(&row.get::<_, SqlValue>(0)?).unwrap_or_default();
        let state = text_of(&row.get::<_, SqlValue>(1)?).unwrap_or_default();
        if status.is_none_or(|s| s == state) && sentence_key(&stored) == key {
            return Ok(true);
        }
    }
    Ok(false)
}

fn pin(db: &Connection, images: &dyn AskImages, topic_id: &str, decision: &DeclaredDecision) -> Result<()> {
    let body = QuestionBody { class: Some("decision"), images: Vec::new(), options: decision.options.clone(), declared: true, ..Default::default() };
    ask_open_question(db, images, topic_id, &decision.question, &body).map(|_| ())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Reconciled {
    pub changed: bool,
    /// The report waits and the person sees no question.
    pub ask_agent: bool,
}

/// Brings the pinned questions in line with the report that just ended a turn.
pub fn reconcile_declared_wait(db: &Connection, images: &dyn AskImages, topic_id: &str, report: &str, by_person: bool, started_at_ms: i64) -> Result<Reconciled> {
    let declared = list_declared_questions(db, images, topic_id)?;
    // A question the agent pinned in this very turn is its own wording of the wait.
    let asked_now = list_open_questions(db, images, topic_id)?
        .iter()
        .any(|q| !declared.iter().any(|d| d["id"] == q["id"]) && parse_time(q["createdAt"].as_str().unwrap_or_default()) >= started_at_ms as f64);
    let written = if asked_now { None } else { declared_decision(report, &read_decision_markers(db)) };
    // Answered once is answered: a report that repeats the line does not ask again.
    let answered = match &written {
        Some(decision) => has_row(db, topic_id, &decision.question, Some("answered"))?,
        None => false,
    };
    let decision = if answered { None } else { written };
    let waits = declares_wait(report);

    let mut changed = false;
    for q in &declared {
        let stale = match &decision {
            Some(decision) => sentence_key(q["question"].as_str().unwrap_or_default()) != sentence_key(&decision.question),
            None => asked_now || (by_person && !waits),
        };
        if stale {
            close_open_question(db, images, topic_id, q["id"].as_str().unwrap_or_default(), "withdrawn")?;
            changed = true;
        }
    }
    // The same sentence already open, the agent's or ours, stays as it is.
    if let Some(decision) = &decision {
        if !has_row(db, topic_id, &decision.question, Some("open"))? {
            pin(db, images, topic_id, decision)?;
            changed = true;
        }
    }
    Ok(Reconciled { changed, ask_agent: waits && !answered && list_open_questions(db, images, topic_id)?.is_empty() })
}

/// True when the turn that just ended was already the answer to our request.
pub fn already_asked_to_pin(db: &Connection, session_key: &str) -> Result<bool> {
    let content = db
        .query_row("SELECT content FROM messages WHERE session_key = ? AND role = 'user' ORDER BY sort_order DESC, rowid DESC LIMIT 1", [session_key], |row| {
            Ok(decode_col(row.get_ref(0)?).ok().flatten())
        })
        .optional()?
        .flatten();
    Ok(content.is_some_and(|c| c.contains(PIN_YOUR_QUESTION)))
}

/// True when this chat belongs to a card or to a sub-agent: its wait is told elsewhere.
fn belongs_elsewhere(db: &Connection, topic_id: &str, session_key: &str) -> bool {
    // A database without that table has no such chat.
    let found = |sql: &str, value: &str| db.query_row(sql, params![value], |_| Ok(())).optional().ok().flatten().is_some();
    found("SELECT 1 FROM tasks WHERE assigned_topic_id = ?", topic_id) || found("SELECT 1 FROM subagents WHERE session_key = ?", session_key)
}

struct LastMessage {
    role: String,
    content: String,
    partial: bool,
    timestamp: String,
}

/// At boot: pins the decision line of a chat whose report was saved and whose
/// turn end a restart cut off. A sentence that ever had a row is left alone, so
/// an answered or withdrawn question does not come back. Returns the chats changed.
pub fn pin_missed_waits(db: &Connection, images: &dyn AskImages, now_ms: i64) -> Result<Vec<String>> {
    let markers = read_decision_markers(db);
    let mut statement = db.prepare("SELECT id, session_key, icon FROM topics WHERE archived = 0")?;
    let topics: Vec<(String, String, Option<String>)> = statement
        .query_map([], |row| {
            let text = |i: usize| -> Result<Option<String>> { Ok(text_of(&row.get::<_, SqlValue>(i)?)) };
            Ok((text(0)?.unwrap_or_default(), text(1)?.unwrap_or_default(), text(2)?))
        })?
        .collect::<Result<_>>()?;
    let mut last_message = db.prepare("SELECT role, content, partial, timestamp FROM messages WHERE session_key = ? ORDER BY sort_order DESC, rowid DESC LIMIT 1")?;
    let mut changed = Vec::new();
    for (topic_id, session_key, icon) in topics {
        if channel_kind_of_icon(icon.as_deref()).is_some() {
            continue;
        }
        let last = last_message
            .query_row([&session_key], |row| {
                Ok(LastMessage {
                    role: text_of(&row.get::<_, SqlValue>(0)?).unwrap_or_default(),
                    content: decode_col(row.get_ref(1)?).ok().flatten().unwrap_or_default(),
                    partial: row.get::<_, Option<i64>>(2)?.unwrap_or(0) != 0,
                    timestamp: text_of(&row.get::<_, SqlValue>(3)?).unwrap_or_default(),
                })
            })
            .optional()?;
        let Some(last) = last.filter(|m| m.role == "assistant" && !m.partial) else { continue };
        let age_ms = js_round(now_ms as f64 - parse_time(&last.timestamp)) as f64;
        if parse_time(&last.timestamp).is_nan() || age_ms > MISSED_WINDOW_MS {
            continue;
        }
        let Some(decision) = declared_decision(&last.content, &markers) else { continue };
        if has_row(db, &topic_id, &decision.question, None)? || belongs_elsewhere(db, &topic_id, &session_key) {
            continue;
        }
        pin(db, images, &topic_id, &decision)?;
        changed.push(topic_id);
    }
    Ok(changed)
}

#[cfg(test)]
mod tests;
