//! `lib/licenza.ts`: what this installation is allowed, verified offline.
//! Every failure ends on the full free plan.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use serde_json::{json, Value};

use super::js;

pub const FREE_SEATS: f64 = 1.0;
pub const MAX_SEATS: f64 = 10_000.0;
/// The keys built into the product. Public by nature.
pub const BUILT_IN_KEYS: [&str; 1] = ["armonia-1:XWT2wKbBJFU4oscPKowJuH_sRq6DbTpGh4pCW3c8D-M"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reason {
    NoToken,
    NoVerificationKey,
    Malformed,
    BadSignature,
    OtherInstallation,
    Expired,
    Valid,
}

impl Reason {
    pub fn as_str(self) -> &'static str {
        match self {
            Reason::NoToken => "no_token",
            Reason::NoVerificationKey => "no_verification_key",
            Reason::Malformed => "malformed",
            Reason::BadSignature => "bad_signature",
            Reason::OtherInstallation => "other_installation",
            Reason::Expired => "expired",
            Reason::Valid => "valid",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Entitlement {
    pub team: bool,
    pub seats: f64,
    pub remote_access: bool,
    /// ms epoch; `None` on the free plan.
    pub expires_at: Option<f64>,
    pub reason: Reason,
    pub installation_id: String,
}

/// A JSON number written as JavaScript writes it: no `.0` on an integer.
fn number(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 9.007e15 {
        json!(n as i64)
    } else {
        json!(n)
    }
}

impl Entitlement {
    pub fn free(installation_id: &str, reason: Reason) -> Self {
        Self { team: false, seats: FREE_SEATS, remote_access: false, expires_at: None, reason, installation_id: installation_id.into() }
    }

    /// `sulFilo`: the one shape routes answer with.
    pub fn on_the_wire(&self) -> Value {
        json!({
            "plan": if self.team { "team" } else { "free" },
            "seats": number(self.seats),
            "remoteAccess": self.remote_access,
            "expiresAt": self.expires_at.map(number),
            "reason": self.reason.as_str(),
            "installationId": self.installation_id,
        })
    }
}

/// What a licence has a say on. A closed list.
#[derive(Debug, Clone, Copy)]
pub enum Request {
    LocalUse,
    LanAccess,
    RemoteAccess,
    AddPersonToGroup { live_members: f64 },
}

pub fn allowed(e: &Entitlement, request: Request) -> Value {
    match request {
        Request::LocalUse | Request::LanAccess => json!({ "ok": true }),
        Request::RemoteAccess if e.remote_access => json!({ "ok": true }),
        Request::RemoteAccess => json!({ "ok": false, "codice": "plan_required" }),
        Request::AddPersonToGroup { live_members } => {
            let members = live_members.floor().max(0.0);
            if members >= e.seats {
                json!({ "ok": false, "codice": "no_seats_left", "posti": number(e.seats), "membri": number(members) })
            } else {
                json!({ "ok": true })
            }
        }
    }
}

pub fn granted_base_url<'a>(base_url: Option<&'a str>, e: &Entitlement) -> Option<&'a str> {
    base_url.filter(|_| e.remote_access)
}

#[derive(Clone)]
pub struct PublicKey {
    pub kid: String,
    key: Option<VerifyingKey>,
}

/// `kid:base64` entries, built in plus `TOPICS_LICENSE_PUBKEYS`; what cannot be read is skipped.
pub fn load_keys(env: &HashMap<String, String>, built_in: &[&str]) -> Vec<PublicKey> {
    let extra = env.get("TOPICS_LICENSE_PUBKEYS").map(String::as_str).unwrap_or("");
    built_in
        .iter()
        .copied()
        .chain(extra.split(','))
        .filter_map(|line| {
            let line = js::trim(line);
            let (kid, b64) = line.split_once(':').unwrap_or(("", line));
            let raw: [u8; 32] = js::base64_lenient(js::trim(b64)).try_into().ok()?;
            // Node accepts any 32 bytes as a key; one that is not a point verifies nothing.
            // A point of small order verifies a fixed signature over anything: nothing either.
            Some(PublicKey { kid: js::trim(kid).into(), key: VerifyingKey::from_bytes(&raw).ok().filter(|k| !k.is_weak()) })
        })
        .collect()
}

/// The payload the service signs.
#[derive(Debug, Clone)]
pub struct Payload {
    pub installation_id: String,
    pub seats: f64,
    pub expires_at: f64,
    pub kid: Option<String>,
}

fn valid_node_label(label: &str) -> bool {
    let bytes = label.as_bytes();
    bytes.first().is_some_and(u8::is_ascii_alphanumeric) && bytes.len() <= 64 && bytes.iter().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(b))
}

fn read_payload(bytes: &[u8]) -> Option<Payload> {
    let value: Value = serde_json::from_str(&String::from_utf8_lossy(bytes)).ok()?;
    if value["v"].as_f64() != Some(1.0) || value["plan"].as_str() != Some("team") {
        return None;
    }
    if let Some(node) = value.get("node") {
        if !node.as_str().is_some_and(valid_node_label) {
            return None;
        }
    }
    Some(Payload {
        installation_id: value["iid"].as_str().filter(|s| !s.is_empty())?.to_string(),
        seats: value["seats"].as_f64()?,
        expires_at: value["exp"].as_f64()?,
        kid: value["kid"].as_str().map(str::to_string),
    })
}

/// Everything that depends on the signature and the machine, not on the clock.
fn verify_payload(token: &str, keys: &[PublicKey], installation_id: &str) -> Result<Payload, Reason> {
    let token = js::trim(token);
    if token.is_empty() {
        return Err(Reason::NoToken);
    }
    let parts: Vec<&str> = token.split('.').collect();
    let [body, signature] = parts.as_slice() else { return Err(Reason::Malformed) };
    if !js::is_base64url(body) || !js::is_base64url(signature) {
        return Err(Reason::Malformed);
    }
    let signature = Signature::from_slice(&js::base64_lenient(signature)).map_err(|_| Reason::Malformed)?;
    let payload = read_payload(&js::base64_lenient(body)).ok_or(Reason::Malformed)?;
    if keys.is_empty() {
        return Err(Reason::NoVerificationKey);
    }
    // The `kid` orders the attempts, it decides nothing: every key is tried.
    if !keys.iter().filter_map(|k| k.key.as_ref()).any(|k| k.verify(body.as_bytes(), &signature).is_ok()) {
        return Err(Reason::BadSignature);
    }
    if payload.installation_id != installation_id {
        return Err(Reason::OtherInstallation);
    }
    Ok(payload)
}

fn from_payload(payload: &Payload, installation_id: &str, now_ms: f64) -> Entitlement {
    if payload.expires_at <= now_ms {
        return Entitlement::free(installation_id, Reason::Expired);
    }
    Entitlement {
        team: true,
        seats: payload.seats.floor().clamp(FREE_SEATS, MAX_SEATS),
        remote_access: true,
        expires_at: Some(payload.expires_at),
        reason: Reason::Valid,
        installation_id: installation_id.into(),
    }
}

/// `verificaGettone`: never fails.
pub fn verify_token(token: &str, keys: &[PublicKey], installation_id: &str, now_ms: f64) -> Entitlement {
    match verify_payload(token, keys, installation_id) {
        Ok(payload) => from_payload(&payload, installation_id, now_ms),
        Err(reason) => Entitlement::free(installation_id, reason),
    }
}

/// Next to the installation id, so it survives a database restore.
pub fn token_path(state_dir: &Path) -> PathBuf {
    state_dir.join("license-token")
}

/// The variable first, then the file; `None` is the normal case.
pub fn read_raw_token(env: &HashMap<String, String>, state_dir: &Path) -> Option<String> {
    let from_env = js::trim(env.get("TOPICS_LICENSE_TOKEN").map(String::as_str).unwrap_or(""));
    if !from_env.is_empty() {
        return Some(from_env.into());
    }
    let bytes = fs::read(token_path(state_dir)).ok()?;
    Some(js::trim(&String::from_utf8_lossy(&bytes)).to_string()).filter(|v| !v.is_empty())
}

fn write_private(path: &Path, text: &str) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    // Private from the start: a write that stops here leaves nothing open to others.
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    std::io::Write::write_all(&mut options.open(path)?, text.as_bytes())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    }
    Ok(())
}

#[derive(Default)]
struct Cache {
    read: bool,
    raw: Option<String>,
    payload: Option<Payload>,
    reason: Option<Reason>,
    /// A valid token the disk refused: it holds for the life of this process.
    memory_only: Option<String>,
}

/// The service: the signature is checked again only when the token changes, the
/// expiry on every call.
pub struct LicenseService {
    state_dir: PathBuf,
    env: HashMap<String, String>,
    installation_id: String,
    keys: Vec<PublicKey>,
    cache: Mutex<Cache>,
}

impl LicenseService {
    pub fn new(state_dir: PathBuf, env: HashMap<String, String>, installation_id: String) -> Self {
        let keys = load_keys(&env, &BUILT_IN_KEYS);
        Self { state_dir, env, installation_id, keys, cache: Mutex::default() }
    }

    fn lock(&self) -> MutexGuard<'_, Cache> {
        self.cache.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn state_locked(&self, cache: &mut Cache, now_ms: f64) -> Entitlement {
        let raw = read_raw_token(&self.env, &self.state_dir).or_else(|| cache.memory_only.clone());
        if !cache.read || raw != cache.raw {
            cache.read = true;
            (cache.payload, cache.reason) = match raw.as_deref().map(|t| verify_payload(t, &self.keys, &self.installation_id)) {
                None => (None, Some(Reason::NoToken)),
                Some(Err(reason)) => (None, Some(reason)),
                Some(Ok(payload)) => (Some(payload), Some(Reason::Valid)),
            };
            cache.raw = raw;
        }
        match &cache.payload {
            Some(payload) => from_payload(payload, &self.installation_id, now_ms),
            None => Entitlement::free(&self.installation_id, cache.reason.unwrap_or(Reason::NoToken)),
        }
    }

    pub fn state(&self, now_ms: f64) -> Entitlement {
        self.state_locked(&mut self.lock(), now_ms)
    }

    /// Installs a token only if it is valid on this machine now.
    pub fn install(&self, token: &str, now_ms: f64) -> Entitlement {
        let token = js::trim(token);
        let payload = match verify_payload(token, &self.keys, &self.installation_id) {
            Ok(payload) => payload,
            Err(reason) => return Entitlement::free(&self.installation_id, reason),
        };
        let e = from_payload(&payload, &self.installation_id, now_ms);
        if e.reason != Reason::Valid {
            return e;
        }
        let mut cache = self.lock();
        if write_private(&token_path(&self.state_dir), &format!("{token}\n")).is_err() {
            *cache = Cache { read: true, raw: Some(token.into()), payload: Some(payload), reason: Some(Reason::Valid), memory_only: Some(token.into()) };
            return e;
        }
        cache.memory_only = None;
        cache.read = false;
        self.state_locked(&mut cache, now_ms)
    }

    pub fn remove(&self, now_ms: f64) -> Entitlement {
        let _ = fs::remove_file(token_path(&self.state_dir));
        let mut cache = self.lock();
        *cache = Cache::default();
        self.state_locked(&mut cache, now_ms)
    }
}

/// Switches one thing (the relay) on and off following the licence, on transitions only.
#[derive(Default)]
pub struct LicenseSwitch {
    on: bool,
}

impl LicenseSwitch {
    pub fn is_on(&self) -> bool {
        self.on
    }

    pub fn reconcile(&mut self, available: bool, state: impl FnOnce() -> Entitlement, request: Request, start: impl FnOnce(), stop: impl FnOnce()) {
        let wanted = available && allowed(&state(), request)["ok"] == true;
        if wanted == self.on {
            return;
        }
        self.on = wanted;
        if wanted {
            start();
        } else {
            stop();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The beat of the relay client: it acts when the licence changes, not at
    /// every look.
    #[test]
    fn the_switch_starts_and_stops_only_when_the_licence_changes() {
        let licence = |remote_access| Entitlement { team: false, seats: 1.0, remote_access, expires_at: None, reason: Reason::Valid, installation_id: "i".into() };
        let mut switch = LicenseSwitch::default();
        let mut calls = Vec::new();
        for (available, remote) in [(true, false), (true, true), (true, true), (true, false), (false, true)] {
            let (mut started, mut stopped) = (false, false);
            switch.reconcile(available, || licence(remote), Request::RemoteAccess, || started = true, || stopped = true);
            calls.push((started, stopped));
        }
        assert_eq!(calls, [(false, false), (true, false), (false, false), (false, true), (false, false)]);
    }

    #[test]
    fn a_broken_token_leaves_the_machine_free_and_usable() {
        let e = verify_token("junk", &load_keys(&HashMap::new(), &BUILT_IN_KEYS), "i", 0.0);
        assert_eq!((e.team, e.reason), (false, Reason::Malformed));
        assert_eq!(allowed(&e, Request::LocalUse)["ok"], true);
        assert_eq!(allowed(&e, Request::LanAccess)["ok"], true);
    }

    #[test]
    fn the_switch_acts_on_transitions_only() {
        let team = Entitlement { team: true, remote_access: true, reason: Reason::Valid, ..Entitlement::free("i", Reason::Valid) };
        let mut switch = LicenseSwitch::default();
        let mut log = Vec::new();
        for (available, e) in [(true, team.clone()), (true, team.clone()), (false, team.clone()), (true, team)] {
            let (mut started, mut stopped) = (false, false);
            switch.reconcile(available, || e, Request::RemoteAccess, || started = true, || stopped = true);
            log.push((started, stopped));
        }
        assert_eq!(log, [(true, false), (false, false), (false, true), (true, false)]);
    }
}
