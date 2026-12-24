//! `server/lib/parked-asks.ts`: which chats are parked on a question, read from
//! the rows. Decoding a row and reading its waiting tool call belong to the
//! chat: [`super::ports::AskDecoder`].
//!
//! `chatsParkedOnQuestion` and its async twin are one function here: whoever
//! calls runs it off the async threads.

use std::collections::{BTreeMap, HashMap, HashSet};

use topics_server_core::js;
use topics_server_core::rusqlite::{self, params_from_iter, types::Value as Sql, Connection, OptionalExtension};

use super::ports::AskDecoder;

pub const PARKED_ASK_HOLD_MS: i64 = 24 * 60 * 60 * 1000;
pub const PARKED_ROW_CACHE_MS: i64 = 10 * 60_000;
pub const PARKED_RECENT_MS: i64 = 60 * 60_000;

/// One stored message, for the rule over decoded rows.
#[derive(Debug, Clone, Default)]
pub struct ParkedAskRow {
    pub session_key: Option<String>,
    pub tool_calls: Option<String>,
    pub blocks: Option<String>,
    pub archived: bool,
}

pub fn sessions_parked_on_question(decoder: &dyn AskDecoder, rows: &[ParkedAskRow], now: i64, ttl_ms: i64) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for row in rows {
        let Some(key) = row.session_key.as_ref().filter(|k| !k.is_empty()) else { continue };
        if out.contains(key) || row.archived {
            continue;
        }
        let Some(started) = decoder.waiting_since(row.tool_calls.as_deref(), row.blocks.as_deref(), now) else { continue };
        if now - started < ttl_ms {
            out.push(key.clone());
        }
    }
    out
}

/// `Some(None)`: waiting with no timestamp, read as "just opened".
#[derive(Debug, Clone)]
struct Verdict {
    sig: (i64, i64),
    session_key: Option<String>,
    ts: Option<String>,
    started: Option<Option<i64>>,
}

/// The verdicts remembered between scans of one database.
#[derive(Default)]
pub struct ParkedAsks {
    cache: Option<(i64, i64, BTreeMap<i64, Verdict>)>,
}

struct Head {
    id: i64,
    session_key: Option<String>,
    ts: Option<String>,
    sig: (i64, i64),
}

fn heads(db: &Connection, sql: &str, args: Vec<Sql>) -> rusqlite::Result<Vec<Head>> {
    let mut query = db.prepare(sql)?;
    let found = query.query_map(params_from_iter(args), |r| {
        Ok(Head {
            id: r.get(0)?,
            session_key: r.get(1)?,
            ts: r.get(2)?,
            sig: (r.get::<_, Option<i64>>(3)?.unwrap_or(-1), r.get::<_, Option<i64>>(4)?.unwrap_or(-1)),
        })
    })?;
    found.collect()
}

pub fn archived_session_keys(db: &Connection) -> HashSet<String> {
    let read = || -> rusqlite::Result<HashSet<String>> {
        let mut query = db.prepare("SELECT session_key FROM topics WHERE archived = 1 AND session_key IS NOT NULL")?;
        let found = query.query_map([], |r| r.get::<_, String>(0))?;
        found.collect()
    };
    read().unwrap_or_default().into_iter().filter(|k| !k.is_empty()).collect()
}

impl ParkedAsks {
    fn scan(&mut self, db: &Connection, decoder: &dyn AskDecoder, now: i64, ttl_ms: i64, archived: &HashSet<String>) -> rusqlite::Result<Vec<String>> {
        let full = self.cache.as_ref().is_none_or(|(at, _, _)| now - at >= PARKED_ROW_CACHE_MS || now < *at);
        let recent_cut = js::iso_time(now - PARKED_RECENT_MS);
        let cols = "rowid AS id, session_key, timestamp AS ts, length(tool_calls) AS lt, length(blocks) AS lb";
        let blobs = "(tool_calls IS NOT NULL OR blocks IS NOT NULL)";
        let mut settled = None;
        if full {
            let old = self.cache.take();
            settled = old.filter(|(at, _, _)| now >= *at).map(|(_, _, rows)| rows);
            self.cache = Some((now, 0, BTreeMap::new()));
        }
        let Some((_, max_id, rows)) = &mut self.cache else { return Ok(Vec::new()) };
        let mut waiting = Vec::new();
        let mut batches = Vec::new();
        if full {
            batches.push(heads(db, &format!("SELECT {cols} FROM messages WHERE timestamp >= date('now', '-2 days') AND {blobs}"), Vec::new())?);
        } else {
            batches.push(heads(db, &format!("SELECT {cols} FROM messages WHERE rowid > ? AND {blobs}"), vec![Sql::Integer(*max_id)])?);
            batches.push(heads(db, &format!("SELECT {cols} FROM messages WHERE timestamp >= ? AND {blobs}"), vec![Sql::Text(recent_cut.clone())])?);
            batches.push(heads(db, &format!("SELECT {cols} FROM messages WHERE partial = 1 AND {blobs}"), Vec::new())?);
            waiting = rows.iter().filter(|(_, v)| v.started.is_some()).map(|(id, _)| *id).collect();
            if !waiting.is_empty() {
                let marks = vec!["?"; waiting.len()].join(",");
                batches.push(heads(db, &format!("SELECT {cols} FROM messages WHERE rowid IN ({marks})"), waiting.iter().map(|id| Sql::Integer(*id)).collect())?);
            }
        }
        let mut body = db.prepare("SELECT tool_calls, blocks FROM messages WHERE rowid = ?")?;
        let mut touched = HashSet::new();
        for head in batches.into_iter().flatten() {
            if !touched.insert(head.id) {
                continue;
            }
            *max_id = (*max_id).max(head.id);
            if rows.get(&head.id).is_some_and(|v| v.sig == head.sig) {
                continue;
            }
            if let Some(old) = settled.as_ref().and_then(|s| s.get(&head.id)) {
                if old.sig == head.sig && old.started.is_none() && old.ts.as_ref().is_some_and(|ts| *ts < recent_cut) {
                    rows.insert(head.id, old.clone());
                    continue;
                }
            }
            let full_row = body.query_row([head.id], |r| Ok((r.get::<_, Sql>(0)?, r.get::<_, Sql>(1)?))).optional()?;
            let started = full_row.and_then(|(calls, blocks)| {
                let calls = decoder.decode(&calls);
                let blocks = decoder.decode(&blocks);
                // Fallback 0 marks "waiting, no timestamp": a real start is > 0.
                decoder.waiting_since(calls.as_deref(), blocks.as_deref(), 0).map(|at| (at != 0).then_some(at))
            });
            rows.insert(head.id, Verdict { sig: head.sig, session_key: head.session_key, ts: head.ts, started });
        }
        for id in waiting.iter().filter(|id| !touched.contains(id)) {
            rows.remove(id);
        }
        let window_start = js::iso_time(decoder.wall_ms() - 2 * 86_400_000);
        let window_start = window_start.get(..10).unwrap_or_default();
        rows.retain(|_, v| !v.ts.as_deref().is_some_and(|ts| ts < window_start));
        let mut out: Vec<String> = Vec::new();
        for v in rows.values() {
            let (Some(key), Some(started)) = (v.session_key.as_ref().filter(|k| !k.is_empty()), v.started) else { continue };
            if !out.contains(key) && !archived.contains(key) && now - started.unwrap_or(now) < ttl_ms {
                out.push(key.clone());
            }
        }
        Ok(out)
    }

    /// `fast_path` is the in-memory registry of open panels.
    pub fn chats_parked_on_question(&mut self, db: &Connection, decoder: &dyn AskDecoder, now: i64, ttl_ms: i64, fast_path: &[String]) -> Vec<String> {
        let archived = archived_session_keys(db);
        // An unreadable table holds nothing back.
        let mut parked = self.scan(db, decoder, now, ttl_ms, &archived).unwrap_or_default();
        let mut seen: HashMap<String, ()> = parked.iter().map(|k| (k.clone(), ())).collect();
        for key in fast_path {
            if !archived.contains(key) && seen.insert(key.clone(), ()).is_none() {
                parked.push(key.clone());
            }
        }
        parked
    }
}
