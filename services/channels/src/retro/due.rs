//! Which jobs are ready for a retrospective: finished or left, nothing running, nothing promised, and quiet for a while.
use super::{Retro, day_start};
use crate::store::note;
use rusqlite::Connection;

/// The jobs one retrospective covers, all of the same Topics chat, and all of guests or none.
#[derive(Debug, Clone, PartialEq)]
pub struct Due {
    pub conv: String,
    pub channel: String,
    pub chat: String,
    pub thread: Option<String>,
    pub walled: bool,
    /// (job, last line it had when it became due).
    pub jobs: Vec<(i64, i64)>,
}

/// A thread is one job, whatever is said in it: its row follows the diary. Only a person reopens it (`touched_t`).
fn refresh_threads(c: &Connection) -> rusqlite::Result<()> {
    super::diary::follow_threads(c)?;
    c.execute(
        "INSERT INTO retro_jobs (conv, channel, chat, thread, title, state, first_t, last_t, touched_t, walled)
         SELECT (SELECT i.conv FROM job_diary i WHERE i.direction = 'in' AND i.channel = d.channel AND i.chat = d.chat AND i.thread = d.thread AND i.walled = d.walled ORDER BY i.id DESC LIMIT 1),
                d.channel, d.chat, d.thread, '', 'thread', MIN(d.t), MAX(d.t), MAX(CASE WHEN d.direction = 'in' THEN d.t END), d.walled
         FROM job_diary d WHERE d.thread IS NOT NULL AND d.notice = 0
         GROUP BY d.channel, d.chat, d.thread, d.walled HAVING MAX(d.direction = 'in') = 1
         ON CONFLICT (channel, chat, thread, walled) WHERE thread IS NOT NULL DO UPDATE SET
           conv = excluded.conv, last_t = MAX(last_t, excluded.last_t), touched_t = MAX(touched_t, excluded.touched_t)",
        [],
    )?;
    Ok(())
}

/// Something of this conversation still moves: a job in the background, or a promise the service is keeping. The same
/// Topics chat can be fed by several channels, and a job started from one of them holds the others too.
fn busy(c: &Connection, r: &Row) -> rusqlite::Result<bool> {
    let still = |table: &str, open: &str| {
        c.query_row(
            &format!(
                "SELECT EXISTS (SELECT 1 FROM {table} x WHERE {open} AND COALESCE(x.thread, '') = ?3 AND ((x.channel = ?1 AND x.chat = ?2)
                   OR (?3 = '' AND EXISTS (SELECT 1 FROM job_diary d WHERE d.conv = ?4 AND d.walled = ?5 AND d.thread IS NULL AND d.channel = x.channel AND d.chat = x.chat))))"
            ),
            (&r.channel, &r.chat, r.thread.as_deref().unwrap_or(""), &r.conv, r.walled),
            |q| q.get::<_, bool>(0),
        )
    };
    Ok(still("bg_jobs", "x.state = 'running'")? || still("promises", "x.closed IS NULL")?)
}

/// Closed with ✅. The mark of a closed thread is never taken back, so once a retrospective has run only the name the
/// thread has now says whether it was closed again.
fn closed(c: &Connection, thread: &str, covered: bool) -> bool {
    let has = |sql: &str| c.query_row(sql, [thread], |r| r.get::<_, bool>(0)).unwrap_or(false);
    has("SELECT EXISTS (SELECT 1 FROM discord_dot_closed WHERE id = ?1)") && (!covered || has("SELECT EXISTS (SELECT 1 FROM discord_dots WHERE id = ?1 AND desired LIKE '✅%')"))
}

struct Row {
    id: i64,
    conv: String,
    channel: String,
    chat: String,
    thread: Option<String>,
    last_t: i64,
    covered_t: i64,
    walled: bool,
}

impl Retro {
    /// What can start now, the threads closed by hand first, then the longest waiting.
    pub fn due(&self, now: i64) -> Vec<Due> {
        let found = self.find_due(now);
        if let Err(e) = &found {
            note(&self.db, "retro_errore", &e.to_string());
        }
        found.unwrap_or_default()
    }

    fn find_due(&self, now: i64) -> rusqlite::Result<Vec<Due>> {
        let c = self.c();
        refresh_threads(&c)?;
        let quiet_since = now - i64::from(self.cfg.quiet_hours) * 3_600_000;
        let rows: Vec<Row> = c
            .prepare("SELECT id, conv, channel, chat, thread, last_t, covered_t, walled FROM retro_jobs WHERE state <> 'open' AND touched_t > covered_t AND hold_until <= ?1 ORDER BY last_t, id")?
            .query_map([now], |r| Ok(Row { id: r.get(0)?, conv: r.get(1)?, channel: r.get(2)?, chat: r.get(3)?, thread: r.get(4)?, last_t: r.get(5)?, covered_t: r.get(6)?, walled: r.get(7)? }))?
            .collect::<Result<_, _>>()?;
        let (mut first, mut rest): (Vec<Due>, Vec<Due>) = (vec![], vec![]);
        for r in rows {
            if !self.cfg.allows(&r.channel, &r.chat) || (r.walled && !self.cfg.guests) {
                continue;
            }
            let by_hand = r.thread.as_deref().is_some_and(|t| closed(&c, t, r.covered_t > 0));
            if (!by_hand && r.last_t > quiet_since) || busy(&c, &r)? {
                continue;
            }
            let job = (r.id, r.last_t);
            if r.thread.is_none() {
                // outside a thread: one a day for the conversation, for everything that is ready
                if let Some(d) = rest.iter_mut().find(|d| d.thread.is_none() && d.conv == r.conv && d.walled == r.walled) {
                    d.jobs.push(job);
                    continue;
                }
                if c.query_row("SELECT EXISTS (SELECT 1 FROM retro_runs WHERE conv = ?1 AND thread IS NULL AND created >= ?2 AND walled = ?3)", (&r.conv, day_start(now), r.walled), |q| q.get::<_, bool>(0))? {
                    continue;
                }
            }
            let due = Due { conv: r.conv, channel: r.channel, chat: r.chat, thread: r.thread, walled: r.walled, jobs: vec![job] };
            if by_hand { first.push(due) } else { rest.push(due) }
        }
        first.extend(rest);
        Ok(first)
    }
}
