//! `server/lib/card-outcome-news.ts`: what each chat was already told about a
//! card. This module is the writer of `card_outcome_told`.

use std::collections::HashSet;

use topics_server_core::rusqlite::{Connection, OptionalExtension};

use super::outcome_wake::{parked_wait_note, CardFrame, Outcome};
use super::text;
use crate::api::{Result, TaskError};

pub fn read_told(db: &Connection, session_key: &str, task_id: &str) -> Result<Vec<String>> {
    let row: Option<String> = db
        .query_row("SELECT facts FROM card_outcome_told WHERE session_key = ?1 AND task_id = ?2", [session_key, task_id], |r| r.get(0))
        .optional()?;
    match row {
        None => Ok(Vec::new()),
        Some(facts) => serde_json::from_str(&facts).map_err(|e| TaskError::new("internal", e.to_string())),
    }
}

pub fn write_told(db: &Connection, session_key: &str, task_id: &str, facts: &[String], now: &str) -> Result<()> {
    let facts = serde_json::to_string(facts).map_err(|e| TaskError::new("internal", e.to_string()))?;
    db.execute(
        "INSERT INTO card_outcome_told (session_key, task_id, facts, updated_at) VALUES (?1, ?2, ?3, ?4) \
         ON CONFLICT (session_key, task_id) DO UPDATE SET facts = excluded.facts, updated_at = excluded.updated_at",
        [session_key, task_id, &facts, now],
    )?;
    Ok(())
}

fn is_land_problem(content: &str) -> bool {
    // allow-italian: matches board notes
    ["Land NON riuscito", "in conflitto con ", "in conflitto col ", "ha fatto conflitto"].iter().any(|m| content.contains(m))
}

pub(crate) fn land_problem_line(f: &CardFrame) -> String {
    for c in f.recent_comments.iter().rev() {
        if c.kind == "delivery" {
            break;
        }
        if c.author != "system" || !is_land_problem(&c.content) {
            continue;
        }
        return text::trim(c.content.split('\n').next().unwrap_or_default()).to_string();
    }
    String::new()
}

pub fn land_problem(f: &CardFrame) -> String {
    text::clip(&land_problem_line(f), 240)
}

const COMMENT_CHARS_ALWAYS_SENT: usize = 620;

/// `Bun.hash` (Wyhash, seed 0) of the UTF-8 bytes.
fn wyhash(input: &[u8]) -> u64 {
    const S: [u64; 4] = [0xa076_1d64_78bd_642f, 0xe703_7ed1_a0b4_28db, 0x8ebc_6af0_9c88_c6e3, 0x5899_65cc_7537_4cc3];
    fn mum(a: u64, b: u64) -> (u64, u64) {
        let x = u128::from(a) * u128::from(b);
        (x as u64, (x >> 64) as u64)
    }
    fn mix(a: u64, b: u64) -> u64 {
        let (lo, hi) = mum(a, b);
        lo ^ hi
    }
    let read = |at: usize, n: usize| input[at..at + n].iter().rev().fold(0u64, |acc, &b| (acc << 8) | u64::from(b));
    let len = input.len();
    let mut state = [mix(S[0], S[1]); 3];
    let (a, b);
    if len <= 16 {
        if len >= 4 {
            let (end, quarter) = (len - 4, (len >> 3) << 2);
            a = (read(0, 4) << 32) | read(quarter, 4);
            b = (read(end, 4) << 32) | read(end - quarter, 4);
        } else if len > 0 {
            a = (u64::from(input[0]) << 16) | (u64::from(input[len >> 1]) << 8) | u64::from(input[len - 1]);
            b = 0;
        } else {
            (a, b) = (0, 0);
        }
    } else {
        let mut i = 0;
        if len >= 48 {
            while i + 48 < len {
                for (lane, value) in state.iter_mut().enumerate() {
                    *value = mix(read(i + 16 * lane, 8) ^ S[lane + 1], read(i + 16 * lane + 8, 8) ^ *value);
                }
                i += 48;
            }
            state[0] ^= state[1] ^ state[2];
        }
        while i + 16 < len {
            state[0] = mix(read(i, 8) ^ S[1], read(i + 8, 8) ^ state[0]);
            i += 16;
        }
        a = read(len - 16, 8);
        b = read(len - 8, 8);
    }
    let (a, b) = mum(a ^ S[1], b ^ state[0]);
    mix(a ^ S[0] ^ len as u64, b ^ S[1])
}

fn base36(mut n: u64) -> String {
    let mut out = Vec::new();
    loop {
        out.push(b"0123456789abcdefghijklmnopqrstuvwxyz"[(n % 36) as usize]);
        n /= 36;
        if n == 0 {
            break;
        }
    }
    out.reverse();
    String::from_utf8_lossy(&out).into_owned()
}

pub fn hash(content: &str) -> String {
    base36(wyhash(content.as_bytes()))
}

fn hash_comment(content: &str) -> String {
    hash(&text::head(content, COMMENT_CHARS_ALWAYS_SENT))
}

pub fn facts_of(f: &CardFrame, outcome: Outcome) -> Vec<String> {
    if matches!(outcome, Outcome::Done | Outcome::Failed) {
        return vec![outcome.name().into()];
    }
    if outcome == Outcome::Postponed {
        return parked_wait_note(f).map(|note| format!("postponed:{}", hash_comment(note))).into_iter().collect();
    }
    let problem = land_problem_line(f);
    let land = (!problem.is_empty()).then(|| format!("land:{}", hash_comment(&problem)));
    if outcome == Outcome::LandFailed {
        return land.into_iter().collect();
    }
    let mut facts = Vec::new();
    if let Some(d) = f.recent_comments.iter().rev().find(|c| c.kind == "delivery") {
        facts.push(format!("delivery:{}:{}", d.message_id.as_deref().unwrap_or_default(), hash_comment(&d.content)));
    }
    let commit = f.delivery_commit.as_deref().filter(|c| !c.is_empty());
    if let Some(commit) = commit {
        facts.push(format!("commit:{commit}"));
    }
    let ask = text::trim(f.human_ask.as_deref().unwrap_or_default());
    if !ask.is_empty() {
        facts.push(format!("ask:{}", hash(ask)));
    }
    if f.checks_state.as_deref() == Some("fail") {
        facts.push(format!("red:{}", f.delivery_commit.as_deref().unwrap_or_default()));
    }
    facts.extend(land);
    facts
}

pub fn news_in(told: &HashSet<String>, facts: &[String], outcome: Outcome, entered: bool) -> bool {
    if entered && outcome == Outcome::Review && !facts.iter().any(|f| f.starts_with("delivery:") || f.starts_with("commit:")) {
        return true;
    }
    facts.iter().any(|f| !told.contains(f) && (entered || !f.starts_with("commit:")))
}

pub fn merge_facts(told: &[String], facts: &[String]) -> Vec<String> {
    let redelivered = facts.iter().any(|f| f.starts_with("delivery:") && !told.contains(f));
    let stale = |f: &str| redelivered && ["ask:", "red:", "land:"].iter().any(|p| f.starts_with(p));
    let mut out: Vec<String> = Vec::new();
    for f in told.iter().filter(|f| !stale(f)).chain(facts) {
        if !out.contains(f) {
            out.push(f.clone());
        }
    }
    out
}

/// Keeps the order of `facts`, which is the order stored in the table.
pub fn drop_stale(facts: &mut Vec<String>, outcome: Option<Outcome>, sent_back: bool) -> bool {
    let mut reopened = false;
    for ending in [Outcome::Done, Outcome::Failed] {
        if Some(ending) != outcome {
            let before = facts.len();
            facts.retain(|f| f != ending.name());
            reopened |= facts.len() != before;
        }
    }
    if !reopened && !sent_back {
        return false;
    }
    let before = facts.len();
    facts.retain(|f| !f.starts_with("delivery:") && !f.starts_with("commit:"));
    reopened || facts.len() != before
}

pub fn owed_mark(outcome: Outcome) -> String {
    format!("owed:{}", outcome.name())
}
