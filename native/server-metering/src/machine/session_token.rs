//! The token that proves a call comes from a session (`scripts/lib/bridge/session-token.ts`).
//! Same signing key file and same bytes as Bun, both ways.

use std::collections::HashMap;
use std::fmt::Write as _;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};

use super::util::{chmod, js_trim, lock, make_dirs, write_with_mode};

pub const SESSION_TOKEN_HEADER: &str = "X-Topics-Session-Token";
pub const SESSION_KEY_HEADER: &str = "X-Topics-Session-Key";

const SIGNING_KEY_FILE: &str = "session-signing.key";
const TOKEN_DIR: &str = "session-tokens";

static SIGNING_KEYS: LazyLock<Mutex<HashMap<PathBuf, [u8; 32]>>> = LazyLock::new(Mutex::default);

pub fn reset_session_signing_cache() {
    lock(&SIGNING_KEYS).clear();
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().fold(String::new(), |mut out, b| {
        let _ = write!(out, "{b:02x}");
        out
    })
}

/// 64 lowercase hex digits, or nothing.
fn unhex(text: &str) -> Option<[u8; 32]> {
    if text.len() != 64 || !text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return None;
    }
    let mut out = [0u8; 32];
    for (slot, pair) in out.iter_mut().zip(text.as_bytes().chunks(2)) {
        *slot = u8::from_str_radix(std::str::from_utf8(pair).ok()?, 16).ok()?;
    }
    Some(out)
}

fn read_trimmed(path: &Path) -> io::Result<String> {
    Ok(js_trim(&String::from_utf8_lossy(&fs::read(path)?)).to_string())
}

fn signing_key(home: &Path) -> io::Result<[u8; 32]> {
    if let Some(key) = lock(&SIGNING_KEYS).get(home) {
        return Ok(*key);
    }
    let path = home.join(SIGNING_KEY_FILE);
    let key = match read_trimmed(&path).ok().and_then(|text| unhex(&text)) {
        Some(key) => key,
        None => {
            make_dirs(home, 0o777)?;
            let mut fresh = [0u8; 32];
            getrandom::fill(&mut fresh).map_err(|e| io::Error::other(e.to_string()))?;
            let mut key = fresh;
            // Exclusive create: two processes starting at once agree on one key.
            if write_with_mode(&path, hex(&fresh).as_bytes(), 0o600, true).is_err() {
                match unhex(&read_trimmed(&path)?) {
                    Some(winner) => key = winner,
                    None => write_with_mode(&path, hex(&fresh).as_bytes(), 0o600, false)?,
                }
            }
            let _ = chmod(&path, 0o600);
            key
        }
    };
    lock(&SIGNING_KEYS).insert(home.to_path_buf(), key);
    Ok(key)
}

fn mac(home: &Path, session_key: &str) -> io::Result<Hmac<Sha256>> {
    let mut mac = Hmac::<Sha256>::new_from_slice(&signing_key(home)?).map_err(|e| io::Error::other(e.to_string()))?;
    mac.update(session_key.as_bytes());
    Ok(mac)
}

pub fn mint_session_token(home: &Path, session_key: &str) -> io::Result<String> {
    Ok(hex(&mac(home, session_key)?.finalize().into_bytes()))
}

pub fn session_token_path(home: &Path, session_key: &str) -> PathBuf {
    let name = hex(&Sha256::digest(session_key.as_bytes()));
    home.join(TOKEN_DIR).join(format!("{}.token", &name[..32]))
}

pub fn issue_session_token_file(home: &Path, session_key: &str) -> io::Result<()> {
    make_dirs(&home.join(TOKEN_DIR), 0o700)?;
    let path = session_token_path(home, session_key);
    write_with_mode(&path, mint_session_token(home, session_key)?.as_bytes(), 0o600, false)?;
    let _ = chmod(&path, 0o600);
    Ok(())
}

pub fn read_session_token(home: &Path, session_key: &str) -> Option<String> {
    read_trimmed(&session_token_path(home, session_key)).ok().filter(|token| unhex(token).is_some())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionProof {
    Valid,
    Invalid,
    Absent,
}

impl SessionProof {
    pub fn as_str(self) -> &'static str {
        match self {
            SessionProof::Valid => "valid",
            SessionProof::Invalid => "invalid",
            SessionProof::Absent => "absent",
        }
    }
}

/// `presented`: the value of [`SESSION_TOKEN_HEADER`], when the request has it.
pub fn session_proof(presented: Option<&str>, home: &Path, session_key: &str) -> io::Result<SessionProof> {
    let presented = js_trim(presented.unwrap_or("")).to_lowercase();
    if presented.is_empty() {
        return Ok(SessionProof::Absent);
    }
    let Some(bytes) = unhex(&presented) else { return Ok(SessionProof::Invalid) };
    // `verify_slice` compares in constant time.
    Ok(if mac(home, session_key)?.verify_slice(&bytes).is_ok() { SessionProof::Valid } else { SessionProof::Invalid })
}

/// `encodeURIComponent`.
fn encode_component(text: &str) -> String {
    text.bytes().fold(String::new(), |mut out, b| {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            let _ = write!(out, "%{b:02X}");
        }
        out
    })
}

/// `decodeURIComponent`; `None` where it throws.
fn decode_component(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let pair = bytes.get(i + 1..i + 3)?;
            if !pair.iter().all(u8::is_ascii_hexdigit) {
                return None;
            }
            out.push(u8::from_str_radix(std::str::from_utf8(pair).ok()?, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// The two headers a caller sends.
pub fn session_headers(token: &str, session_key: &str) -> [(&'static str, String); 2] {
    [(SESSION_TOKEN_HEADER, token.to_string()), (SESSION_KEY_HEADER, encode_component(session_key))]
}

/// `raw`: the value of [`SESSION_KEY_HEADER`], when the request has it.
pub fn claimed_session_key(raw: Option<&str>) -> Option<String> {
    let raw = js_trim(raw.unwrap_or(""));
    if raw.is_empty() {
        return None;
    }
    decode_component(raw)
}
