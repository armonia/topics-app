//! `shared/relay-crypto.ts`: the content of the relay envelopes.
//!
//! AES-GCM from RustCrypto; the key length decides the variant, as
//! `crypto.subtle.importKey("raw", …)` does (16, 24 or 32 bytes). The IV is
//! generated here and no caller can pass one.

use aes::cipher::consts::U12;
use aes::Aes192;
use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes128Gcm, Aes256Gcm, AesGcm, Nonce};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;

use crate::server::outbound_gate::random_bytes;
use crate::shared::relay_http::{decode_utf8, js_number, utf16_len};

/// Envelope format version.
pub const BUSTA_V: u32 = 1;

const IV_BYTES: usize = 12;
const KEY_BYTES: usize = 32;

/// `aB64u`: base64url without padding.
pub fn a_b64u(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

fn sextet(c: u8) -> Option<u32> {
    Some(match c {
        b'A'..=b'Z' => c - b'A',
        b'a'..=b'z' => c - b'a' + 26,
        b'0'..=b'9' => c - b'0' + 52,
        b'+' | b'-' => 62,
        b'/' | b'_' => 63,
        _ => return None,
    } as u32)
}

fn pack(sextets: &[u32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(sextets.len() * 3 / 4);
    let (mut bits, mut have) = (0u32, 0u32);
    for &s in sextets {
        bits = ((bits << 6) | s) & 0x00ff_ffff;
        have += 6;
        if have >= 8 {
            have -= 8;
            out.push((bits >> have) as u8);
        }
    }
    out
}

/// `atob` (the forgiving-base64 decoder of the web), `None` where it throws.
pub fn atob(input: &str) -> Option<Vec<u8>> {
    let mut data: Vec<u8> = input.bytes().filter(|b| !matches!(b, b'\t' | b'\n' | 0x0c | b'\r' | b' ')).collect();
    if data.len().is_multiple_of(4) {
        for _ in 0..2 {
            if data.last() == Some(&b'=') {
                data.pop();
            }
        }
    }
    if data.len() % 4 == 1 {
        return None;
    }
    let sextets: Option<Vec<u32>> = data.iter().map(|&c| if c == b'-' || c == b'_' { None } else { sextet(c) }).collect();
    Some(pack(&sextets?))
}

/// `Buffer.from(text, "base64")` as Bun does it: both alphabets, everything
/// else skipped, the first `=` ends the text. Bun reads the low byte of each
/// UTF-16 unit, so `\u{141}` counts as `A`; kept as it is.
pub fn node_base64(input: &str) -> Vec<u8> {
    let sextets: Vec<u32> = input
        .encode_utf16()
        .map(|unit| unit as u8)
        .take_while(|&b| b != b'=')
        .filter_map(sextet)
        .collect();
    pack(&sextets)
}

/// `daB64u`: `None` where it throws.
pub fn da_b64u(input: &str) -> Option<Vec<u8>> {
    let mut text = input.replace('-', "+").replace('_', "/");
    let pad = (4 - (utf16_len(&text) % 4)) % 4;
    text.extend(std::iter::repeat_n('=', pad));
    atob(&text)
}

/// `nuovaChiave`. `None` only when the system has no randomness.
pub fn nuova_chiave() -> Option<String> {
    Some(a_b64u(&random_bytes::<KEY_BYTES>()?))
}

enum Cipher {
    Aes128(Box<Aes128Gcm>),
    Aes192(Box<AesGcm<Aes192, U12>>),
    Aes256(Box<Aes256Gcm>),
}

fn import(key: &str) -> Option<Cipher> {
    let raw = da_b64u(key)?;
    Some(match raw.len() {
        16 => Cipher::Aes128(Box::new(Aes128Gcm::new_from_slice(&raw).ok()?)),
        24 => Cipher::Aes192(Box::new(AesGcm::<Aes192, U12>::new_from_slice(&raw).ok()?)),
        32 => Cipher::Aes256(Box::new(Aes256Gcm::new_from_slice(&raw).ok()?)),
        _ => return None,
    })
}

/// `sigilla`. `None` where Bun rejects (a key that is not a key).
pub fn sigilla(key: &str, text: &str) -> Option<String> {
    let cipher = import(key)?;
    let iv = random_bytes::<IV_BYTES>()?;
    let nonce = Nonce::from_slice(&iv);
    let sealed = match &cipher {
        Cipher::Aes128(c) => c.encrypt(nonce, text.as_bytes()),
        Cipher::Aes192(c) => c.encrypt(nonce, text.as_bytes()),
        Cipher::Aes256(c) => c.encrypt(nonce, text.as_bytes()),
    }
    .ok()?;
    Some(format!("{BUSTA_V}.{}.{}", a_b64u(&iv), a_b64u(&sealed)))
}

/// `apri`: one `None` for every way of failing.
pub fn apri(key: &str, envelope: &str) -> Option<String> {
    let parts: Vec<&str> = envelope.split('.').collect();
    let [version, iv, sealed] = parts.as_slice() else { return None };
    if js_number(version) != f64::from(BUSTA_V) {
        return None;
    }
    let iv = da_b64u(iv)?;
    if iv.len() != IV_BYTES {
        return None;
    }
    let cipher = import(key)?;
    let sealed = da_b64u(sealed)?;
    let nonce = Nonce::from_slice(&iv);
    let clear = match &cipher {
        Cipher::Aes128(c) => c.decrypt(nonce, sealed.as_slice()),
        Cipher::Aes192(c) => c.decrypt(nonce, sealed.as_slice()),
        Cipher::Aes256(c) => c.decrypt(nonce, sealed.as_slice()),
    }
    .ok()?;
    Some(decode_utf8(&clear))
}

/// `componiLink`: the key goes in the fragment, which the browser never sends.
/// `None` for a base that is not a URL (Bun throws).
pub fn componi_link(base: &str, relay_id: &str, share_ref: &str, key: &str) -> Option<String> {
    let mut link = url::Url::parse(base).ok()?;
    let path = url::quirks::pathname(&link);
    let path = format!(
        "{}/g/{}/{}",
        path.strip_suffix('/').unwrap_or(path),
        encode_uri_component(relay_id),
        encode_uri_component(share_ref)
    );
    url::quirks::set_pathname(&mut link, &path);
    url::quirks::set_hash(&mut link, key);
    url::quirks::set_search(&mut link, "");
    Some(link.to_string())
}

/// `encodeURIComponent` (a Rust string has no lone surrogate, so it never throws).
pub fn encode_uri_component(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}
