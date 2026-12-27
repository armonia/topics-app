//! `server/memory/handoff.ts`: handoffs between sessions. This router is the
//! only writer of the `handoffs` table.

use rusqlite::{params, Connection, OptionalExtension, Row, TransactionBehavior};
use serde_json::{json, Value};

use crate::{fail, js, ok, Host, Reply, Request};

const COLUMNS: &str = "id, from_session, to_session, to_card, body, created_at, delivered_at, delivered_to";

fn handoff(r: &Row) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": r.get::<_, String>(0)?,
        "fromSession": r.get::<_, Option<String>>(1)?,
        "toSession": r.get::<_, Option<String>>(2)?,
        "toCard": r.get::<_, Option<String>>(3)?,
        "body": r.get::<_, String>(4)?,
        "createdAt": r.get::<_, String>(5)?,
        "deliveredAt": r.get::<_, Option<String>>(6)?,
        "deliveredTo": r.get::<_, Option<String>>(7)?,
    }))
}

/// A random UUID v4 from the database, which is at hand on the three systems.
fn create(db: &Connection, from: Option<&str>, to: Option<&str>, card: Option<&str>, body: &str, now: &str) -> rusqlite::Result<Value> {
    let hex: String = db.query_row("SELECT lower(hex(randomblob(16)))", [], |r| r.get(0))?;
    let variant = ["8", "9", "a", "b"][usize::from(hex.as_bytes()[16]) % 4];
    let id = format!(
        "{}-{}-4{}-{variant}{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[13..16],
        &hex[17..20],
        &hex[20..]
    );
    db.execute(
        "INSERT INTO handoffs (id, from_session, to_session, to_card, body, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![id, from, to, card, body, now],
    )?;
    db.query_row(&format!("SELECT {COLUMNS} FROM handoffs WHERE id = ?1"), [id], handoff)
}

/// The oldest undelivered one for exactly this session or card, marked delivered
/// in the same transaction.
fn take(db: &mut Connection, session: Option<&str>, card: Option<&str>, now: &str) -> rusqlite::Result<Option<Value>> {
    let Some(to) = session.or(card) else { return Ok(None) };
    // Immediate: two processes starting at once must not both read it waiting.
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let found = tx
        .query_row(
            &format!(
                "SELECT {COLUMNS} FROM handoffs WHERE delivered_at IS NULL \
                 AND ((?1 IS NOT NULL AND to_session = ?1) OR (?2 IS NOT NULL AND to_card = ?2)) ORDER BY created_at, rowid LIMIT 1"
            ),
            params![session, card],
            handoff,
        )
        .optional()?;
    let Some(mut row) = found else { return Ok(None) };
    tx.execute(
        "UPDATE handoffs SET delivered_at = ?1, delivered_to = ?2 WHERE id = ?3",
        params![now, to, row["id"].as_str()],
    )?;
    tx.commit()?;
    row["deliveredAt"] = json!(now);
    row["deliveredTo"] = json!(to);
    Ok(Some(row))
}

fn list(db: &Connection) -> rusqlite::Result<Vec<Value>> {
    db.prepare(&format!(
        "SELECT {COLUMNS} FROM handoffs ORDER BY delivered_at IS NOT NULL, created_at DESC LIMIT 100"
    ))?
    .query_map([], handoff)?
    .collect()
}

fn answer(result: Option<rusqlite::Result<Value>>) -> Option<Reply> {
    Some(match result? {
        Ok(body) => ok(body),
        Err(error) => fail(500, error.to_string()),
    })
}

pub fn handle<H: Host>(host: &H, req: &Request) -> Option<Reply> {
    let now = js::iso(js::now_ms());
    match (req.method.as_str(), req.path.as_str()) {
        ("POST", "/api/handoffs") => {
            let Some(body) = req.json() else {
                return Some(fail(400, "invalid JSON body"));
            };
            // `body.body` of `null` throws in Bun.
            if body.is_null() {
                return Some(fail(500, "Internal Server Error"));
            }
            let Some(text) = body["body"].as_str().filter(|t| !js::trim(t).is_empty()) else {
                return Some(fail(400, "body required"));
            };
            let field = |name: &str| body[name].as_str().filter(|v| !v.is_empty());
            // A handoff to a card that does not exist waits for nobody.
            if let Some(card) = field("toCard") {
                match host.read(|db| db.query_row("SELECT EXISTS(SELECT 1 FROM tasks WHERE id = ?1)", [card], |row| row.get::<_, bool>(0))) {
                    Some(Ok(true)) => {}
                    Some(Ok(false)) => return Some(fail(404, "unknown card")),
                    Some(Err(e)) => return Some(fail(500, e.to_string())),
                    None => return Some(fail(500, "database unavailable")),
                }
            }
            answer(host.write(|db| create(db, field("fromSession"), field("toSession"), field("toCard"), text, &now)))
        }
        ("GET", "/api/handoffs/next") => {
            let (session, card) = (
                req.param("session").filter(|v| !v.is_empty()),
                req.param("card").filter(|v| !v.is_empty()),
            );
            let taken = host.write(|db| take(db, session.as_deref(), card.as_deref(), &now).map(|h| json!({ "handoff": h })));
            answer(taken)
        }
        ("GET", "/api/handoffs") => answer(host.read(|db| list(db).map(|h| json!({ "handoffs": h })))),
        _ => None,
    }
}
