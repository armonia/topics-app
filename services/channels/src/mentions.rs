//! Discord mentions of the owner, read-only for local apps (the attention manager on the Mac reads the queue here
//! instead of polling Discord). Every message the gateway hands to a Discord account passes through `observe`: a
//! message that tags the owner becomes a row, and a later message of the owner in the same channel or thread marks the
//! earlier rows answered. Rows live 14 days and at most `MAX_ROWS` of them stay; the table grows only on a mention, and
//! every insert prunes. `serve` exposes the list on loopback as `GET /api/mentions`.
use rusqlite::{params, Connection};
use serde::Serialize;
use std::io::{Read, Write};
use std::time::Duration;

/// How long a mention stays listed.
pub const KEEP_MS: i64 = 14 * 86_400_000;
/// Hard ceiling of the table, whatever the age of its rows.
pub const MAX_ROWS: i64 = 5000;
/// Characters of the message text kept with a mention.
pub const EXCERPT_CHARS: usize = 200;
/// Loopback port of the endpoint when `JARVIS_MENTIONS_PORT` is unset; `0` turns the endpoint off.
pub const DEFAULT_PORT: u16 = 3362;

pub fn init(c: &Connection) {
    let _ = c.execute_batch(
        "CREATE TABLE IF NOT EXISTS owner_mentions (
           id TEXT PRIMARY KEY, guild_id TEXT, channel_id TEXT NOT NULL, channel_name TEXT, parent_id TEXT, parent_name TEXT,
           author_id TEXT NOT NULL, author_name TEXT NOT NULL, author_bot INTEGER NOT NULL, at INTEGER NOT NULL,
           excerpt TEXT NOT NULL, answered_at INTEGER);
         CREATE INDEX IF NOT EXISTS owner_mentions_at ON owner_mentions(at);
         CREATE INDEX IF NOT EXISTS owner_mentions_open ON owner_mentions(channel_id, at) WHERE answered_at IS NULL;",
    );
}

/// The message tags `owner`: in Discord's parsed mention list, or written as `<@id>` / `<@!id>` (a mention the gateway
/// left out of the list, e.g. inside a forwarded text). A role mention does not count.
pub fn mentions_owner(owner: &str, mention_ids: &[String], text: &str) -> bool {
    if owner.is_empty() {
        return false;
    }
    mention_ids.iter().any(|m| m == owner) || text.contains(&format!("<@{owner}>")) || text.contains(&format!("<@!{owner}>"))
}

/// The text on one line, cut at `EXCERPT_CHARS` characters (never inside a character).
pub fn excerpt(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(EXCERPT_CHARS).collect()
}

/// A message as the channel saw it, reduced to what the list keeps.
#[derive(Debug, Clone, Default)]
pub struct Seen {
    pub msg_id: String,
    pub guild_id: Option<String>,
    /// Where the message was written: the thread itself when it is in a thread.
    pub channel_id: String,
    pub channel_name: Option<String>,
    /// The channel a thread hangs from.
    pub parent_id: Option<String>,
    pub parent_name: Option<String>,
    pub author_id: String,
    pub author_name: String,
    pub author_bot: bool,
    /// Milliseconds since the epoch (from the snowflake: exact and the same on every account that sees it).
    pub at: i64,
    pub text: String,
    pub mention_ids: Vec<String>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Noted {
    Nothing,
    /// A new mention row (false = already there, e.g. seen by the second bot or by a recovery pass).
    Mention(bool),
    /// The owner wrote: how many open mentions of that channel are now answered.
    Answered(usize),
}

/// Only the owner's messages and the ones that tag them need the database: the caller asks this first, so every
/// other message costs nothing.
pub fn concerns(owner: &str, author_id: &str, mention_ids: &[String], text: &str) -> bool {
    !owner.is_empty() && (author_id == owner || mentions_owner(owner, mention_ids, text))
}

pub fn observe(db: &crate::store::Db, owner: &str, s: &Seen, now: i64) -> Noted {
    if owner.is_empty() {
        return Noted::Nothing;
    }
    let c = db.lock().unwrap();
    if s.author_id == owner {
        // strictly before: the owner's own message never answers a mention written after it
        let n = c
            .execute("UPDATE owner_mentions SET answered_at = ?1 WHERE channel_id = ?2 AND answered_at IS NULL AND at < ?1", params![s.at, s.channel_id])
            .unwrap_or(0);
        return Noted::Answered(n);
    }
    if !mentions_owner(owner, &s.mention_ids, &s.text) {
        return Noted::Nothing;
    }
    let added = c
        .execute(
            "INSERT OR IGNORE INTO owner_mentions (id, guild_id, channel_id, channel_name, parent_id, parent_name, author_id, author_name, author_bot, at, excerpt)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![s.msg_id, s.guild_id, s.channel_id, s.channel_name, s.parent_id, s.parent_name, s.author_id, s.author_name, s.author_bot, s.at, excerpt(&s.text)],
        )
        .unwrap_or(0);
    if added > 0 {
        prune(&c, now);
    }
    Noted::Mention(added > 0)
}

/// Rows older than `KEEP_MS`, then everything past the newest `MAX_ROWS`. Returns how many went.
pub fn prune(c: &Connection, now: i64) -> usize {
    let old = c.execute("DELETE FROM owner_mentions WHERE at < ?1", [now - KEEP_MS]).unwrap_or(0);
    let over = c
        .execute("DELETE FROM owner_mentions WHERE id IN (SELECT id FROM owner_mentions ORDER BY at DESC, id DESC LIMIT -1 OFFSET ?1)", [MAX_ROWS])
        .unwrap_or(0);
    old + over
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub id: String,
    pub guild_id: Option<String>,
    pub channel_id: String,
    pub channel_name: Option<String>,
    pub parent_id: Option<String>,
    pub parent_name: Option<String>,
    pub author_id: String,
    pub author_name: String,
    pub author_bot: bool,
    /// ISO 8601, UTC.
    pub at: String,
    pub at_ms: i64,
    pub excerpt: String,
    pub answered: bool,
    pub answered_at: Option<String>,
    pub url: String,
}

fn iso(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms).map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)).unwrap_or_default()
}

/// `since` as milliseconds or ISO 8601 (with offset). `None` when it is neither.
pub fn parse_since(s: &str) -> Option<i64> {
    let s = s.trim();
    if !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) {
        return s.parse().ok();
    }
    chrono::DateTime::parse_from_rfc3339(s).ok().map(|d| d.timestamp_millis())
}

/// The mentions of the last `KEEP_MS` (rows not pruned yet included in the cut), oldest first.
pub fn list(db: &crate::store::Db, since: Option<i64>, unanswered: bool, now: i64) -> Vec<Item> {
    let from = since.unwrap_or(i64::MIN).max(now - KEEP_MS);
    let c = db.lock().unwrap();
    let sql = format!(
        "SELECT id, guild_id, channel_id, channel_name, parent_id, parent_name, author_id, author_name, author_bot, at, excerpt, answered_at
         FROM owner_mentions WHERE at >= ?1 {} ORDER BY at ASC, id ASC",
        if unanswered { "AND answered_at IS NULL" } else { "" }
    );
    let Ok(mut q) = c.prepare(&sql) else { return vec![] };
    q.query_map([from], |r| {
        let (id, guild_id, channel_id): (String, Option<String>, String) = (r.get(0)?, r.get(1)?, r.get(2)?);
        let (at, answered_at): (i64, Option<i64>) = (r.get(9)?, r.get(11)?);
        let url = format!("https://discord.com/channels/{}/{channel_id}/{id}", guild_id.as_deref().unwrap_or("@me"));
        Ok(Item {
            id,
            guild_id,
            channel_id,
            channel_name: r.get(3)?,
            parent_id: r.get(4)?,
            parent_name: r.get(5)?,
            author_id: r.get(6)?,
            author_name: r.get(7)?,
            author_bot: r.get(8)?,
            at: iso(at),
            at_ms: at,
            excerpt: r.get(10)?,
            answered: answered_at.is_some(),
            answered_at: answered_at.map(iso),
            url,
        })
    })
    .map(|rows| rows.flatten().collect())
    .unwrap_or_default()
}

/// One request head → status and JSON body. Only `GET /api/mentions`, and only with a loopback `Host` (a page in a
/// browser that rebinds its own name to 127.0.0.1 sends its name, and gets a 403).
pub fn respond(db: &crate::store::Db, head: &str, port: u16, now: i64) -> (u16, String) {
    let err = |code: u16, msg: &str| (code, serde_json::json!({ "error": msg }).to_string());
    let mut lines = head.split("\r\n");
    let mut first = lines.next().unwrap_or("").split(' ');
    let (method, target) = (first.next().unwrap_or(""), first.next().unwrap_or(""));
    let host = lines.find_map(|l| l.split_once(':').filter(|(k, _)| k.trim().eq_ignore_ascii_case("host")).map(|(_, v)| v.trim().to_ascii_lowercase()));
    let local = [format!("127.0.0.1:{port}"), format!("localhost:{port}"), format!("[::1]:{port}")];
    if host.as_ref().is_some_and(|h| !local.contains(h)) {
        return err(403, "host");
    }
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    if path != "/api/mentions" {
        return err(404, "not found");
    }
    if method != "GET" {
        return err(405, "method");
    }
    let mut since = None;
    let mut unanswered = false;
    for (k, v) in query.split('&').filter_map(|p| p.split_once('=').or(Some((p, "")))) {
        match k {
            "since" if !v.is_empty() => match parse_since(&percent_decode(v)) {
                Some(ms) => since = Some(ms),
                None => return err(400, "since: milliseconds or ISO 8601"),
            },
            "unanswered" => unanswered = matches!(v, "1" | "true" | ""),
            _ => {}
        }
    }
    let items = list(db, since, unanswered, now);
    (200, serde_json::json!({ "at": now, "items": items }).to_string())
}

/// `%XX` escapes of a query value (an ISO time arrives as `2026-12-17T09%3A00%3A00%2B01%3A00`); anything else as is.
fn percent_decode(v: &str) -> String {
    let b = v.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match (b[i], b.get(i + 1..i + 3).and_then(|h| std::str::from_utf8(h).ok()).and_then(|h| u8::from_str_radix(h, 16).ok())) {
            (b'%', Some(x)) => {
                out.push(x);
                i += 3;
            }
            (c, _) => {
                out.push(c);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// The endpoint, on 127.0.0.1 only, in one thread that serves one short request at a time (a stuck client is cut
/// after two seconds). A port already taken is an error for the caller to note; the service runs on without it.
pub fn serve(db: crate::store::Db, port: u16) -> std::io::Result<u16> {
    let listener = std::net::TcpListener::bind(("127.0.0.1", port))?;
    let bound = listener.local_addr()?.port();
    std::thread::Builder::new().name("mentions-http".into()).spawn(move || {
        for stream in listener.incoming().flatten() {
            let _ = answer(&db, stream, bound);
        }
    })?;
    Ok(bound)
}

fn answer(db: &crate::store::Db, mut s: std::net::TcpStream, port: u16) -> std::io::Result<()> {
    s.set_read_timeout(Some(Duration::from_secs(2)))?;
    s.set_write_timeout(Some(Duration::from_secs(2)))?;
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    // the head only: no body is ever read, and a head over 8 KiB is not one of ours
    while !buf.windows(4).any(|w| w == b"\r\n\r\n") && buf.len() < 8192 {
        let n = s.read(&mut chunk)?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    let head = String::from_utf8_lossy(&buf);
    let (code, body) = respond(db, &head, port, crate::store::now_ms());
    let reason = match code {
        200 => "OK",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        _ => "Method Not Allowed",
    };
    write!(s, "HTTP/1.1 {code} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{body}", body.len())?;
    s.flush()
}

/// The port from `JARVIS_MENTIONS_PORT` (or `CHANNELS_MENTIONS_PORT`), `DEFAULT_PORT` when unset or unreadable.
pub fn port_from_env() -> u16 {
    crate::envvar::var("JARVIS_MENTIONS_PORT").ok().and_then(|p| p.trim().parse().ok()).unwrap_or(DEFAULT_PORT)
}
