//! `server/mail/waits/screen-routes.ts`: GET /api/mail-waits and DELETE of one.

use serde_json::{json, Value};

use super::service::MailWaits;
use super::store::{get_wait, WaitError};
use crate::api::WaitOwnerKind;
use crate::ports::with_db;

/// `decodeURIComponent`; `None` where it throws.
fn decode(part: &str) -> Option<String> {
    let bytes = part.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'%' {
            let hex = part.get(at + 1..at + 3).filter(|h| h.bytes().all(|b| b.is_ascii_hexdigit()))?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            at += 3;
        } else {
            out.push(bytes[at]);
            at += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// `None`: not one of these routes. `query` is the request's, decoded.
pub fn mail_wait_screen_routes(waits: Option<&MailWaits>, method: &str, pathname: &str, query: &[(String, String)]) -> Result<Option<(u16, Value)>, WaitError> {
    let param = |name: &str| query.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str());
    if method == "GET" && pathname == "/api/mail-waits" {
        let Some(waits) = waits else { return Ok(Some((200, json!({ "waits": [] })))) };
        let (kind, id) = (param("owner_kind"), param("owner_id"));
        let owner = match (kind, id) {
            (None, None) => None,
            _ => match (kind.and_then(WaitOwnerKind::parse), id.filter(|i| !i.is_empty())) {
                (Some(kind), Some(id)) => Some((kind, id)),
                _ => return Ok(Some((400, json!({ "error": "owner_kind (card|chat) and owner_id go together", "code": "invalid_input" })))),
            },
        };
        return Ok(Some((200, json!({ "waits": waits.view(owner)? }))));
    }
    let parts: Vec<&str> = pathname.split('/').collect();
    let ["", "api", "mail-waits", raw] = parts.as_slice() else { return Ok(None) };
    // Bun decodes while matching, whatever the method, and a bad escape throws.
    let id = decode(raw).ok_or_else(|| WaitError::Refused("URI error".into()))?;
    if method != "DELETE" {
        return Ok(None);
    }
    let Some(waits) = waits else { return Ok(Some((503, json!({ "error": "the mail waits are not running", "code": "unavailable" })))) };
    let Some(wait) = with_db(&*waits.db, |db| get_wait(db, &id))?? else {
        return Ok(Some((404, json!({ "error": "wait not found", "code": "not_found" }))));
    };
    let cancelled = waits.cancel(&wait.id)?;
    if cancelled {
        waits.ports.broadcast(json!({ "type": "mail-wait:changed", "waitId": wait.id }));
    }
    Ok(Some((200, json!({ "waitId": wait.id, "cancelled": cancelled }))))
}
