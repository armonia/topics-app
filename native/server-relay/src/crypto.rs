//! `shared/relay-crypto.ts`: the envelopes of a share link, sealed between the
//! machine and the browser of the guest.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_128_GCM, AES_256_GCM};
use ring::rand::{SecureRandom, SystemRandom};
use url::Url;

use crate::js;

pub const ENVELOPE_VERSION: u8 = 1;
const IV_BYTES: usize = 12;

pub fn to_b64u(b: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(b)
}

/// `daB64u`: as lenient as `atob` (both alphabets, white space, padding).
pub fn from_b64u(s: &str) -> Option<Vec<u8>> {
    let mapped = s.replace('-', "+").replace('_', "/");
    let padding = (4 - js::length(&mapped) % 4) % 4;
    let mut t: String = mapped.chars().filter(|c| !matches!(c, '\t' | '\n' | '\u{c}' | '\r' | ' ')).collect();
    t.extend(std::iter::repeat_n('=', padding));
    if t.len().is_multiple_of(4) {
        for _ in 0..2 {
            if t.ends_with('=') {
                t.pop();
            }
        }
    }
    if t.len() % 4 == 1 {
        return None;
    }
    let config = base64::engine::GeneralPurposeConfig::new()
        .with_decode_allow_trailing_bits(true)
        .with_decode_padding_mode(base64::engine::DecodePaddingMode::RequireNone);
    let engine = base64::engine::GeneralPurpose::new(&base64::alphabet::STANDARD, config);
    engine.decode(t).ok()
}

/// `nuovaChiave`: a new key for the fragment of a link.
pub fn new_key() -> Result<String, ring::error::Unspecified> {
    let mut b = [0u8; 32];
    SystemRandom::new().fill(&mut b)?;
    Ok(to_b64u(&b))
}

fn key(k: &str) -> Option<LessSafeKey> {
    let raw = from_b64u(k)?;
    // Bun parity: WebCrypto picks the AES size from the key length. The machine
    // only mints 256 bit keys; 192 bit ones are not supported by `ring`.
    let algorithm = match raw.len() {
        16 => &AES_128_GCM,
        32 => &AES_256_GCM,
        _ => return None,
    };
    UnboundKey::new(algorithm, &raw).ok().map(LessSafeKey::new)
}

/// `sigilla`: `1.<iv>.<ciphertext and tag>`. The IV is never a parameter.
pub fn seal(k: &str, text: &str) -> Option<String> {
    let key = key(k)?;
    let mut iv = [0u8; IV_BYTES];
    SystemRandom::new().fill(&mut iv).ok()?;
    let mut data = text.as_bytes().to_vec();
    key.seal_in_place_append_tag(Nonce::assume_unique_for_key(iv), Aad::empty(), &mut data).ok()?;
    Some(format!("{ENVELOPE_VERSION}.{}.{}", to_b64u(&iv), to_b64u(&data)))
}

/// `Number(s) === 1`, for the version field.
fn is_number_one(s: &str) -> bool {
    let t = js::trim(s);
    for (prefix, radix) in [("0x", 16), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)] {
        if let Some(rest) = t.strip_prefix(prefix) {
            return !rest.starts_with(['+', '-']) && u128::from_str_radix(rest, radix) == Ok(1);
        }
    }
    t.bytes().all(|b| b.is_ascii_digit() || b"+-.eE".contains(&b)) && t.parse::<f64>() == Ok(1.0)
}

/// `apri`: the content, or `None` for every kind of failure alike.
pub fn open(k: &str, envelope: &str) -> Option<String> {
    let parts: Vec<&str> = envelope.split('.').collect();
    let [version, iv, data] = parts.as_slice() else { return None };
    if !is_number_one(version) {
        return None;
    }
    let iv: [u8; IV_BYTES] = from_b64u(iv)?.try_into().ok()?;
    let key = key(k)?;
    let mut data = from_b64u(data)?;
    let plain = key.open_in_place(Nonce::assume_unique_for_key(iv), Aad::empty(), &mut data).ok()?;
    let plain = plain.strip_prefix(b"\xef\xbb\xbf".as_slice()).unwrap_or(plain);
    Some(String::from_utf8_lossy(plain).into_owned())
}

/// `encodeURIComponent`.
fn encode_component(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// `componiLink`: the key goes in the fragment, which no server receives.
pub fn compose_link(base: &str, relay_id: &str, share_ref: &str, k: &str) -> Option<String> {
    let mut u = Url::parse(base).ok()?;
    let path = u.path();
    let path = format!(
        "{}/g/{}/{}",
        path.strip_suffix('/').unwrap_or(path),
        encode_component(relay_id),
        encode_component(share_ref)
    );
    u.set_path(&path);
    u.set_fragment((!k.is_empty()).then_some(k));
    u.set_query(None);
    Some(u.to_string())
}
