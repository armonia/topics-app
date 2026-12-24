//! `lib/secret-store.ts`: one "read a secret" interface over the macOS Keychain
//! and, everywhere else (Linux, Windows), an age-encrypted file.
//!
//! No value reaches a log, the database or an argv: it travels on stdin only.

use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine;
use serde_json::{Map, Value};

use super::{js, ports::AtomicWrite};

pub type SecretMap = Vec<(String, String)>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SecretError(pub String);

impl std::fmt::Display for SecretError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for SecretError {}

fn fail<T>(message: impl Into<String>) -> Result<T, SecretError> {
    Err(SecretError(message.into()))
}

pub trait SecretStore: Send + Sync {
    /// `None` for a name outside the allowlist or one never packed.
    fn read(&self, name: &str) -> Result<Option<String>, SecretError>;
    /// Names outside the allowlist are refused one by one; the rest still packs.
    fn pack(&self, entries: &[(String, String)]) -> Result<(), SecretError>;
    fn unpack(&self) -> Result<SecretMap, SecretError>;
}

pub fn has_control_character(text: &str) -> bool {
    text.chars().any(|c| matches!(c, '\0'..='\x1f' | '\x7f'))
}

/// The closed list of names an installation accepts.
#[derive(Debug, Clone, Default)]
pub struct Allowlist {
    pub names: Vec<String>,
}

impl Allowlist {
    pub fn new(names: impl IntoIterator<Item = String>) -> Self {
        let mut list: Vec<String> = Vec::new();
        for name in names {
            if !has_control_character(&name) && !list.contains(&name) {
                list.push(name);
            }
        }
        Self { names: list }
    }

    pub fn has(&self, name: &str) -> bool {
        self.names.iter().any(|n| n == name)
    }

    /// `allowed-secret-names.json` of the secrets folder; missing or malformed is empty.
    pub fn load(secrets_dir: &Path) -> Self {
        let parsed = fs::read(secrets_dir.join("allowed-secret-names.json")).ok().and_then(|b| serde_json::from_str::<Vec<String>>(&String::from_utf8_lossy(&b)).ok());
        Self::new(parsed.unwrap_or_default())
    }
}

pub struct CommandResult {
    pub status: i32,
    pub stdout: String,
}

/// Runs `security`; `stdin` carries the command of interactive mode.
pub type CommandRunner = Arc<dyn Fn(&str, &[String], Option<&str>) -> CommandResult + Send + Sync>;

/// Stdin written, stdout drained, killed at the deadline. `None` status: killed or never started.
fn run_piped(cmd: &str, args: &[String], stdin: Option<&str>, timeout: Duration) -> (Option<i32>, String) {
    let child = Command::new(cmd)
        .args(args)
        .stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn();
    let Ok(mut child) = child else { return (None, String::new()) };
    if let Some((mut pipe, text)) = child.stdin.take().zip(stdin.map(str::to_string)) {
        std::thread::spawn(move || pipe.write_all(text.as_bytes()));
    }
    let (send, out) = std::sync::mpsc::channel();
    if let Some(mut pipe) = child.stdout.take() {
        std::thread::spawn(move || {
            let mut all = Vec::new();
            let _ = pipe.read_to_end(&mut all);
            let _ = send.send(all);
        });
    }
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.code(),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(5)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    let bytes = out.recv_timeout(Duration::from_secs(1)).unwrap_or_default();
    (status, String::from_utf8_lossy(&bytes).into_owned())
}

pub fn system_command_runner() -> CommandRunner {
    Arc::new(|cmd, args, stdin| {
        let (status, stdout) = run_piped(cmd, args, stdin, Duration::from_secs(15));
        CommandResult { status: status.unwrap_or(1), stdout }
    })
}

const KEYCHAIN_SERVICE: &str = "topics-secrets";
const PAYLOAD_PREFIX: &str = "b64:";
const KEYCHAIN_NOT_FOUND_STATUS: i32 = 44;
/// `security -i` cuts a longer line, and `-U` would store a cut secret.
const MAX_COMMAND_LINE: usize = 3500;

pub struct KeychainStore {
    allowlist: Allowlist,
    runner: CommandRunner,
}

impl KeychainStore {
    pub fn new(allowlist: Allowlist, runner: CommandRunner) -> Self {
        Self { allowlist, runner }
    }

    fn find_raw(&self, name: &str) -> Option<String> {
        let args = ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", name, "-w"].map(str::to_string);
        let r = (self.runner)("security", &args, None);
        if r.status == 0 {
            return Some(r.stdout.strip_suffix('\n').unwrap_or(&r.stdout).to_string());
        }
        if r.status != KEYCHAIN_NOT_FOUND_STATUS {
            eprintln!("[secret-store] keychain read error for \"{name}\": exit {}", r.status);
        }
        None
    }

    fn read_value(&self, name: &str) -> Result<Option<String>, SecretError> {
        let Some(raw) = self.find_raw(name) else { return Ok(None) };
        let Some(encoded) = raw.strip_prefix(PAYLOAD_PREFIX) else {
            return fail(format!("secret \"{name}\" was not written by this store (missing payload prefix)"));
        };
        Ok(Some(String::from_utf8_lossy(&js::base64_lenient(encoded)).into_owned()))
    }

    fn add(&self, name: &str, value: &str) -> Result<i32, SecretError> {
        let payload = format!("{PAYLOAD_PREFIX}{}", base64::engine::general_purpose::STANDARD.encode(value));
        let quote = |v: &str| format!("\"{}\"", v.replace('\\', "\\\\").replace('"', "\\\""));
        let line = format!("add-generic-password -U -s {} -a {} -w {}\n", quote(KEYCHAIN_SERVICE), quote(name), quote(&payload));
        if line.len() > MAX_COMMAND_LINE {
            return fail(format!("secret \"{name}\" is too long for the Keychain backend: nothing was written"));
        }
        let r = (self.runner)("security", &["-i".to_string()], Some(&line));
        if r.status == 0 && self.find_raw(name).as_deref() != Some(payload.as_str()) {
            return fail(format!("keychain write for \"{name}\" did not read back identically"));
        }
        Ok(r.status)
    }
}

fn outside_allowlist(what: &str) {
    eprintln!("[secret-store] {what} a name outside the allowlist");
}

impl SecretStore for KeychainStore {
    fn read(&self, name: &str) -> Result<Option<String>, SecretError> {
        if !self.allowlist.has(name) {
            outside_allowlist("rejected");
            return Ok(None);
        }
        self.read_value(name)
    }

    fn pack(&self, entries: &[(String, String)]) -> Result<(), SecretError> {
        for (name, value) in entries {
            if !self.allowlist.has(name) {
                outside_allowlist("refused to pack");
                continue;
            }
            let status = self.add(name, value)?;
            if status != 0 {
                return fail(format!("keychain write failed for \"{name}\": exit {status}"));
            }
        }
        Ok(())
    }

    fn unpack(&self) -> Result<SecretMap, SecretError> {
        let mut out = Vec::new();
        for name in &self.allowlist.names {
            if let Some(value) = self.read_value(name)? {
                out.push((name.clone(), value));
            }
        }
        Ok(out)
    }
}

pub struct AgeResult {
    pub stdout: String,
    pub exit_code: Option<i32>,
}

/// Runs `age` / `age-keygen`; the private key travels on stdin.
pub type AgeRunner = Arc<dyn Fn(&[String], &str) -> AgeResult + Send + Sync>;

pub fn system_age_runner() -> AgeRunner {
    Arc::new(|argv, stdin| {
        let Some((cmd, args)) = argv.split_first() else { return AgeResult { stdout: String::new(), exit_code: None } };
        let (exit_code, stdout) = run_piped(cmd, args, Some(stdin), Duration::from_secs(30));
        AgeResult { stdout, exit_code }
    })
}

#[derive(Default)]
pub struct AgeOptions {
    pub allowlist: Allowlist,
    /// Key material already unlocked by the caller; wins over every other source.
    pub identity: Option<String>,
    /// Manual and development fallback; its permissions are checked.
    pub identity_path: Option<PathBuf>,
    /// `$CREDENTIALS_DIRECTORY`, when the service manager sets it.
    pub credentials_dir: Option<PathBuf>,
    pub secrets_path: PathBuf,
}

/// An identity readable by anyone but its owner is refused. On Windows Bun sees
/// 0666 (0444 read only) on every file, so this path is never accepted there.
fn read_identity_file(path: &Path, from_credentials_dir: bool) -> Result<String, SecretError> {
    let meta = fs::metadata(path).map_err(|e| SecretError(e.to_string()))?;
    #[cfg(unix)]
    let mode = {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o777
    };
    #[cfg(not(unix))]
    let mode = if meta.permissions().readonly() { 0o444u32 } else { 0o666u32 };
    let forbidden = if from_credentials_dir { 0o007 } else { 0o077 };
    if mode & forbidden != 0 {
        return fail(format!("refusing identity file \"{}\": readable by group or other (mode {mode:o})", path.display()));
    }
    fs::read(path).map(|b| String::from_utf8_lossy(&b).into_owned()).map_err(|e| SecretError(e.to_string()))
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|p| p.into_inner())
}

/// One lock per ciphertext file, whatever string named it.
fn path_lock(path: &Path) -> Arc<Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();
    let dir = path.parent().unwrap_or(Path::new("."));
    let dir = fs::canonicalize(dir).unwrap_or_else(|_| js::resolve(&std::env::current_dir().unwrap_or_default(), &dir.to_string_lossy()));
    let key = dir.join(path.file_name().unwrap_or_default());
    lock(LOCKS.get_or_init(Mutex::default)).entry(key).or_default().clone()
}

enum Decrypt {
    /// The file is there and did not decrypt: reads answer empty, `pack` stops.
    Failed(String),
    Other(SecretError),
}

/// `age-keygen` writes this comment above the key.
fn commented_recipient(identity: &str) -> Option<&str> {
    identity.split('\n').find_map(|line| {
        let rest = line.strip_prefix("# public key:")?;
        let token = rest.split_whitespace().next()?;
        (token.starts_with("age1") && token.len() > 4).then_some(token)
    })
}

pub struct AgeStore {
    opts: AgeOptions,
    run: AgeRunner,
    files: Arc<dyn AtomicWrite>,
    identity: OnceLock<Option<String>>,
    cached: Mutex<Option<Map<String, Value>>>,
}

impl AgeStore {
    pub fn new(opts: AgeOptions, run: AgeRunner, files: Arc<dyn AtomicWrite>) -> Self {
        Self { opts, run, files, identity: OnceLock::new(), cached: Mutex::default() }
    }

    fn identity(&self) -> Result<Option<&str>, SecretError> {
        if let Some(known) = self.identity.get() {
            return Ok(known.as_deref());
        }
        let found = self.resolve_identity()?;
        Ok(self.identity.get_or_init(|| found).as_deref())
    }

    fn resolve_identity(&self) -> Result<Option<String>, SecretError> {
        let nonempty = |s: String| (!s.is_empty()).then_some(s);
        if let Some(identity) = self.opts.identity.clone().and_then(nonempty) {
            return Ok(Some(identity));
        }
        if let Some(dir) = &self.opts.credentials_dir {
            let path = dir.join("secret-store-identity");
            if path.exists() {
                return Ok(nonempty(read_identity_file(&path, true)?));
            }
        }
        match &self.opts.identity_path {
            Some(path) if path.exists() => Ok(nonempty(read_identity_file(path, false)?)),
            _ => Ok(None),
        }
    }

    fn decrypt_strict(&self, fresh: bool) -> Result<Map<String, Value>, Decrypt> {
        if !fresh {
            if let Some(map) = lock(&self.cached).clone() {
                return Ok(map);
            }
        }
        let id = self.identity().map_err(Decrypt::Other)?;
        let Some(id) = id.filter(|_| self.opts.secrets_path.exists()) else { return Ok(Map::new()) };
        let mut argv = ["age", "-d", "-i", "-"].map(str::to_string).to_vec();
        argv.push(self.opts.secrets_path.to_string_lossy().into_owned());
        let r = (self.run)(&argv, id);
        if r.exit_code != Some(0) || js::trim(&r.stdout).is_empty() {
            let code = r.exit_code.map_or("null".into(), |c| c.to_string());
            return Err(Decrypt::Failed(format!("secrets file exists but did not decrypt (age exited {code})")));
        }
        let parsed: Value = serde_json::from_str(&r.stdout).map_err(|_| Decrypt::Failed("decrypted plaintext is not valid JSON".into()))?;
        let Value::Object(map) = parsed else { return Err(Decrypt::Failed("decrypted plaintext is not a JSON object".into())) };
        if let Some((name, _)) = map.iter().find(|(_, v)| !v.is_string()) {
            return Err(Decrypt::Failed(format!("decrypted plaintext has a non-string value for \"{name}\"")));
        }
        *lock(&self.cached) = Some(map.clone());
        Ok(map)
    }

    fn decrypt(&self) -> Result<Map<String, Value>, SecretError> {
        match self.decrypt_strict(false) {
            Ok(map) => Ok(map),
            Err(Decrypt::Failed(why)) => {
                eprintln!("[secret-store] read error: {why}");
                Ok(Map::new())
            }
            Err(Decrypt::Other(error)) => Err(error),
        }
    }
}

impl SecretStore for AgeStore {
    fn read(&self, name: &str) -> Result<Option<String>, SecretError> {
        if !self.opts.allowlist.has(name) {
            outside_allowlist("rejected");
            return Ok(None);
        }
        Ok(self.decrypt()?.get(name).and_then(Value::as_str).map(str::to_string))
    }

    fn pack(&self, entries: &[(String, String)]) -> Result<(), SecretError> {
        let Some(id) = self.identity()? else { return fail("age identity is not unlocked: nothing was packed") };
        let mut admitted = Vec::new();
        for (name, value) in entries {
            if self.opts.allowlist.has(name) {
                admitted.push((name.clone(), value.clone()));
            } else {
                outside_allowlist("refused to pack");
            }
        }
        if admitted.is_empty() {
            return Ok(());
        }
        let file_lock = path_lock(&self.opts.secrets_path);
        let _held = lock(&file_lock);
        // The recipient is derived from the key, never trusted from its comment.
        let derived = (self.run)(&["age-keygen", "-y", "-"].map(str::to_string), id);
        let recipient = js::trim(&derived.stdout).to_string();
        if derived.exit_code != Some(0) || !recipient.starts_with("age1") {
            return fail("could not derive the age recipient from the identity: nothing was packed");
        }
        if commented_recipient(id).is_some_and(|c| c != recipient) {
            return fail("age identity does not match its own public-key comment: nothing was packed");
        }
        let mut next = match self.decrypt_strict(true) {
            Ok(map) => map,
            Err(Decrypt::Failed(why)) => return fail(why),
            Err(Decrypt::Other(error)) => return Err(error),
        };
        for (name, value) in admitted {
            next.insert(name, Value::String(value));
        }
        let plain = Value::Object(next.clone()).to_string();
        let r = (self.run)(&["age", "-a", "-r", recipient.as_str()].map(str::to_string), &plain);
        if r.exit_code != Some(0) || r.stdout.is_empty() {
            return fail("age encryption failed");
        }
        if let Some(dir) = self.opts.secrets_path.parent() {
            let mut builder = fs::DirBuilder::new();
            builder.recursive(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            builder.create(dir).map_err(|e| SecretError(e.to_string()))?;
        }
        self.files.write_atomic(&self.opts.secrets_path, r.stdout.as_bytes(), 0o600).map_err(|e| SecretError(e.to_string()))?;
        *lock(&self.cached) = Some(next);
        Ok(())
    }

    fn unpack(&self) -> Result<SecretMap, SecretError> {
        Ok(self
            .decrypt()?
            .into_iter()
            .filter(|(name, _)| self.opts.allowlist.has(name))
            .filter_map(|(name, v)| v.as_str().map(|v| (name, v.to_string())))
            .collect())
    }
}

/// `createSecretStore`: the Keychain on macOS, age everywhere else.
/// `platform` is `std::env::consts::OS`.
pub fn create_secret_store(platform: &str, secrets_dir: &Path, mut opts: AgeOptions, files: Arc<dyn AtomicWrite>) -> Box<dyn SecretStore> {
    if platform == "macos" || platform == "darwin" {
        return Box::new(KeychainStore::new(opts.allowlist, system_command_runner()));
    }
    if opts.secrets_path.as_os_str().is_empty() {
        opts.secrets_path = secrets_dir.join("secrets.age");
    }
    Box::new(AgeStore::new(opts, system_age_runner(), files))
}
