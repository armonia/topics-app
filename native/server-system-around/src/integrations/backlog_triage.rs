//! `server/services/backlog-triage.ts`: twice a day a cheap model sorts the
//! backlog of every board that asked for it.
//!
//! It reads the board tables and writes only `backlog_triage_runs`; every change
//! to a card goes through [`super::ports::Triage`].

use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;
use serde_json::{json, Value};
use topics_server_core::js;
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};

use super::jsx;
use super::ports::{Git, Triage};

pub const OWNED_TABLE: &str = "backlog_triage_runs";
const BATCH_SIZE: usize = 10;
const MAX_CARDS_PER_BOARD: i64 = 80;
pub const MODEL_TIMEOUT_MS: u64 = 120_000;
pub const CHECK_EVERY_MS: u64 = 10 * 60_000;
pub const FIRST_CHECK_DELAY_MS: u64 = 90_000;
const PARK_LIMIT_DAYS: i64 = 14;
const DAY_MS: i64 = 86_400_000;
const BY: &str = "backlog-triage";
const NEEDS_IT: &str = "Serve una persona: "; // allow-italian: card text Bun writes
const NEEDS_EN: &str = "Needs a person: ";

pub fn cheap_model(provider: &str) -> Option<&'static str> {
    (provider == "claude-code").then_some("claude-haiku-4-5")
}

/// The options of `makeTriageAsk`: only the first pass takes the cheap model.
pub fn triage_options(provider: &str, tier: &str) -> Value {
    let mut options = json!({ "timeoutMs": MODEL_TIMEOUT_MS, "isolated": true, "purpose": "backlog-triage" });
    if let Some(model) = cheap_model(provider).filter(|_| tier == "triage") {
        options["model"] = json!(model);
    }
    options
}

/// `defaultCommitOnMain`: is `sha` on the branch the board lands on?
/// `landing_base` is `resolveLandingBase(.., "main")` of the worktree owner.
pub fn commit_on_main(db: &Connection, git: &dyn Git, landing_base: &dyn Fn(&str, &str) -> Result<String, String>, board: &str, sha: &str) -> Result<bool, String> {
    let path = db
        .query_row("SELECT path FROM projects WHERE id = ?", [board], |r| r.get::<_, Option<String>>(0))
        .optional()
        .map_err(|e| e.to_string())?
        .flatten()
        .filter(|p| !p.is_empty());
    let Some(path) = path else { return Ok(false) };
    if !(7..=40).contains(&sha.len()) || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Ok(false);
    }
    let base = landing_base(&path, &topics_server_core::work_branch::of(std::path::Path::new(&path)))?;
    Ok(git.git(&path, &["merge-base", "--is-ancestor", sha, &base], &[])?.code == 0)
}

#[derive(Debug, Clone, Serialize)]
pub struct Verdict {
    pub id: String,
    /// `String(action)`: one of todo, ask, done, stay.
    pub action: String,
    #[serde(skip)]
    pub is_text: bool,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub question: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proof: Option<String>,
}

static FENCE: LazyLock<Regex> = LazyLock::new(|| Regex::new("(?i)```(?:json)?").expect("constant"));

pub fn parse_verdicts(answer: &str) -> Vec<Verdict> {
    let cleaned = FENCE.replace_all(answer, "");
    let text = jsx::trim(&cleaned);
    let (Some(start), Some(end)) = (text.find('['), text.rfind(']')) else { return Vec::new() };
    if end < start {
        return Vec::new();
    }
    let Ok(Value::Array(raw)) = serde_json::from_str(&text[start..=end]) else { return Vec::new() };
    raw.iter()
        .filter_map(|r| {
            let id = r["id"].as_str()?.to_string();
            let action = jsx::string(r.get("action")?);
            if !["todo", "ask", "done", "stay"].contains(&action.as_str()) {
                return None;
            }
            let reason = match &r["reason"] {
                Value::Null => String::new(),
                v => jsx::head16(&jsx::string(v), 240),
            };
            Some(Verdict {
                id,
                action,
                is_text: r["action"].is_string(),
                reason,
                question: r["question"].as_str().map(str::to_string),
                proof: r["proof"].as_str().map(|p| jsx::trim(p).to_string()),
            })
        })
        .collect()
}

#[derive(Debug, Default, Clone, Serialize, PartialEq)]
pub struct Report {
    pub todo: i64,
    pub ask: i64,
    pub done: i64,
    pub stay: i64,
    pub archived: i64,
}

struct Card {
    id: String,
    text: String,
    description: Option<String>,
    created_at: String,
    blocked_by: Option<String>,
    parent: Option<String>,
    waits_for_person: bool,
    quiet_since: String,
    attempts: i64,
    retry_cap: i64,
    /// Branch or commit of work the card already holds.
    work: Option<String>,
}

impl Card {
    /// The dispatcher fails a todo card in this state at once, with nobody working it.
    fn spent(&self) -> bool {
        self.attempts >= self.retry_cap
    }
}

fn italian(language: &str) -> bool {
    let l = jsx::trim(language).to_lowercase();
    l.is_empty() || l == "auto" || l == "inherit" || l == "it" || l.starts_with("ital")
}

/// The words written on the cards, in Italian or English.
struct Phrases(bool);

impl Phrases {
    fn pick(&self, it: String, en: String) -> String {
        if self.0 {
            it
        } else {
            en
        }
    }
    fn needs_person(&self) -> &'static str {
        if self.0 {
            NEEDS_IT
        } else {
            NEEDS_EN
        }
    }
    fn already_done(&self, proof: &str, reason: &str) -> String {
        self.pick(format!("Già fatto. Prova: {proof}. {reason}"), format!("Already done. Proof: {proof}. {reason}")) // allow-italian: card text Bun writes
    }
    fn stays(&self, reason: &str) -> String {
        let or = |fallback| if reason.is_empty() { fallback } else { reason };
        self.pick(format!("Resta in backlog: {}", or("non ancora pronta")), format!("Stays in the backlog: {}", or("not ready"))) // allow-italian: card text Bun writes
    }
    fn workable(&self) -> String {
        self.pick("fattibile da un agente".into(), "workable by an agent".into()) // allow-italian: card text Bun writes
    }
    fn done_status(&self) -> String {
        self.pick("già fatto, prova verificata".into(), "already done, proof verified".into()) // allow-italian: card text Bun writes
    }
    fn blocked_by(&self, id: &str) -> String {
        self.pick(format!("bloccata da una card aperta ({id})"), format!("blocked by an open card ({id})")) // allow-italian: card text Bun writes
    }
    fn spent_with_work(&self, attempts: i64, cap: i64, work: &str, reason: &str) -> String {
        self.pick(
            format!("Tentativi finiti ({attempts} su {cap}) ma c'è già del lavoro in {work}. Manca il controllo: guardalo e decidi se unirlo o rimandarlo. {reason}"), // allow-italian: card text Bun writes
            format!("Attempts spent ({attempts} of {cap}) but there is already work in {work}. The check is missing: look at it and decide whether to merge it or send it back. {reason}"),
        )
    }
    fn spent_without_work(&self, attempts: i64, cap: i64, reason: &str) -> String {
        self.pick(
            format!("tentativi finiti ({attempts} su {cap}) e nessuna consegna: la rimetto in coda solo se la sposti tu in Todo. {reason}"), // allow-italian: card text Bun writes
            format!("attempts spent ({attempts} of {cap}) and nothing delivered: it goes back in the queue only if you move it to Todo. {reason}"),
        )
    }
    fn looks_done(&self) -> String {
        self.pick("sembra fatta ma senza prova verificata".into(), "looks done but no verified proof".into()) // allow-italian: card text Bun writes
    }
    fn no_question(&self) -> String {
        self.pick("serve una persona ma non è stata scritta nessuna domanda".into(), "needs a person but no question was written".into()) // allow-italian: card text Bun writes
    }
    fn archived(&self, days: i64, reason: &str) -> String {
        let why = if reason.is_empty() { String::new() } else { format!(" ({reason})") };
        self.pick(
            format!("Archiviata: {days} giorni in backlog senza blocco, senza data di ritorno e senza proprietario{why}. Ripristinala dall'archivio della board quando è pronta."), // allow-italian: card text Bun writes
            format!("Archived: {days} days in the backlog with no blocker, no wake date and no owner{why}. Restore it from the board archive when it is ready."),
        )
    }
}

fn collapse_space(s: &str) -> String {
    let mut out = String::new();
    let mut in_space = false;
    for c in s.chars() {
        if (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}' {
            if !in_space {
                out.push(' ');
            }
            in_space = true;
        } else {
            out.push(c);
            in_space = false;
        }
    }
    out
}

fn prompt(cards: &[Card], language: &str) -> String {
    let lines: Vec<String> = cards
        .iter()
        .map(|c| {
            let blocked = c.blocked_by.as_deref().map(|b| format!("blocked by open card {b} | ")).unwrap_or_default();
            let sub = if c.parent.as_deref().is_some_and(|p| !p.is_empty()) { "subtask | " } else { "" };
            let description = c.description.as_deref().filter(|d| !d.is_empty()).map(|d| format!(" :: {}", collapse_space(&jsx::head16(d, 500)))).unwrap_or_default();
            format!("- id {} | created {} | {blocked}{sub}{}{description}", c.id, jsx::head16(&c.created_at, 10), c.text)
        })
        .collect();
    let mut out = vec![
        "You sort the backlog cards of a task board. For EACH card below answer with one JSON object; reply with ONE JSON array and nothing else.".to_string(),
        r#"Fields: {"id": string, "action": "todo"|"ask"|"done"|"stay", "reason": one line, "question": string, "proof": string}."#.into(),
        format!("Write `reason` and `question` in {language}."),
        "- todo: an agent can do it with no decision from a person, no open card blocks it, and it still applies today.".into(),
        "- ask: it needs a person: spend, anything public, anything irreversible, real people's data, visual taste the card leaves open. Give `question` (one line). A technical choice (which approach, which design, whether to publish a probe) is NOT ask: an agent decides it, so it is todo.".into(),
        "- Feedback where the person already describes what to change and how it should look (even loosely, even dictated) is todo, never ask: the agent decides the details and the person approves them in review. Do not ask them their preferences again.".into(),
        "- done: it was already done. `proof` is REQUIRED: `commit:<sha>` of a commit on the main branch or `card:<id>` of the finished card that did it. No proof you can name means stay, not done.".into(),
        "- A card whose blocker is already done is NOT blocked: it does not wake up by itself, so it is todo like any other workable card. A subtask is sorted like any card, and keeps its parent.".into(),
        "- stay: blocked by an open card, or an idea that is not ready. `reason` says which.".into(),
        String::new(),
    ];
    out.extend(lines);
    out.join("\n")
}

static PROOF: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(commit|card):(\S+)$").expect("constant"));

fn finished_card(db: &Connection, board: &str, reference: &str, own: &str) -> rusqlite::Result<Option<String>> {
    if !(4..=36).contains(&reference.len()) || !reference.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Ok(None);
    }
    let mut query = db.prepare("SELECT text FROM tasks WHERE project_id = ? AND status = 'done' AND id LIKE ? AND id != ? LIMIT 2")?;
    let rows: Vec<String> = query.query_map(params![board, format!("{reference}%"), own], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
    Ok((rows.len() == 1).then(|| rows.into_iter().next().unwrap_or_default()))
}

fn proof_holds(db: &Connection, svc: &dyn Triage, board: &str, card: &Card, verdict: &Verdict) -> Result<bool, String> {
    if !svc.has_second_model() {
        return Ok(false);
    }
    let Some(found) = PROOF.captures(verdict.proof.as_deref().unwrap_or_default()) else { return Ok(false) };
    let reference = &found[2];
    let evidence = if &found[1] == "commit" {
        if !svc.commit_on_main(board, reference)? {
            return Ok(false);
        }
        format!("commit {reference} is on the main branch")
    } else {
        let Some(text) = finished_card(db, board, reference, &card.id).map_err(|e| e.to_string())? else { return Ok(false) };
        format!("card \"{text}\" is finished")
    };
    let description = card.description.as_deref().filter(|d| !d.is_empty()).map(|d| format!("\n{}", jsx::head16(d, 800))).unwrap_or_default();
    let answer = svc.ask(
        &format!("A backlog card says:\n{}{description}\n\nProof offered that it is already done: {evidence}.\nDoes this proof really cover the whole card? Answer with YES or NO on the first line.", card.text),
        "verify",
    )?;
    let head = jsx::trim(&answer);
    let yes = head.get(..3).is_some_and(|h| h.eq_ignore_ascii_case("yes"));
    Ok(yes && !head[3..].starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_'))
}

fn apply(svc: &dyn Triage, id: &str, action: &str, reason: &str, verdict: &Verdict, p: &Phrases) -> Result<(), String> {
    match action {
        "todo" => svc.update(&json!({ "taskId": id, "actor": "agent", "by": BY, "patch": { "status": "todo" }, "statusReason": if reason.is_empty() { p.workable() } else { reason.to_string() } })),
        "ask" => svc.add_comment(&json!({ "taskId": id, "author": BY, "kind": "service", "once": true, "content": format!("{}{}", p.needs_person(), verdict.question.as_deref().unwrap_or_default()) })),
        "done" => {
            let proof = verdict.proof.as_deref().unwrap_or_default();
            svc.add_comment(&json!({ "taskId": id, "author": BY, "kind": "service", "content": p.already_done(proof, reason) }))?;
            svc.update(&json!({ "taskId": id, "actor": "agent", "by": BY, "patch": { "status": "done" }, "statusReason": p.done_status(), "systemAction": { "reason": "backlog_triage", "closeProof": proof } }))
        }
        _ => svc.add_comment(&json!({ "taskId": id, "author": BY, "kind": "service", "once": true, "content": p.stays(reason) })),
    }
}

/// A workable card with no attempt left never goes to todo: with work on it, it is
/// reviewed; with none, a person is asked.
fn hand_over_spent(svc: &dyn Triage, card: &Card, reason: &str, p: &Phrases) -> Result<(), String> {
    let (attempts, cap) = (card.attempts, card.retry_cap);
    let Some(work) = card.work.as_deref() else {
        let content = format!("{}{}", p.needs_person(), p.spent_without_work(attempts, cap, reason));
        return svc.add_comment(&json!({ "taskId": card.id, "author": BY, "kind": "service", "once": true, "content": content }));
    };
    let missing = p.spent_with_work(attempts, cap, work, reason);
    svc.add_comment(&json!({ "taskId": card.id, "author": BY, "kind": "service", "content": missing }))?;
    svc.update(&json!({ "taskId": card.id, "actor": "agent", "by": BY, "patch": { "status": "review", "humanAsk": missing }, "statusReason": missing, "systemAction": { "reason": "backlog_triage" } }))
}

/// What a verdict was given on, as the row reads now.
fn stamp(db: &Connection, id: &str) -> rusqlite::Result<Option<String>> {
    db.query_row(
        "SELECT json_array(text, description, status, archived, project_id, parent_task_id, blocked_by_task_id, wake_at, channel_topic_id, updated_at) FROM tasks WHERE id = ?",
        [id],
        |r| r.get(0),
    )
    .optional()
}

pub fn triage_board(db: &Connection, svc: &dyn Triage, board: &str) -> Result<Report, String> {
    triage_cards(db, svc, board, None)
}

/// The same sorting of these cards only: the ones that were just born or changed.
pub fn triage_cards(db: &Connection, svc: &dyn Triage, board: &str, only: Option<&[String]>) -> Result<Report, String> {
    let err = |e: rusqlite::Error| e.to_string();
    let now = svc.now_ms();
    let language = db
        .query_row("SELECT language FROM board_settings WHERE project_id = ?", [board], |r| r.get::<_, Option<String>>(0))
        .optional()
        .map_err(err)?
        .flatten()
        .map(|l| jsx::trim(&l).to_string())
        .filter(|l| !l.is_empty())
        .unwrap_or_else(|| "Italian".into());
    let p = Phrases(italian(&language));
    let mut report = Report::default();
    let rows: Vec<Card> = {
        let mut query = db
            .prepare(
                "SELECT t.id, t.text, t.description, t.created_at AS createdAt,
            (SELECT b.id FROM task_dependencies d JOIN tasks b ON b.id = d.blocker_id WHERE d.task_id = t.id AND b.status != 'done' AND b.archived = 0 LIMIT 1) AS blockedBy, t.parent_task_id AS parentTaskId,
            EXISTS (SELECT 1 FROM task_comments w WHERE w.task_id = t.id AND w.author = ?1 AND (w.content LIKE ?2 OR w.content LIKE ?3)) AS waitsForPerson,
            MAX(t.created_at, COALESCE((SELECT MAX(c.created_at) FROM task_comments c WHERE c.task_id = t.id AND c.author != ?4), ''),
                COALESCE((SELECT e.edited_at FROM task_text_edits e WHERE e.task_id = t.id), '')) AS quietSince,
            COALESCE(t.dispatch_attempts, 0) AS attempts,
            COALESCE((SELECT s.dispatch_retry_cap FROM board_settings s WHERE s.project_id = t.project_id), 2) AS retryCap,
            COALESCE(NULLIF(t.delivery_branch, ''), NULLIF(t.prior_branch, ''), NULLIF(t.delivery_commit, '')) AS work
       FROM tasks t WHERE t.project_id = ?5 AND t.status = 'backlog' AND t.archived = 0
        AND t.wake_at IS NULL AND t.channel_topic_id IS NULL
        AND (?7 IS NULL OR t.id IN (SELECT value FROM json_each(?7)))
      ORDER BY t.created_at ASC LIMIT ?6",
            )
            .map_err(err)?;
        let found = query
            .query_map(params![BY, format!("{NEEDS_IT}%"), format!("{NEEDS_EN}%"), BY, board, MAX_CARDS_PER_BOARD, only.map(|ids| json!(ids).to_string())], |r| {
                Ok(Card {
                    id: r.get(0)?,
                    text: r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                    description: r.get(2)?,
                    created_at: r.get::<_, Option<String>>(3)?.unwrap_or_default(),
                    blocked_by: r.get(4)?,
                    parent: r.get(5)?,
                    waits_for_person: r.get::<_, i64>(6)? != 0,
                    quiet_since: r.get::<_, Option<String>>(7)?.unwrap_or_default(),
                    attempts: r.get(8)?,
                    retry_cap: r.get(9)?,
                    work: r.get(10)?,
                })
            })
            .map_err(err)?;
        found.collect::<rusqlite::Result<_>>().map_err(err)?
    };
    for batch in rows.chunks(BATCH_SIZE) {
        let asked_on: Vec<Option<String>> = batch.iter().map(|c| stamp(db, &c.id)).collect::<rusqlite::Result<_>>().map_err(err)?;
        let Ok(answer) = svc.ask(&prompt(batch, &language), "triage") else { continue };
        for v in parse_verdicts(&answer) {
            let Some(at) = batch.iter().position(|c| c.id == v.id) else { continue };
            let card = &batch[at];
            let outcome = (|| -> Result<(), String> {
                // A verdict whose action is not a string matches no branch and is kept as a stay.
                let mut label = v.action.clone();
                let mut action = if v.is_text { v.action.clone() } else { "other".to_string() };
                let mut reason = v.reason.clone();
                let mut set = |a: &str| {
                    label = a.into();
                    action = a.into();
                };
                if v.is_text && v.action == "todo" && card.blocked_by.is_some() {
                    set("stay");
                    reason = p.blocked_by(&jsx::head16(card.blocked_by.as_deref().unwrap_or_default(), 8));
                }
                if v.is_text && v.action == "done" && !proof_holds(db, svc, board, card, &v)? {
                    set("stay");
                    reason = p.looks_done();
                }
                if v.is_text && v.action == "ask" && v.question.as_deref().is_none_or(str::is_empty) {
                    set("stay");
                    if reason.is_empty() {
                        reason = p.no_question();
                    }
                }
                // A verdict on a card that changed while the model was answering is about another card.
                if stamp(db, &card.id).map_err(|e| e.to_string())? != asked_on[at] {
                    return Ok(());
                }
                let parked = card.blocked_by.is_none()
                    && !card.waits_for_person
                    && svc.date_ms(&card.quiet_since).is_some_and(|last| now - last >= PARK_LIMIT_DAYS * DAY_MS);
                // What the owner asked for is never dropped here: this service has no note that weighs their words (KANBAN-OWNER-ARCHIVE-01).
                if action == "stay" && parked && !svc.owner_asked(&card.id)? {
                    svc.archive(&card.id)?;
                    svc.add_comment(&json!({ "taskId": card.id, "author": BY, "kind": "service", "content": p.archived(PARK_LIMIT_DAYS, &reason) }))?;
                    report.archived += 1;
                    return Ok(());
                }
                if action == "todo" && card.spent() {
                    hand_over_spent(svc, card, &reason, &p)?;
                    report.ask += 1;
                    return Ok(());
                }
                apply(svc, &card.id, &action, &reason, &v, &p)?;
                match label.as_str() {
                    "todo" => report.todo += 1,
                    "ask" => report.ask += 1,
                    "done" => report.done += 1,
                    _ => report.stay += 1,
                }
                Ok(())
            })();
            if let Err(error) = outcome {
                eprintln!("[backlog-triage] card skipped: {} {error}", card.id);
            }
        }
    }
    Ok(report)
}

/// `(board, report)` for every board claimed in the current slot.
pub fn run_backlog_triage(db: &Connection, svc: &dyn Triage) -> Result<Vec<(String, Report)>, String> {
    let err = |e: rusqlite::Error| e.to_string();
    let now = svc.now_ms();
    // The last of 7 and 19 already passed today, in the device's time zone.
    let (day, hour) = svc.local_day_and_hour(now);
    let Some(slot_hour) = [19, 7].into_iter().find(|h| hour >= *h) else { return Ok(Vec::new()) };
    let slot = format!("{day}@{slot_hour:02}");
    let boards: Vec<String> = {
        let mut query = db.prepare("SELECT project_id AS id FROM board_settings WHERE backlog_triage = 1").map_err(err)?;
        let found = query.query_map([], |r| r.get(0)).map_err(err)?;
        found.collect::<rusqlite::Result<_>>().map_err(err)?
    };
    let mut out = Vec::new();
    for id in boards {
        let claimed = db.execute("INSERT OR IGNORE INTO backlog_triage_runs (board_id, slot, at) VALUES (?, ?, ?)", params![id, slot, js::iso_time(now)]).map_err(err)?;
        if claimed == 0 {
            continue;
        }
        let report = triage_board(db, svc, &id)?;
        db.execute("UPDATE backlog_triage_runs SET summary = ? WHERE board_id = ? AND slot = ?", params![js::stringify(&json!(report)), id, slot]).map_err(err)?;
        out.push((id, report));
    }
    Ok(out)
}
