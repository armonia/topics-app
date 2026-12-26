//! `lib/person-key-store.ts` and `lib/person-key-code.ts`: the person's public
//! signing key, who may change it, and the one-time code on the owner's channel.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::js;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|p| p.into_inner())
}

/// Is this a verifying key: 32 bytes are Ed25519, 64 (x then y) are P-256.
pub fn is_public_key(raw_base64: &str) -> bool {
    let raw = js::base64_lenient(js::trim(raw_base64));
    match raw.len() {
        // A point of small order would verify a fixed signature over anything.
        32 => <[u8; 32]>::try_from(raw).is_ok_and(|b| ed25519_dalek::VerifyingKey::from_bytes(&b).map_or(true, |k| !k.is_weak())),
        64 => p256::ecdsa::VerifyingKey::from_sec1_bytes(&[&[4u8][..], &raw].concat()).is_ok(),
        _ => false,
    }
}

/// The first 16 hex digits of the sha256 of the raw key.
pub fn key_fingerprint(raw_base64: &str) -> String {
    js::hex(&Sha256::digest(js::base64_lenient(js::trim(raw_base64))))[..16].to_string()
}

/// The macOS anchor: a file only root can write, so no process of the user can sign as the person.
pub const MAC_ROOT_FILE: &str = "/Library/Application Support/Topics/person-key.pub";

pub fn root_anchor_path(platform: &str) -> Option<PathBuf> {
    (platform == "macos" || platform == "darwin").then(|| MAC_ROOT_FILE.into())
}

/// The text of the administrator prompt: it names the key.
pub fn admin_prompt_text(raw_key: &str) -> String {
    format!("Topics: register the key that signs your actions. Key fingerprint {}", key_fingerprint(raw_key))
}

/// The person confirmed the prompt and the file still does not say what they confirmed.
pub const NOT_WRITTEN: &str = "the administrator prompt was confirmed but the file was not written: nothing changed, try again";

/// How long the prompt may stay unanswered: far longer than typing a password,
/// so it never cuts a confirmed install.
const PROMPT_LIMIT: Duration = Duration::from_secs(15 * 60);

/// Puts `content` at `path` as a root-owned file; `Ok` only if the person confirmed.
pub type RootInstaller = Arc<dyn Fn(&Path, &str, Option<&str>) -> Result<(), String> + Send + Sync>;

/// The `osascript` program the administrator prompt runs, after refusing
/// anything that could leave its quotes.
pub fn admin_prompt_script(path: &str, raw_key: &str, prompt: Option<&str>) -> Result<String, String> {
    let key_ok = !raw_key.is_empty() && raw_key.chars().all(|c| c.is_ascii_alphanumeric() || "+/=_:,.-".contains(c));
    let prompt_ok = prompt.is_none_or(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_alphanumeric() || " .,:()-".contains(c)));
    if !key_ok || !prompt_ok || path.contains(['"', '\'', '\\', '$', '`', '\n']) {
        return Err("unsafe key or path".into());
    }
    let dir = match path.rsplit_once('/') {
        Some(("", _)) => "/",
        Some((dir, _)) => dir,
        None => ".",
    };
    let tmp = format!("{dir}/.person-key.tmp");
    // A temporary file left behind goes first, and a failed step takes its own with it.
    let steps = format!("mkdir -p \"{dir}\" && rm -f \"{tmp}\" && printf '%s\\n' '{raw_key}' > \"{tmp}\" && chown root:wheel \"{tmp}\" && chmod 644 \"{tmp}\" && chmod 755 \"{dir}\" && mv -f \"{tmp}\" \"{path}\"");
    let shell = format!("{steps} || {{ rm -f \"{tmp}\"; exit 1; }}");
    let escaped = shell.replace('\\', "\\\\").replace('"', "\\\"");
    let prompt = prompt.map_or_else(|| admin_prompt_text(raw_key), str::to_string);
    Ok(format!("do shell script \"{escaped}\" with prompt \"{prompt}\" with administrator privileges"))
}

fn run_with_stdin(mut command: Command, stdin: &[u8], timeout: Duration) -> bool {
    let Ok(mut child) = command.stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null()).spawn() else { return false };
    if let Some(mut pipe) = child.stdin.take() {
        // A command that does not read its input still counts.
        let _ = pipe.write_all(stdin);
    }
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
        }
    }
}

/// The installer of macOS; `None` elsewhere.
pub fn system_root_installer(platform: &str) -> Option<RootInstaller> {
    if platform != "macos" && platform != "darwin" {
        return None;
    }
    // One prompt at a time.
    let open = Mutex::new(false);
    Some(Arc::new(move |path, raw_key, prompt| {
        let script = admin_prompt_script(&path.to_string_lossy(), raw_key, prompt)?;
        let mut command = Command::new("/usr/bin/osascript");
        command.args(["-e", &script]);
        if std::mem::replace(&mut *lock(&open), true) {
            return Err("an administrator prompt is already open on the Mac".into());
        }
        let confirmed = run_with_stdin(command, b"", PROMPT_LIMIT);
        *lock(&open) = false;
        if confirmed {
            Ok(())
        } else {
            Err("the administrator prompt was not confirmed".into())
        }
    }))
}

/// A plain entry of the trusted owner that no group or other user can write.
fn owned_and_closed(path: &Path, directory: bool, owner: u32) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        fs::symlink_metadata(path).is_ok_and(|st| {
            let kind = if directory { st.is_dir() } else { st.is_file() };
            !st.file_type().is_symlink() && kind && st.uid() == owner && st.mode() & 0o022 == 0
        })
    }
    #[cfg(not(unix))]
    {
        let _ = (path, directory, owner);
        false
    }
}

fn read_trimmed(path: &Path) -> Option<String> {
    fs::read(path).ok().map(|b| js::trim(&String::from_utf8_lossy(&b)).to_string())
}

/// Where the public key lives: the root-owned file where the anchor is on, else
/// one file in the Topics home.
pub struct PersonKeys {
    pub home: PathBuf,
    pub anchor: Option<PathBuf>,
    /// The uid the root files must belong to: 0, another one in tests.
    pub trusted_owner: u32,
    pub installer: Option<RootInstaller>,
    last_seen: Mutex<Option<Option<String>>>,
}

impl PersonKeys {
    pub fn new(home: PathBuf, anchor: Option<PathBuf>, installer: Option<RootInstaller>) -> Self {
        Self { home, anchor, trusted_owner: 0, installer, last_seen: Mutex::default() }
    }

    fn home_file(&self) -> PathBuf {
        self.home.join("person-key.pub")
    }

    fn closed(&self, file: &Path) -> bool {
        owned_and_closed(file, false, self.trusted_owner) && file.parent().is_some_and(|d| owned_and_closed(d, true, self.trusted_owner))
    }

    /// The registered key, or `None` when there is none or it cannot be trusted.
    pub fn read(&self) -> Option<String> {
        match &self.anchor {
            // Only the Secure Enclave curve: a 32 byte Ed25519 key is a software key.
            Some(anchor) => read_trimmed(anchor)
                .filter(|_| self.closed(anchor))
                .filter(|raw| js::base64_lenient(raw).len() == 64 && is_public_key(raw)),
            None => read_trimmed(&self.home_file()).filter(|raw| is_public_key(raw)),
        }
    }

    pub fn write(&self, raw: &str, replace: bool) -> Result<(), String> {
        if let Some(anchor) = &self.anchor {
            let install = self.installer.as_ref().ok_or("no way to install the key behind an administrator prompt on this system")?;
            install(anchor, raw, None)?;
            return self.read_back(anchor, raw);
        }
        let path = self.home_file();
        fs::create_dir_all(&self.home).map_err(|e| e.to_string())?;
        let mut options = fs::OpenOptions::new();
        // The first registration must not overwrite a key written a moment ago.
        if replace {
            options.write(true).create(true).truncate(true);
        } else {
            options.write(true).create_new(true);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options.open(&path).and_then(|mut f| f.write_all(format!("{raw}\n").as_bytes())).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
        }
        Ok(())
    }

    pub fn root_folder(&self) -> Option<&Path> {
        self.anchor.as_deref().and_then(Path::parent)
    }

    pub fn read_root_file(&self, name: &str) -> Option<String> {
        let path = self.root_folder()?.join(name);
        read_trimmed(&path).filter(|_| self.closed(&path))
    }

    pub fn write_root_file(&self, name: &str, content: &str, prompt: &str) -> Result<(), String> {
        match (self.root_folder(), &self.installer) {
            (Some(dir), Some(install)) => {
                let path = dir.join(name);
                install(&path, content, Some(prompt))?;
                self.read_back(&path, content)
            }
            _ => Err("no way to install a root-owned file on this system".into()),
        }
    }

    /// "Done" is what the file says, never how the prompt ended.
    fn read_back(&self, path: &Path, content: &str) -> Result<(), String> {
        match read_trimmed(path).filter(|_| self.closed(path)) {
            Some(found) if found == content => Ok(()),
            _ => Err(NOT_WRITTEN.into()),
        }
    }

    /// The fingerprint now, and the `person-key:changed` frame when it differs
    /// from the last look. The first look at a boot only records.
    pub fn observe(&self, raw: Option<&str>) -> (Option<String>, Option<Value>) {
        let fingerprint = raw.filter(|r| !r.is_empty()).map(key_fingerprint);
        let previous = lock(&self.last_seen).replace(fingerprint.clone());
        let change = previous.filter(|p| *p != fingerprint).map(|from| {
            eprintln!("[person-key] the registered key changed: {} -> {}", from.as_deref().unwrap_or("none"), fingerprint.as_deref().unwrap_or("none"));
            json!({ "type": "person-key:changed", "from": from, "to": fingerprint })
        });
        (fingerprint, change)
    }

    /// The registered key right now, with the change observed.
    pub fn current(&self) -> (Option<String>, Option<Value>) {
        let raw = self.read();
        let (_, change) = self.observe(raw.as_deref());
        (raw, change)
    }
}

const CODE_TTL_MS: i64 = 10 * 60_000;
const RESEND_AFTER_MS: i64 = 30_000;
const MAX_TRIES: u32 = 5;

struct Pending {
    hash: [u8; 32],
    expires: i64,
    tries: u32,
    sent_at: i64,
}

/// The confirmation code, delivered by the configured command on its stdin.
#[derive(Default)]
pub struct PersonKeyCode {
    /// `TOPICS_PERSON_KEY_CODE_COMMAND`.
    command: Option<String>,
    pending: Mutex<Option<Pending>>,
}

impl PersonKeyCode {
    pub fn new(command: Option<String>) -> Self {
        Self { command: command.map(|c| js::trim(&c).to_string()).filter(|c| !c.is_empty()), pending: Mutex::default() }
    }

    pub fn configured(&self) -> bool {
        self.command.is_some()
    }

    fn deliver(command: &str, code: &str) -> bool {
        let mut shell;
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            shell = Command::new("cmd");
            shell.raw_arg(format!("/d /s /c \"{command}\""));
        }
        #[cfg(not(windows))]
        {
            shell = Command::new("/bin/sh");
            shell.args(["-c", command]);
        }
        run_with_stdin(shell, code.as_bytes(), Duration::from_secs(15))
    }

    /// Makes a fresh code and hands it to the channel; it is never returned. Blocking.
    pub fn send(&self, now_ms: i64) -> Value {
        let refuse = |status: u16, error: &str| json!({ "ok": false, "status": status, "error": error });
        let Some(command) = &self.command else { return refuse(501, "no verified channel is configured for the confirmation code") };
        if lock(&self.pending).as_ref().is_some_and(|p| now_ms - p.sent_at < RESEND_AFTER_MS) {
            return refuse(429, "a code was sent a moment ago: wait before asking again");
        }
        let mut random = [0u8; 8];
        if getrandom::getrandom(&mut random).is_err() {
            return refuse(502, "the channel did not deliver the code");
        }
        let code = format!("{:06}", u64::from_le_bytes(random) % 1_000_000);
        if !Self::deliver(command, &code) {
            return refuse(502, "the channel did not deliver the code");
        }
        *lock(&self.pending) = Some(Pending { hash: Sha256::digest(&code).into(), expires: now_ms + CODE_TTL_MS, tries: 0, sent_at: now_ms });
        json!({ "ok": true })
    }

    /// True once for the code sent; five wrong guesses void it.
    pub fn consume(&self, code: &Value, now_ms: i64) -> bool {
        let mut slot = lock(&self.pending);
        let (Some(pending), Some(code)) = (slot.as_mut(), code.as_str()) else { return false };
        if now_ms > pending.expires {
            return false;
        }
        pending.tries += 1;
        let ok = code.len() == 6 && code.bytes().all(|b| b.is_ascii_digit()) && js::same_bytes(&pending.hash, &Sha256::digest(code));
        if ok || pending.tries >= MAX_TRIES {
            *slot = None;
        }
        ok
    }
}
