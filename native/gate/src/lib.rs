//! The access gate: host, origin, identity, guest, screen and node, decided as
//! `server/routes/access-gate.ts` decides them. No network, and no database
//! write: what Bun writes as a side effect of the decision comes back in
//! [`Effects`], for the host to hand to Bun, which stays the one writer.
//!
//! The two are held together by `tests/gate-table/table.json`, run on both.

mod http;
mod js;
mod origin;
mod scope;
mod store;

pub use http::{pathname_of, Headers};
pub use origin::{is_origin_gated_path, parse_allowed_origins};
pub use rusqlite;
pub use store::{has_grant, open_read_only, project_id_for_path, Delegated, Principal, SubjectKind};

use rusqlite::Connection;

const SESSION_TTL_MS: i64 = 400 * 24 * 60 * 60 * 1000;
const LAST_SEEN_GRAIN_MS: i64 = 3_600_000;
const SESSION_COOKIE: &str = "topics_device";

pub struct Request<'a> {
    pub method: &'a str,
    /// From [`pathname_of`], never the raw request target.
    pub pathname: &'a str,
    pub headers: &'a Headers,
    /// The address of the peer of the connection.
    pub peer_ip: Option<&'a str>,
    /// Came in through the tunnel listener: never local, whatever the peer says.
    pub via_tunnel: bool,
}

pub struct Config {
    /// `TOPICS_AUTH_OFF=1`.
    pub auth_off: bool,
    pub allowed_origins: Vec<String>,
    /// The token of `daemon-state.json`.
    pub daemon_token: Option<String>,
    pub now_ms: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Owner,
    Guest,
}

/// The principals of a paired device, as the socket upgrade stamps them.
#[derive(Debug, Clone)]
pub struct PrincipalSnapshot {
    pub principals: Vec<Principal>,
    pub confined: bool,
    pub rev: i64,
}

/// Who was accepted; what a router behind the gate is told about the caller.
#[derive(Debug, Clone)]
pub struct Accepted {
    pub role: Role,
    pub device_id: Option<String>,
    pub principal: Option<PrincipalSnapshot>,
    pub delegated: Option<Delegated>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Effects {
    /// `devices.last_seen_at` of this device is due: Bun writes it, or sessions expire under use.
    pub touch_last_seen: Option<String>,
    /// This credential is a node's from now on: Bun records it BEFORE the request
    /// goes on, or the next request of the same device is an owner's again.
    pub mark_node: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Refusal {
    pub status: u16,
    pub code: &'static str,
    pub error: &'static str,
}

impl Refusal {
    pub fn body(&self) -> String {
        serde_json::json!({ "error": self.error, "code": self.code }).to_string()
    }
}

#[derive(Debug, Default)]
pub struct Outcome {
    pub refusal: Option<Refusal>,
    /// `Access-Control-Allow-Origin` (with `Vary: Origin`) of a refusal.
    pub cors_origin: Option<String>,
    pub identity: Option<Accepted>,
    pub effects: Effects,
}

/// The gate could not decide. The host answers 500 and forwards nothing.
#[derive(Debug)]
pub enum GateError {
    Database(rusqlite::Error),
    /// A percent escape of a resource id that does not decode.
    MalformedPath,
}

impl From<rusqlite::Error> for GateError {
    fn from(error: rusqlite::Error) -> Self {
        GateError::Database(error)
    }
}

impl std::fmt::Display for GateError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            GateError::Database(error) => write!(f, "gate: {error}"),
            GateError::MalformedPath => f.write_str("gate: malformed path"),
        }
    }
}

impl std::error::Error for GateError {}

pub fn read_session_cookie(header: Option<&str>) -> Option<&str> {
    for part in header?.split(';') {
        let Some((name, value)) = part.split_once('=') else {
            continue;
        };
        if js::trim(name) != SESSION_COOKIE {
            continue;
        }
        return Some(js::trim(value)).filter(|v| !v.is_empty());
    }
    None
}

/// The header without its `Bearer ` prefix; a header without one is taken whole.
fn bearer_token(header: Option<&str>) -> Option<&str> {
    let value = header?;
    if let Some(prefix) = value.get(..6).filter(|p| p.eq_ignore_ascii_case("bearer")) {
        let rest = &value[prefix.len()..];
        let token = rest.trim_start_matches(js::is_space);
        if token.len() < rest.len() {
            return Some(token);
        }
    }
    Some(value)
}

/// Constant time over the length of the expected token.
fn tokens_match(a: Option<&str>, b: Option<&str>) -> bool {
    match (a, b) {
        (Some(a), Some(b)) if !a.is_empty() && a.len() == b.len() => {
            std::hint::black_box(
                a.bytes()
                    .zip(b.bytes())
                    .fold(0u8, |acc, (x, y)| acc | (x ^ y)),
            ) == 0
        }
        _ => false,
    }
}

const fn refuse(status: u16, code: &'static str, error: &'static str) -> Refusal {
    Refusal {
        status,
        code,
        error,
    }
}

/// The identity axis: fills `outcome.identity` and `outcome.effects`, and returns the refusal.
fn identify(
    db: &Connection,
    config: &Config,
    request: &Request,
    outcome: &mut Outcome,
) -> Result<Option<Refusal>, GateError> {
    let Request {
        method,
        pathname,
        headers,
        peer_ip,
        via_tunnel,
    } = *request;
    let loopback = !via_tunnel && origin::is_loopback_address(peer_ip);
    if loopback {
        outcome.identity = Some(Accepted {
            role: Role::Owner,
            device_id: None,
            principal: None,
            delegated: None,
        });
        return Ok(None);
    }
    let token = read_session_cookie(headers.get("cookie"));
    if let Some(delegated) = store::resolve_delegated(
        db,
        token,
        headers.get("x-topics-delegated-capability"),
        config.now_ms,
    ) {
        outcome.identity = Some(Accepted {
            role: Role::Guest,
            device_id: None,
            principal: None,
            delegated: Some(delegated),
        });
        if !scope::is_delegated_allowed(pathname, method) {
            return Ok(Some(refuse(
                403,
                "delegated_scope",
                "delegated credential scope",
            )));
        }
        return guest_refusal(db, pathname, method, None);
    }
    let io = store::resolve_identity(db, token)?;
    let device = match (&io.device, token) {
        (Some(device), Some(_)) => device,
        _ => {
            if tokens_match(
                bearer_token(headers.get("authorization")),
                config.daemon_token.as_deref(),
            ) {
                outcome.identity = Some(Accepted {
                    role: Role::Owner,
                    device_id: None,
                    principal: None,
                    delegated: None,
                });
                return Ok(None);
            }
            return Ok(Some(refuse(401, "device_not_paired", "device not paired")));
        }
    };
    if device.revoked {
        return Ok(Some(refuse(401, "device_revoked", "device revoked")));
    }
    if config.now_ms - device.last_seen_at.unwrap_or(device.created_at) > SESSION_TTL_MS {
        return Ok(Some(refuse(401, "session_expired", "session expired")));
    }
    if config.now_ms - device.last_seen_at.unwrap_or(0) > LAST_SEEN_GRAIN_MS {
        outcome.effects.touch_last_seen = Some(device.id.clone());
    }
    let role = if io.confined {
        Role::Guest
    } else {
        Role::Owner
    };
    outcome.identity = Some(Accepted {
        role,
        device_id: Some(device.id.clone()),
        principal: Some(PrincipalSnapshot {
            principals: io.principals.clone(),
            confined: io.confined,
            rev: io.rev,
        }),
        delegated: None,
    });
    // A screen is decided before the guest rules, which would open far more than a monitor needs.
    if io.screen {
        let refusal = refuse(403, "screen_scope", "screen device");
        return Ok((!scope::is_screen_allowed(pathname, method)).then_some(refusal));
    }
    let mut node = io.node;
    // Owners only: for a guest the node scope is wider than its own.
    if !node && !io.confined && scope::should_learn_node(pathname, headers.get("user-agent")) {
        outcome.effects.mark_node = Some(device.id.clone());
        node = true;
    }
    // Owners only, whatever marked it: a guest keeps the guest rules.
    if node && !io.confined {
        let refusal = refuse(403, "node_scope", "node credential");
        return Ok((!scope::is_node_allowed(pathname, method)).then_some(refusal));
    }
    if role == Role::Guest {
        return guest_refusal(db, pathname, method, Some(&io.principals));
    }
    Ok(None)
}

/// A guest is confined here: the road, then the verb, then the room.
fn guest_refusal(
    db: &Connection,
    pathname: &str,
    method: &str,
    principals: Option<&[Principal]>,
) -> Result<Option<Refusal>, GateError> {
    if !scope::is_guest_allowed_path(pathname) {
        return Ok(Some(refuse(
            403,
            "guest_forbidden",
            "non disponibile per un ospite",
        )));
    }
    if !scope::is_guest_allowed_method(pathname, method) {
        return Ok(Some(refuse(403, "guest_read_only", "sola lettura")));
    }
    // A delegated credential names no resource: its routes carry none of the ids below.
    let Some(principals) = principals else {
        return Ok(None);
    };
    let id_after = |prefix: &str| {
        pathname
            .strip_prefix(prefix)
            .map(|rest| rest.split('/').next().unwrap_or(""))
            .filter(|id| !id.is_empty())
    };
    let not_shared = refuse(403, "not_shared", "non condiviso");
    let decode = |s: &str| js::decode_uri_component(s).ok_or(GateError::MalformedPath);

    if let Some(id) = id_after("/api/tasks/") {
        if !store::has_grant(db, principals, "task", &decode(id)?)? {
            return Ok(Some(not_shared));
        }
    }
    if let Some(id) = id_after("/api/topics/").or_else(|| id_after("/api/messages/")) {
        if !store::has_grant(db, principals, "topic", &decode(id)?)? {
            return Ok(Some(not_shared));
        }
    }
    // `/media/` is open as a road, not as content: only the preview of a granted task.
    if let Some(file) = pathname.strip_prefix("/media") {
        if file.starts_with('/')
            && !store::holds_grant_on_task_preview(db, principals, &decode(file)?)?
        {
            return Ok(Some(refuse(
                403,
                "guest_forbidden",
                "anteprima non condivisa",
            )));
        }
    }
    Ok(None)
}

/// The one decision in front of `/api`, `/ws`, `/preview`, `/media` and `/uploads`.
pub fn decide(db: &Connection, config: &Config, request: &Request) -> Result<Outcome, GateError> {
    let mut outcome = Outcome::default();
    let Request {
        method,
        pathname,
        headers,
        via_tunnel,
        ..
    } = *request;
    // A preflight is answered further on; a path outside the gate is public.
    if method == "OPTIONS" || !origin::is_origin_gated_path(pathname) {
        return Ok(outcome);
    }
    let identity_refusal = if scope::is_identity_exempt_path(pathname, method) {
        None
    } else {
        identify(db, config, request, &mut outcome)?
    };
    // `identity` is what was accepted: a refusal for scope keeps it, as in Bun.
    if config.auth_off {
        return Ok(outcome);
    }

    let origin_header = headers.get("origin");
    let host = headers.get("host");
    let writes = matches!(method, "POST" | "PUT" | "PATCH" | "DELETE")
        || origin::is_websocket_path(pathname);
    let foreign = |o: &str| {
        !o.is_empty()
            && !origin::is_same_site(o, host)
            && !(via_tunnel && config.allowed_origins.iter().any(|a| a == o))
    };
    outcome.refusal = if !origin::is_allowed_host(host, &config.allowed_origins) {
        Some(refuse(403, "host_not_allowed", "host not allowed"))
    } else if writes && origin_header.is_some_and(foreign) {
        Some(refuse(403, "forbidden", "cross-site origin blocked"))
    } else {
        identity_refusal
    };
    if outcome.refusal.is_some() {
        outcome.cors_origin = origin_header
            .filter(|o| origin::is_desktop_shell_origin(o))
            .map(str::to_string);
    }
    Ok(outcome)
}
