//! The remote account (`server/lib/account.ts`): the two calls to the service
//! at `TOPICS_ACCOUNT_URL`, and the link written on a person that already exists.

use std::time::Duration;

use serde_json::{json, Value};
use topics_server_core::rusqlite::{params, Connection, Result};

use crate::db::{self, text};

const TIMEOUT: Duration = Duration::from_secs(10);

/// `leggiAccountUrl`: unset or not a web address means "not configured".
pub fn service_url(raw: Option<&str>) -> Option<String> {
    let url = url::Url::parse(super::trim(raw.unwrap_or(""))).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    let path = url.path();
    Some(format!("{}{}", url.origin().ascii_serialization(), path.strip_suffix('/').unwrap_or(path)))
}

/// `normalizzaEmail`.
pub fn email(raw: &str) -> Option<String> {
    let v = super::trim(raw).to_lowercase();
    if !(3..=254).contains(&v.encode_utf16().count()) || v.chars().any(crate::js::is_space) {
        return None;
    }
    let (local, domain) = v.split_once('@')?;
    let dotted = domain.char_indices().any(|(i, c)| c == '.' && i > 0 && i + 1 < domain.len());
    (!local.is_empty() && !domain.contains('@') && dotted).then_some(v)
}

#[derive(Debug, Clone, PartialEq)]
pub struct Identity {
    pub account_id: String,
    pub email: String,
    pub display_name: Option<String>,
}

/// One call. A refusal is a code of `shared/account.ts`, never a 5xx.
async fn call(client: &reqwest::Client, base: Option<&str>, path: &str, mut body: Value, installation: &str, refused: &'static str) -> std::result::Result<Value, &'static str> {
    let base = base.ok_or("not_configured")?;
    body["installationId"] = installation.into();
    let response = client
        .post(format!("{base}{path}"))
        .header("content-type", "application/json")
        .body(body.to_string())
        .timeout(TIMEOUT)
        .send()
        .await
        .map_err(|_| "service_unreachable")?;
    let status = response.status();
    if !status.is_success() {
        return Err(match status.as_u16() {
            429 => "rate_limited",
            500.. => "service_unreachable",
            _ => refused,
        });
    }
    let bytes = response.bytes().await.map_err(|_| "bad_response")?;
    serde_json::from_slice::<Value>(&bytes).ok().filter(|v| v.is_object() || v.is_array()).ok_or("bad_response")
}

/// "Send me a code": when it expires, if the service says.
pub async fn request_code(client: &reqwest::Client, base: Option<&str>, installation: &str, address: &str) -> std::result::Result<Value, &'static str> {
    let body = call(client, base, "/v1/account/code", json!({ "email": address }), installation, "service_refused").await?;
    Ok(body.get("expiresAt").filter(|v| v.is_number()).cloned().unwrap_or(Value::Null))
}

pub async fn verify_code(client: &reqwest::Client, base: Option<&str>, installation: &str, address: &str, code: &str) -> std::result::Result<Identity, &'static str> {
    let body = call(client, base, "/v1/account/verify", json!({ "email": address, "code": code }), installation, "bad_code").await?;
    let field = |key: &str| body.get(key).and_then(Value::as_str).map(super::trim).filter(|s| !s.is_empty()).map(str::to_string);
    let account_id = field("accountId").ok_or("bad_response")?;
    let email = body.get("email").and_then(Value::as_str).and_then(email).or_else(|| email(address)).ok_or("bad_response")?;
    Ok(Identity { account_id, email, display_name: field("displayName") })
}

/// `collegaAccount`: onto the acting person or nobody; never a new person.
pub fn link(db: &Connection, identity: &Identity, acting: Option<&str>, now: i64) -> std::result::Result<String, &'static str> {
    let run = || -> Result<std::result::Result<String, &'static str>> {
        let Some(acting) = acting.filter(|a| !a.is_empty()) else { return Ok(Err("no_person")) };
        let Some(io) = db::first(db, "SELECT id, remote_id, revoked_at FROM people WHERE id = ?", [acting])? else { return Ok(Err("no_person")) };
        if !io[2].is_null() {
            return Ok(Err("no_person"));
        }
        let id = text(&io[0]).to_string();
        for (column, value) in [("remote_id", &identity.account_id), ("lower(email)", &identity.email)] {
            let other = db::first(db, &format!("SELECT id, revoked_at FROM people WHERE {column} = ?"), [value])?;
            if let Some(other) = other.filter(|o| text(&o[0]) != id) {
                return Ok(Err(if other[1].is_null() { "belongs_to_other_person" } else { "person_revoked" }));
            }
        }
        if !text(&io[1]).is_empty() && text(&io[1]) != identity.account_id {
            return Ok(Err("already_linked_other"));
        }
        let name = identity.display_name.as_deref().unwrap_or("");
        db.execute(
            "UPDATE people SET remote_id = ?1, email = ?2,
                    display_name = CASE WHEN ?3 <> '' AND (display_name IS NULL OR display_name = '') THEN ?3 ELSE display_name END,
                    rev = rev + 1, updated_at = ?4, synced_at = ?4
              WHERE id = ?5",
            params![identity.account_id, identity.email, name, now, id],
        )?;
        Ok(Ok(id))
    };
    run().unwrap_or(Err("unavailable"))
}

/// Unlinking is local: it works without the service.
pub fn unlink(db: &Connection, person: Option<&str>, now: i64) -> std::result::Result<(), &'static str> {
    let Some(person) = person.filter(|p| !p.is_empty()) else { return Err("no_person") };
    let run = || -> Result<std::result::Result<(), &'static str>> {
        let row = db::first(db, "SELECT remote_id, revoked_at FROM people WHERE id = ?", [person])?;
        let Some(row) = row.filter(|r| r[1].is_null()) else { return Ok(Err("no_person")) };
        if !text(&row[0]).is_empty() {
            db.execute("UPDATE people SET remote_id = NULL, synced_at = NULL, rev = rev + 1, updated_at = ? WHERE id = ?", params![now, person])?;
        }
        Ok(Ok(()))
    };
    run().unwrap_or(Err("unavailable"))
}

/// The person a request acts for.
pub fn acting_person(db: &Connection, device_id: Option<&str>) -> Option<String> {
    db::acting_person_id(db, device_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses_are_read_as_bun_reads_them() {
        assert_eq!(service_url(Some(" https://accounts.example.com/base/ ")).as_deref(), Some("https://accounts.example.com/base"));
        assert_eq!((service_url(Some("file:///x")), service_url(None)), (None, None));
        assert_eq!(email(" A@Example.COM ").as_deref(), Some("a@example.com"));
        for bad in ["a@b", "a b@c.de", "@c.de", "a@b@c.de", "a@.d", "ab"] {
            assert_eq!(email(bad), None, "{bad}");
        }
    }
}
