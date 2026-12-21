//! The person's signing key (card 023cba88, v2 of the signature).
//!
//! The web client signs every write to the data server with an Ed25519 key that
//! lives HERE, in the system keychain, and never reaches the page or the
//! server: the server keeps the public half only (`server/lib/person-signature.ts`).
//! An agent running as the same user can add the interface header to a curl, but
//! it cannot ask the keychain for this item without the app: that is the line
//! between "a header anyone can write" and "a gesture of the person".
//!
//! What is signed (v2): `v2\nMETHOD\npath+query\nsha256(body)\nts_ms\nnonce`.
//! The body hash binds the signature to the exact bytes sent, the nonce makes
//! it single use (the server remembers it for the 60 s window).
//!
//! Where the key lives:
//! - macOS: the Secure Enclave (card b08e24b5, `person_key_se.rs`): a P-256 key
//!   whose every signature asks for Touch ID or the Mac password, so a process of
//!   the same user cannot sign. The page registers the PUBLIC half with the
//!   server over HTTP; replacing it needs the old key's signature or a code on
//!   the owner's verified channel. The Keychain code below is not used there.
//! - Elsewhere: the system keychain, then a 0600 file in the app data dir when
//!   no keychain answers. The client enrols the public key over HTTP.
//!
//! The key is generated on first use and kept in memory afterwards.

#![cfg_attr(target_os = "macos", allow(dead_code))]

use std::sync::Mutex;

use base64::{engine::general_purpose::STANDARD, Engine as _};
use ed25519_dalek::{Signer, SigningKey};
use rand::{rngs::OsRng, RngCore};
use serde::Serialize;

const KEYCHAIN_SERVICE: &str = "io.armonia.topics";
const PRIVATE_ACCOUNT: &str = "person-signing-key";
const PUBLIC_ACCOUNT: &str = "person-public-key";
#[cfg(not(target_os = "macos"))]
const KEY_FILE: &str = "person-signing-key";

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Account {
    Private,
    Public,
}

/// What a store answers to a read: the three outcomes must stay apart, because
/// "nothing there" lets us create the item and "cannot ask" must not.
#[derive(Debug, PartialEq, Eq)]
enum Read {
    Found(String),
    Missing,
    Failed,
}

/// Where the two secrets live. The real one is the keychain; tests inject memory.
trait SecretStore {
    fn read(&self, account: Account) -> Read;
    fn write(&self, account: Account, value: &str) -> Result<(), String>;
    /// True when THIS app publishes the public key (macOS keychain); false when
    /// the client enrols it over HTTP.
    fn publishes_public_key(&self) -> bool;
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum KeyState {
    Ok,
    Missing,
    Mismatch,
    KeychainError,
}

impl KeyState {
    fn name(self) -> &'static str {
        match self {
            KeyState::Ok => "ok",
            KeyState::Missing => "missing",
            KeyState::Mismatch => "mismatch",
            KeyState::KeychainError => "keychain_error",
        }
    }

    /// A short line for the alarm, in English: the client words it for the person.
    fn remedy(self) -> Option<&'static str> {
        match self {
            KeyState::Ok => None,
            KeyState::Missing => Some(
                "The signing key is gone from the keychain while the server still trusts an older one. Replace it to sign again.",
            ),
            KeyState::Mismatch => Some(
                "The key the server trusts is not this app's key. Replace it only if you changed it on purpose.",
            ),
            KeyState::KeychainError => Some(
                "The keychain did not answer, so writes are sent unsigned. Allow access to the Topics item in Keychain Access, then retry.",
            ),
        }
    }
}

/// What `person_key_status` returns to the page.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonKeyStatus {
    state: &'static str,
    remedy: Option<&'static str>,
    /// True when this app publishes the public key itself (macOS keychain), so
    /// the page must NOT enrol it over HTTP.
    managed: bool,
}

/// The outcome of opening the keys: the private key when there is one, and the verdict.
struct Session {
    key: Option<SigningKey>,
    state: KeyState,
    managed: bool,
}

impl Session {
    fn status(&self) -> PersonKeyStatus {
        PersonKeyStatus { state: self.state.name(), remedy: self.state.remedy(), managed: self.managed }
    }
}

fn decode_secret(encoded: &str) -> Option<SigningKey> {
    let bytes = STANDARD.decode(encoded.trim()).ok()?;
    let secret: [u8; 32] = bytes.try_into().ok()?;
    Some(SigningKey::from_bytes(&secret))
}

fn encode_secret(key: &SigningKey) -> String {
    STANDARD.encode(key.to_bytes())
}

fn encode_public(key: &SigningKey) -> String {
    STANDARD.encode(key.verifying_key().to_bytes())
}

/// The exact bytes the server verifies (v2).
pub(crate) fn signed_payload(method: &str, path: &str, body_hash: &str, ts_ms: u128, nonce: &str) -> String {
    format!("v2\n{}\n{}\n{}\n{}\n{}", method.to_uppercase(), path, body_hash, ts_ms, nonce)
}

/// `"{ts_ms}.{nonce}.{base64 signature}"`, the header value the server expects.
fn sign_request(key: &SigningKey, method: &str, path: &str, body_hash: &str, ts_ms: u128, nonce: &str) -> String {
    let signature = key.sign(signed_payload(method, path, body_hash, ts_ms, nonce).as_bytes());
    format!("{}.{}.{}", ts_ms, nonce, STANDARD.encode(signature.to_bytes()))
}

/// 16 random bytes as 32 lower-case hex characters.
pub(crate) fn new_nonce() -> String {
    let mut bytes = [0u8; 16];
    OsRng.fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// The line the Touch ID prompt shows (macOS): what the person is about to sign, from the page.
/// Control characters go, the length is capped at `PROMPT_REASON_MAX` characters, and an empty
/// reason falls back to a generic one. The page never puts a secret in it (method and pathname only).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) const PROMPT_REASON_MAX: usize = 80;
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn prompt_reason(raw: Option<&str>) -> String {
    let clean: String = raw.unwrap_or("").chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    let clean = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    if clean.is_empty() {
        return "Topics: confirm an action".to_string();
    }
    clean.chars().take(PROMPT_REASON_MAX).collect()
}

/// The bytes a key replacement signs: `enroll\n<new key>\n<ts>\n<nonce>`, nonce 32 lower-case hex.
pub(crate) fn enroll_payload(public_key: &str, ts_ms: u64, nonce: &str) -> Result<String, String> {
    if nonce.len() != 32 || !nonce.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
        return Err("nonce must be 32 lower-case hex characters".to_string());
    }
    Ok(format!("enroll\n{}\n{}\n{}", public_key.trim(), ts_ms, nonce))
}

/// A body hash the page computed: 64 hex characters, normalised to lower case.
pub(crate) fn clean_body_hash(raw: &str) -> Result<String, String> {
    let hash = raw.trim().to_ascii_lowercase();
    if hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        Ok(hash)
    } else {
        Err("body hash must be 64 hex characters".to_string())
    }
}

/// Reads the private key, creating it only when the store says nothing is there.
/// An unreadable or undecodable item is not ours to overwrite.
fn load_or_create(store: &dyn SecretStore, create: bool) -> Result<Option<SigningKey>, ()> {
    match store.read(Account::Private) {
        Read::Found(secret) => decode_secret(&secret).map(Some).ok_or(()),
        Read::Failed => Err(()),
        Read::Missing if !create => Ok(None),
        Read::Missing => {
            let key = SigningKey::generate(&mut OsRng);
            store.write(Account::Private, &encode_secret(&key)).map_err(|_| ())?;
            Ok(Some(key))
        }
    }
}

/// Opens the keys and judges them. On the platforms where the app publishes its
/// public key, a registered key that is not ours is a "mismatch" and stays put.
fn open(store: &dyn SecretStore) -> Session {
    let managed = store.publishes_public_key();
    let failed = || Session { key: None, state: KeyState::KeychainError, managed };
    if !store.publishes_public_key() {
        return match load_or_create(store, true) {
            Ok(Some(key)) => Session { key: Some(key), state: KeyState::Ok, managed },
            _ => failed(),
        };
    }
    let registered = store.read(Account::Public);
    if registered == Read::Failed {
        return failed();
    }
    // A private key that is gone while a public one is registered is not
    // regenerated here: the new key would not match, and replacing the trusted
    // key is the person's gesture, not ours.
    let create = registered == Read::Missing;
    let key = match load_or_create(store, create) {
        Ok(Some(key)) => key,
        Ok(None) => return Session { key: None, state: KeyState::Missing, managed },
        Err(()) => return failed(),
    };
    let own = encode_public(&key);
    match registered {
        Read::Found(theirs) if theirs.trim() == own => Session { key: Some(key), state: KeyState::Ok, managed },
        Read::Found(_) => Session { key: Some(key), state: KeyState::Mismatch, managed },
        _ => match store.write(Account::Public, &own) {
            Ok(()) => Session { key: Some(key), state: KeyState::Ok, managed },
            Err(_) => Session { key: Some(key), state: KeyState::KeychainError, managed },
        },
    }
}

/// The explicit gesture: make sure a private key exists and register ITS public half.
fn replace(store: &dyn SecretStore) -> Session {
    let managed = store.publishes_public_key();
    let key = match load_or_create(store, true) {
        Ok(Some(key)) => key,
        _ => return Session { key: None, state: KeyState::KeychainError, managed },
    };
    if store.publishes_public_key() && store.write(Account::Public, &encode_public(&key)).is_err() {
        return Session { key: Some(key), state: KeyState::KeychainError, managed };
    }
    Session { key: Some(key), state: KeyState::Ok, managed }
}

/// The session of this run. A failure stays cached: only `retry` opens it again.
fn current<'a>(slot: &'a mut Option<Session>, store: &dyn SecretStore, retry: bool) -> &'a Session {
    if retry || slot.is_none() {
        *slot = Some(open(store));
    }
    slot.as_ref().expect("session opened above")
}

fn sign_with(
    slot: &mut Option<Session>,
    store: &dyn SecretStore,
    method: &str,
    path: &str,
    body_hash: &str,
) -> Result<String, String> {
    let body_hash = clean_body_hash(body_hash)?;
    let session = current(slot, store, false);
    let key = match (&session.key, session.state) {
        (Some(key), KeyState::Ok) => key,
        (_, state) => return Err(format!("no usable signing key ({})", state.name())),
    };
    let ts_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis();
    Ok(sign_request(key, method, path, &body_hash, ts_ms, &new_nonce()))
}

// ---- the real stores ----

#[cfg(target_os = "macos")]
struct SystemStore;

#[cfg(target_os = "macos")]
impl SecretStore for SystemStore {
    fn read(&self, account: Account) -> Read {
        match keyring::Entry::new(KEYCHAIN_SERVICE, account_name(account)).and_then(|e| e.get_password()) {
            Ok(value) => Read::Found(value),
            Err(keyring::Error::NoEntry) => Read::Missing,
            Err(_) => Read::Failed,
        }
    }
    fn write(&self, account: Account, value: &str) -> Result<(), String> {
        keyring::Entry::new(KEYCHAIN_SERVICE, account_name(account))
            .and_then(|e| e.set_password(value))
            .map_err(|e| e.to_string())
    }
    fn publishes_public_key(&self) -> bool {
        true
    }
}

/// Keychain first, a 0600 file in the app data dir when no keychain answers.
#[cfg(not(target_os = "macos"))]
struct SystemStore {
    file: Option<std::path::PathBuf>,
}

#[cfg(not(target_os = "macos"))]
impl SecretStore for SystemStore {
    fn read(&self, account: Account) -> Read {
        let from_file = || match self.file.as_ref().and_then(|p| std::fs::read_to_string(p).ok()) {
            Some(secret) => Read::Found(secret),
            None => Read::Missing,
        };
        match keyring::Entry::new(KEYCHAIN_SERVICE, account_name(account)).and_then(|e| e.get_password()) {
            Ok(value) => Read::Found(value),
            Err(keyring::Error::NoEntry) => from_file(),
            // No keychain to rely on: the file is the store, and it can hold nothing yet.
            Err(_) => from_file(),
        }
    }
    fn write(&self, account: Account, value: &str) -> Result<(), String> {
        if keyring::Entry::new(KEYCHAIN_SERVICE, account_name(account))
            .and_then(|e| e.set_password(value))
            .is_ok()
        {
            return Ok(());
        }
        let path = self.file.as_ref().ok_or_else(|| "no keychain and no data dir for the signing key".to_string())?;
        write_key_file(path, value).map_err(|e| format!("cannot store the signing key: {e}"))
    }
    fn publishes_public_key(&self) -> bool {
        false
    }
}

fn account_name(account: Account) -> &'static str {
    match account {
        Account::Private => PRIVATE_ACCOUNT,
        Account::Public => PUBLIC_ACCOUNT,
    }
}

/// Writes the secret readable by the owner only (0600 where the platform has modes).
#[cfg(not(target_os = "macos"))]
fn write_key_file(path: &std::path::Path, value: &str) -> std::io::Result<()> {
    use std::io::Write;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)?.write_all(value.as_bytes())
}

#[cfg(target_os = "macos")]
fn system_store(_app: &tauri::AppHandle) -> SystemStore {
    SystemStore
}

#[cfg(not(target_os = "macos"))]
fn system_store(app: &tauri::AppHandle) -> SystemStore {
    use tauri::Manager;
    let file = app.path().app_data_dir().ok().and_then(|dir| {
        std::fs::create_dir_all(&dir).ok()?;
        Some(dir.join(KEY_FILE))
    });
    SystemStore { file }
}

/// The loaded session: read once per run, a failure included.
static SESSION: Mutex<Option<Session>> = Mutex::new(None);

fn with_session<T>(f: impl FnOnce(&mut Option<Session>) -> T) -> Result<T, String> {
    let mut slot = SESSION.lock().map_err(|_| "signing key lock poisoned".to_string())?;
    Ok(f(&mut slot))
}

/// What the page is told about the Secure Enclave key: present or not.
#[cfg(target_os = "macos")]
pub(crate) fn secure_enclave_status(present: bool) -> PersonKeyStatus {
    let state = if present { KeyState::Ok } else { KeyState::Missing };
    PersonKeyStatus { state: state.name(), remedy: state.remedy(), managed: false }
}

/// Opens the keys at launch, off the main thread. On macOS nothing to do: the Secure
/// Enclave key is created on the person's explicit request, never at launch.
pub fn warm_up(app: tauri::AppHandle) {
    #[cfg(target_os = "macos")]
    let _ = app;
    #[cfg(not(target_os = "macos"))]
    std::thread::spawn(move || {
        let store = system_store(&app);
        let _ = with_session(|slot| {
            current(slot, &store, false);
        });
    });
}

/// The raw bytes of the PUBLIC key, base64 (32 for Ed25519, 64 for the Secure Enclave P-256 key).
/// On macOS the key is created here when there is none: that is the person's choice to enrol.
#[cfg(target_os = "macos")]
#[tauri::command(async)]
pub fn person_public_key(app: tauri::AppHandle) -> Result<String, String> {
    crate::person_key_se::public_key(&app, true)
}

#[cfg(not(target_os = "macos"))]
#[tauri::command(async)]
pub fn person_public_key(app: tauri::AppHandle) -> Result<String, String> {
    let store = system_store(&app);
    with_session(|slot| {
        current(slot, &store, false)
            .key
            .as_ref()
            .map(encode_public)
            .ok_or_else(|| "no signing key".to_string())
    })?
}

/// Signs a request: `"{ts_ms}.{nonce}.{base64 signature}"` over the v2 payload.
/// `path` is pathname+search, `body_hash` the sha256 hex of the body bytes, `reason` the line the
/// Touch ID prompt shows (macOS; ignored elsewhere, where no prompt is shown).
#[cfg(target_os = "macos")]
#[tauri::command(async)]
pub fn person_sign(app: tauri::AppHandle, method: String, path: String, body_hash: String, reason: Option<String>) -> Result<String, String> {
    crate::person_key_se::sign_request(&app, &method, &path, &body_hash, &prompt_reason(reason.as_deref()))
}

#[cfg(not(target_os = "macos"))]
#[tauri::command(async)]
pub fn person_sign(app: tauri::AppHandle, method: String, path: String, body_hash: String, reason: Option<String>) -> Result<String, String> {
    let _ = reason;
    let store = system_store(&app);
    with_session(|slot| sign_with(slot, &store, &method, &path, &body_hash))?
}

/// Signs `enroll\n<new key>\n<ts>\n<nonce>` with the current key and returns the base64 signature:
/// the proof that the person, not an agent, replaces the key. The page picks `ts` and `nonce` and
/// sends `<ts>.<nonce>.<signature>` as `replaceSignature`.
#[tauri::command(async)]
pub fn person_sign_enroll(app: tauri::AppHandle, public_key: String, ts: u64, nonce: String, reason: Option<String>) -> Result<String, String> {
    let payload = enroll_payload(&public_key, ts, &nonce)?;
    #[cfg(target_os = "macos")]
    return crate::person_key_se::sign_raw(&app, payload.as_bytes(), &prompt_reason(reason.as_deref()));
    #[cfg(not(target_os = "macos"))]
    {
        let _ = reason;
        let store = system_store(&app);
        with_session(|slot| {
            let session = current(slot, &store, false);
            let key = session.key.as_ref().ok_or_else(|| "no signing key".to_string())?;
            Ok(STANDARD.encode(key.sign(payload.as_bytes()).to_bytes()))
        })?
    }
}

/// The verdict on the key, for the alarm. `retry` opens the keychain again (off macOS).
#[cfg(target_os = "macos")]
#[tauri::command(async)]
pub fn person_key_status(app: tauri::AppHandle, retry: Option<bool>) -> Result<PersonKeyStatus, String> {
    let _ = retry;
    Ok(secure_enclave_status(crate::person_key_se::exists(&app)?))
}

#[cfg(not(target_os = "macos"))]
#[tauri::command(async)]
pub fn person_key_status(app: tauri::AppHandle, retry: Option<bool>) -> Result<PersonKeyStatus, String> {
    let store = system_store(&app);
    with_session(|slot| current(slot, &store, retry.unwrap_or(false)).status())
}

/// The person's explicit choice to trust THIS app's key (the alarm button). On macOS it makes the
/// Secure Enclave key when there is none; the page then registers it with the server.
#[cfg(target_os = "macos")]
#[tauri::command(async)]
pub fn person_key_replace(app: tauri::AppHandle) -> Result<PersonKeyStatus, String> {
    crate::person_key_se::public_key(&app, true)?;
    Ok(secure_enclave_status(true))
}

#[cfg(not(target_os = "macos"))]
#[tauri::command(async)]
pub fn person_key_replace(app: tauri::AppHandle) -> Result<PersonKeyStatus, String> {
    let store = system_store(&app);
    with_session(|slot| {
        let session = replace(&store);
        let status = session.status();
        *slot = Some(session);
        status
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signature, Verifier};
    use std::cell::{Cell, RefCell};
    use std::collections::HashMap;

    const EMPTY_BODY: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

    /// A store in memory: no real keychain is touched.
    struct MemStore {
        items: RefCell<HashMap<&'static str, String>>,
        publishes: bool,
        /// Every read and write fails, like a keychain the person denied.
        denied: Cell<bool>,
        reads: Cell<u32>,
    }

    impl MemStore {
        fn new(publishes: bool) -> Self {
            MemStore { items: RefCell::new(HashMap::new()), publishes, denied: Cell::new(false), reads: Cell::new(0) }
        }
    }

    impl SecretStore for MemStore {
        fn read(&self, account: Account) -> Read {
            self.reads.set(self.reads.get() + 1);
            if self.denied.get() {
                return Read::Failed;
            }
            match self.items.borrow().get(account_name(account)) {
                Some(v) => Read::Found(v.clone()),
                None => Read::Missing,
            }
        }
        fn write(&self, account: Account, value: &str) -> Result<(), String> {
            if self.denied.get() {
                return Err("denied".to_string());
            }
            self.items.borrow_mut().insert(account_name(account), value.to_string());
            Ok(())
        }
        fn publishes_public_key(&self) -> bool {
            self.publishes
        }
    }

    #[test]
    fn payload_is_v2_with_upper_case_method_body_hash_and_nonce() {
        assert_eq!(
            signed_payload("post", "/api/x?a=1", EMPTY_BODY, 42, "ab"),
            format!("v2\nPOST\n/api/x?a=1\n{EMPTY_BODY}\n42\nab")
        );
    }

    #[test]
    fn header_verifies_and_binds_method_path_body_and_nonce() {
        let key = SigningKey::generate(&mut OsRng);
        let nonce = "0123456789abcdef0123456789abcdef";
        let header = sign_request(&key, "put", "/api/a", EMPTY_BODY, 1700000000000, nonce);
        let parts: Vec<&str> = header.split('.').collect();
        assert_eq!(parts.len(), 3);
        assert_eq!(parts[0], "1700000000000");
        assert_eq!(parts[1], nonce);
        let signature = Signature::from_slice(&STANDARD.decode(parts[2]).unwrap()).unwrap();
        let verifying = key.verifying_key();
        let good = signed_payload("PUT", "/api/a", EMPTY_BODY, 1700000000000, nonce);
        assert!(verifying.verify(good.as_bytes(), &signature).is_ok());
        let other_body = "0".repeat(64);
        for bad in [
            signed_payload("PUT", "/api/b", EMPTY_BODY, 1700000000000, nonce),
            signed_payload("PUT", "/api/a", &other_body, 1700000000000, nonce),
            signed_payload("PUT", "/api/a", EMPTY_BODY, 1700000000000, "ff"),
            signed_payload("POST", "/api/a", EMPTY_BODY, 1700000000000, nonce),
        ] {
            assert!(verifying.verify(bad.as_bytes(), &signature).is_err());
        }
    }

    #[test]
    fn nonce_is_32_hex_chars_and_does_not_repeat() {
        let (a, b) = (new_nonce(), new_nonce());
        assert_eq!(a.len(), 32);
        assert!(a.bytes().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
        assert_ne!(a, b);
    }

    #[test]
    fn enroll_payload_carries_key_ts_and_a_lower_hex_nonce() {
        let nonce = "0123456789abcdef0123456789abcdef";
        assert_eq!(enroll_payload(" k== ", 42, nonce).unwrap(), format!("enroll\nk==\n42\n{nonce}"));
        assert!(enroll_payload("k", 42, "ABCDEF0123456789ABCDEF0123456789").is_err());
        assert!(enroll_payload("k", 42, "ab").is_err());
    }

    #[test]
    fn prompt_reason_is_one_clean_line_of_at_most_80_characters() {
        assert_eq!(prompt_reason(Some("Topics: approve POST\n/api/x")), "Topics: approve POST /api/x");
        assert_eq!(prompt_reason(None), "Topics: confirm an action");
        assert_eq!(prompt_reason(Some("  \t ")), "Topics: confirm an action");
        assert_eq!(prompt_reason(Some(&"\u{e8}".repeat(200))).chars().count(), PROMPT_REASON_MAX);
    }

    #[test]
    fn body_hash_must_be_64_hex_and_is_lower_cased() {
        assert_eq!(clean_body_hash(&EMPTY_BODY.to_uppercase()).unwrap(), EMPTY_BODY);
        assert!(clean_body_hash("abc").is_err());
        assert!(clean_body_hash(&"z".repeat(64)).is_err());
    }

    #[test]
    fn secret_round_trips_through_its_stored_form() {
        let key = SigningKey::generate(&mut OsRng);
        let back = decode_secret(&encode_secret(&key)).expect("decodes");
        assert_eq!(back.to_bytes(), key.to_bytes());
        assert!(decode_secret("not base64 !!").is_none());
        assert!(decode_secret(&STANDARD.encode([1u8; 5])).is_none());
    }

    #[test]
    fn first_launch_creates_the_key_and_publishes_its_public_half() {
        let store = MemStore::new(true);
        let session = open(&store);
        assert_eq!(session.state, KeyState::Ok);
        let key = session.key.expect("key");
        assert_eq!(store.items.borrow().get(PUBLIC_ACCOUNT).unwrap(), &encode_public(&key));
        // The next launch finds the same key and leaves the registration alone.
        let again = open(&store);
        assert_eq!(again.state, KeyState::Ok);
        assert_eq!(again.key.unwrap().to_bytes(), key.to_bytes());
    }

    #[test]
    fn a_different_registered_key_is_a_mismatch_and_is_not_overwritten() {
        let store = MemStore::new(true);
        // Our private key exists; another public key was registered by someone else.
        store.write(Account::Private, &encode_secret(&SigningKey::generate(&mut OsRng))).unwrap();
        let other = SigningKey::generate(&mut OsRng);
        store.write(Account::Public, &encode_public(&other)).unwrap();
        let session = open(&store);
        assert_eq!(session.state, KeyState::Mismatch);
        assert_eq!(store.items.borrow().get(PUBLIC_ACCOUNT).unwrap(), &encode_public(&other));
        // Signing is refused while the key is not trusted.
        let mut slot = Some(session);
        assert!(sign_with(&mut slot, &store, "POST", "/api/x", EMPTY_BODY).is_err());
    }

    #[test]
    fn replace_registers_our_key_after_a_mismatch() {
        let store = MemStore::new(true);
        // Our private key exists; another public key was registered by someone else.
        store.write(Account::Private, &encode_secret(&SigningKey::generate(&mut OsRng))).unwrap();
        let other = SigningKey::generate(&mut OsRng);
        store.write(Account::Public, &encode_public(&other)).unwrap();
        assert_eq!(open(&store).state, KeyState::Mismatch);
        let session = replace(&store);
        assert_eq!(session.state, KeyState::Ok);
        let own = encode_public(session.key.as_ref().unwrap());
        assert_eq!(store.items.borrow().get(PUBLIC_ACCOUNT).unwrap(), &own);
        assert_eq!(open(&store).state, KeyState::Ok);
    }

    #[test]
    fn private_key_gone_with_a_registered_public_one_is_missing_not_regenerated() {
        let store = MemStore::new(true);
        let old = SigningKey::generate(&mut OsRng);
        store.write(Account::Public, &encode_public(&old)).unwrap();
        let session = open(&store);
        assert_eq!(session.state, KeyState::Missing);
        assert!(session.key.is_none());
        assert!(store.items.borrow().get(PRIVATE_ACCOUNT).is_none());
        // The gesture makes a new key and trusts it.
        assert_eq!(replace(&store).state, KeyState::Ok);
        assert!(store.items.borrow().get(PRIVATE_ACCOUNT).is_some());
    }

    #[test]
    fn a_denied_keychain_is_an_error_with_no_key_and_is_not_retried() {
        let store = MemStore::new(true);
        store.denied.set(true);
        let mut slot = None;
        assert!(sign_with(&mut slot, &store, "POST", "/api/x", EMPTY_BODY).is_err());
        let reads_after_first = store.reads.get();
        assert!(reads_after_first > 0);
        assert_eq!(slot.as_ref().unwrap().state, KeyState::KeychainError);
        // More requests and more status reads do not touch the keychain again.
        for _ in 0..5 {
            assert!(sign_with(&mut slot, &store, "POST", "/api/x", EMPTY_BODY).is_err());
            assert_eq!(current(&mut slot, &store, false).state, KeyState::KeychainError);
        }
        assert_eq!(store.reads.get(), reads_after_first);
        // An explicit retry asks again, and succeeds once access is back.
        store.denied.set(false);
        assert_eq!(current(&mut slot, &store, true).state, KeyState::Ok);
        assert!(sign_with(&mut slot, &store, "POST", "/api/x", EMPTY_BODY).is_ok());
    }

    #[test]
    fn an_unreadable_private_item_is_never_overwritten() {
        let store = MemStore::new(true);
        store.write(Account::Private, "garbage").unwrap();
        assert_eq!(open(&store).state, KeyState::KeychainError);
        assert_eq!(store.items.borrow().get(PRIVATE_ACCOUNT).unwrap(), "garbage");
    }

    #[test]
    fn where_the_client_enrols_the_key_the_public_account_is_never_written() {
        let store = MemStore::new(false);
        let session = open(&store);
        assert_eq!(session.state, KeyState::Ok);
        assert!(store.items.borrow().get(PUBLIC_ACCOUNT).is_none());
    }

    #[test]
    fn a_signed_request_carries_ts_nonce_and_a_signature_the_public_key_verifies() {
        let store = MemStore::new(true);
        let mut slot = None;
        let header = sign_with(&mut slot, &store, "patch", "/api/t?x=1", &EMPTY_BODY.to_uppercase()).unwrap();
        let parts: Vec<&str> = header.split('.').collect();
        assert_eq!(parts.len(), 3);
        let ts: u128 = parts[0].parse().unwrap();
        let signature = Signature::from_slice(&STANDARD.decode(parts[2]).unwrap()).unwrap();
        let payload = signed_payload("PATCH", "/api/t?x=1", EMPTY_BODY, ts, parts[1]);
        let key = slot.unwrap().key.unwrap();
        assert!(key.verifying_key().verify(payload.as_bytes(), &signature).is_ok());
    }
}
