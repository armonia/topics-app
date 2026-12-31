//! `lib/person-key-store.ts` and `lib/person-key-code.ts`: the person's public
//! signing key, who may change it, and the one-time code on the owner's channel.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine;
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

/// Next to the anchor, where the owner of the machine says `off` (`person-signature.ts`).
const PROTECTION_FILE: &str = "person-protection";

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

/// Off macOS: the copy of the public key that only an administrator can write
/// (PERSON-SIG-18). It takes the home file's place wherever the person can be
/// asked for the administrator's confirmation.
#[derive(Clone)]
pub struct AdminAnchor {
    /// The key an administrator installed, `None` when there is none.
    pub read: Arc<dyn Fn() -> Option<String> + Send + Sync>,
    /// Installs a key; `Ok` only if the person confirmed.
    pub install: Arc<dyn Fn(&str) -> Result<(), String> + Send + Sync>,
    /// Is there somebody to ask? False on a headless or unattended machine,
    /// which keeps registering in the home file.
    pub can_ask: bool,
}

pub const NOT_CONFIRMED: &str = "the administrator prompt was not confirmed: the key is not registered";
/// The start of the refusal where the prompt of this system cannot show the key.
pub const CANNOT_SHOW: &str = "this system's administrator prompt cannot show the key";
const NOBODY_TO_ASK: &str = "the key is kept where only an administrator can write, and nobody can be asked from here";

/// Where the key sits on Linux: one file per user, in a folder of root.
pub const LINUX_ANCHOR_DIR: &str = "/etc/topics";
pub const PEER_KEYS_FILE: &str = "peer-keys";

/// What a polkit agent is called: with none running, `pkexec` has nobody to ask.
const POLKIT_AGENTS: [&str; 17] = [
    "gnome-shell", "cinnamon", "phosh", "lxpolkit", "xfce-polkit", "hyprpolkitagent", "polkit-dumb-agent",
    "polkit-gnome-authentication-agent-1", "polkit-kde-authentication-agent-1", "polkit-mate-authentication-agent-1",
    "lxqt-policykit-agent", "budgie-polkit-dialog", "ukui-polkit", "dde-polkit-agent", "deepin-polkit-agent",
    "pantheon-agent-polkit", "io.elementary.desktop.agent-polkit",
];

/// Can a Linux user be asked: not root (who needs no prompt), a graphical
/// session, `pkexec`, and an agent that shows its prompt.
pub fn linux_can_ask(uid: u32, display: bool, pkexec: bool, processes: &[String]) -> bool {
    let agent = |argv0: &String| argv0.rsplit('/').next().is_some_and(|name| POLKIT_AGENTS.contains(&name));
    uid != 0 && display && pkexec && processes.iter().any(agent)
}

/// The program each process was started as.
fn process_names() -> Vec<String> {
    let Ok(entries) = fs::read_dir("/proc") else { return vec![] };
    entries
        .flatten()
        .filter_map(|e| fs::read(e.path().join("cmdline")).ok())
        .filter_map(|line| line.split(|b| *b == 0).next().map(|a| String::from_utf8_lossy(a).into_owned()))
        .collect()
}

/// Does the prompt of this `pkexec` show the command it runs? From polkit 123 on
/// it does; before, it names the program alone ("0.105", "122").
pub fn pkexec_shows_command(version_output: &str) -> bool {
    version_output.split_whitespace().last().and_then(|v| v.parse::<u32>().ok()).is_some_and(|v| v >= 123)
}

/// What the person runs by hand where the prompt cannot show the key.
pub fn linux_manual_install(path: &str, raw_key: &str) -> String {
    format!(
        "{CANNOT_SHOW}: check that the fingerprint is {} and run: sudo install -d -m 755 {LINUX_ANCHOR_DIR} && echo '{raw_key}' | sudo install -m 644 /dev/stdin {path}",
        key_fingerprint(raw_key)
    )
}

/// The shell script `pkexec` runs, after refusing anything that could leave its
/// quotes. It opens with the key's fingerprint: the prompt shows the first 38
/// bytes of `/bin/sh -c <script>` (`cmdline_short` in `pkexec.c`).
pub fn linux_install_script(path: &str, raw_key: &str) -> Result<String, String> {
    let key_ok = !raw_key.is_empty() && raw_key.chars().all(|c| c.is_ascii_alphanumeric() || "+/=".contains(c));
    let Some((dir, _)) = path.rsplit_once('/').filter(|(dir, _)| !dir.is_empty()) else { return Err("unsafe key or path".into()) };
    if !key_ok || path.contains(['"', '\'', '\\', '$', '`', '\n']) {
        return Err("unsafe key or path".into());
    }
    let tmp = format!("{path}.tmp");
    let fingerprint = key_fingerprint(raw_key);
    let steps = format!(": Topics {fingerprint}; mkdir -p \"{dir}\" && chmod 755 \"{dir}\" && rm -f \"{tmp}\" && printf '%s\\n' '{raw_key}' > \"{tmp}\" && chown root:root \"{tmp}\" && chmod 644 \"{tmp}\" && mv -f \"{tmp}\" \"{path}\"");
    Ok(format!("{steps} || {{ rm -f \"{tmp}\"; exit 1; }}"))
}

/// The anchor kept in a file: read only when it and its folder belong to `trusted_owner`.
pub fn file_anchor(path: PathBuf, trusted_owner: u32, install: impl Fn(&Path, &str) -> Result<(), String> + Send + Sync + 'static, can_ask: bool) -> AdminAnchor {
    let file = path.clone();
    AdminAnchor {
        read: Arc::new(move || {
            let closed = owned_and_closed(&file, false, trusted_owner) && file.parent().is_some_and(|d| owned_and_closed(d, true, trusted_owner));
            read_trimmed(&file).filter(|_| closed)
        }),
        install: Arc::new(move |raw| install(&path, raw)),
        can_ask,
    }
}

fn linux_anchor() -> AdminAnchor {
    #[cfg(unix)]
    let uid = unsafe { libc::getuid() };
    #[cfg(not(unix))]
    let uid = 0;
    // Asked once per process: an agent killed later does not reopen the home file.
    static CAN_ASK: OnceLock<bool> = OnceLock::new();
    let can_ask = *CAN_ASK.get_or_init(|| {
        let display = ["DISPLAY", "WAYLAND_DISPLAY"].iter().any(|v| std::env::var_os(v).is_some_and(|d| !d.is_empty()));
        linux_can_ask(uid, display, Path::new("/usr/bin/pkexec").exists(), &process_names())
    });
    let prompt = Mutex::new(());
    let install = move |path: &Path, raw: &str| {
        let script = linux_install_script(&path.to_string_lossy(), raw)?;
        let version = Command::new("/usr/bin/pkexec").arg("--version").stderr(Stdio::null()).output();
        if !version.is_ok_and(|o| pkexec_shows_command(&String::from_utf8_lossy(&o.stdout))) {
            return Err(linux_manual_install(&path.to_string_lossy(), raw));
        }
        let mut command = Command::new("/usr/bin/pkexec");
        // No textual agent on a terminal nobody watches.
        command.args(["--disable-internal-agent", "/bin/sh", "-c", &script]);
        let Ok(_one) = prompt.try_lock() else { return Err("an administrator prompt is already open".into()) };
        run_with_stdin(command, b"", PROMPT_LIMIT).then_some(()).ok_or_else(|| NOT_CONFIRMED.into())
    };
    file_anchor(Path::new(LINUX_ANCHOR_DIR).join(format!("person-key-{uid}.pub")), 0, install, can_ask)
}

/// Only an administrator writes under `HKLM\SOFTWARE`, so Windows needs no check of an owner or an ACL.
const WINDOWS_ANCHOR_KEY: &str = r"HKLM\SOFTWARE\Topics";

/// The registry value of one user.
pub fn windows_value_name(user: &str) -> String {
    let safe: String = user.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '_' }).collect();
    format!("person-key-{safe}")
}

/// The data of `name` in the output of `reg query`.
pub fn windows_value_of(output: &str, name: &str) -> Option<String> {
    output.lines().find_map(|line| {
        let mut words = line.split_whitespace();
        (words.next() == Some(name) && words.next() == Some("REG_SZ")).then(|| words.next().map(str::to_string))?
    })
}

/// The PowerShell line that writes the value behind a UAC prompt. The UAC prompt
/// cannot carry our text, so the elevated process asks again, naming the key, and
/// writes only on a yes: no process of the user can click an elevated window.
pub fn windows_install_script(name: &str, raw_key: &str) -> Result<String, String> {
    let ok = |text: &str, extra: &str| !text.is_empty() && text.chars().all(|c| c.is_ascii_alphanumeric() || extra.contains(c));
    if !ok(name, "-_") || !ok(raw_key, "+/=") {
        return Err("unsafe key or name".into());
    }
    let question = admin_prompt_text(raw_key);
    // No cmdlet and no environment variable: a process of the user can redirect both.
    let elevated = format!(
        "$ErrorActionPreference='Stop'; [void][Reflection.Assembly]::LoadWithPartialName('System.Windows.Forms'); \
         $owner = [Windows.Forms.Form]::new(); $owner.TopMost = $true; \
         if ([Windows.Forms.MessageBox]::Show($owner, '{question}', 'Topics', 'OKCancel', 'Warning', 'Button2') -ne 'OK') {{ exit 1 }}; \
         & ([Environment]::SystemDirectory + '\\reg.exe') add {WINDOWS_ANCHOR_KEY} /v {name} /t REG_SZ /d {raw_key} /f /reg:64; exit $LASTEXITCODE"
    );
    let utf16: Vec<u8> = elevated.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let encoded = base64::engine::general_purpose::STANDARD.encode(utf16);
    Ok(format!("$ErrorActionPreference='Stop'; $p = Start-Process -FilePath \"$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe\" -ArgumentList '-NoProfile -STA -EncodedCommand {encoded}' -Verb RunAs -WindowStyle Hidden -Wait -PassThru; exit $p.ExitCode"))
}

fn windows_anchor() -> AdminAnchor {
    let system = || PathBuf::from(std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into())).join("System32");
    let name = windows_value_name(&std::env::var("USERNAME").unwrap_or_default());
    let value = name.clone();
    let prompt = Mutex::new(());
    AdminAnchor {
        read: Arc::new(move || {
            let mut command = Command::new(system().join("reg.exe"));
            command.args(["query", WINDOWS_ANCHOR_KEY, "/v", &value, "/reg:64"]).stderr(Stdio::null());
            let output = command.output().ok().filter(|o| o.status.success())?;
            windows_value_of(&String::from_utf8_lossy(&output.stdout), &value)
        }),
        install: Arc::new(move |raw| {
            let script = windows_install_script(&name, raw)?;
            let mut command = Command::new(system().join(r"WindowsPowerShell\v1.0\powershell.exe"));
            command.args(["-NoProfile", "-NonInteractive", "-Command", &script]);
            let Ok(_one) = prompt.try_lock() else { return Err("an administrator prompt is already open".into()) };
            run_with_stdin(command, b"", PROMPT_LIMIT).then_some(()).ok_or_else(|| NOT_CONFIRMED.into())
        }),
        // A service has no session, so nobody sees a UAC prompt.
        can_ask: std::env::var_os("SESSIONNAME").is_some(),
    }
}

/// The administrator's anchor of a system without the macOS one.
pub fn system_admin_anchor(platform: &str) -> Option<AdminAnchor> {
    match platform {
        "linux" => Some(linux_anchor()),
        "windows" | "win32" => Some(windows_anchor()),
        _ => None,
    }
}

/// Where the public key lives: the root-owned file where the anchor is on, else
/// the administrator's copy, else one file in the Topics home.
pub struct PersonKeys {
    pub home: PathBuf,
    pub anchor: Option<PathBuf>,
    /// The uid the root files must belong to: 0, another one in tests.
    pub trusted_owner: u32,
    pub installer: Option<RootInstaller>,
    /// Off macOS only; never set together with `anchor`.
    pub admin: Option<AdminAnchor>,
    last_seen: Mutex<Option<Option<String>>>,
    /// The public keys of the person's other computers, one per line, written by
    /// an administrator: what they sign moves the primary here too.
    pub peers: Option<PathBuf>,
}

impl PersonKeys {
    pub fn new(home: PathBuf, anchor: Option<PathBuf>, installer: Option<RootInstaller>) -> Self {
        let peers = anchor.as_deref().and_then(Path::parent).map(|folder| folder.join(PEER_KEYS_FILE));
        Self { home, anchor, trusted_owner: 0, installer, admin: None, last_seen: Mutex::default(), peers }
    }

    /// The store of this machine.
    pub fn system(home: PathBuf, platform: &str) -> Self {
        let mut keys = Self::new(home, root_anchor_path(platform), system_root_installer(platform));
        keys.admin = system_admin_anchor(platform);
        if platform == "linux" {
            keys.peers = Some(Path::new(LINUX_ANCHOR_DIR).join(PEER_KEYS_FILE));
        }
        keys
    }

    fn admin_key(&self) -> Option<String> {
        self.admin.as_ref().and_then(|a| (a.read)()).filter(|raw| is_public_key(raw))
    }

    fn home_key(&self) -> Option<String> {
        read_trimmed(&self.home_file()).filter(|raw| is_public_key(raw))
    }

    /// The person can be asked and the administrator has installed no key yet:
    /// no key signs, and the mark alone opens nothing. The home file does not
    /// matter, since any process of the user can write it or delete it.
    pub fn awaits_confirmation(&self) -> bool {
        self.anchor.is_none() && self.admin.as_ref().is_some_and(|a| a.can_ask) && self.admin_key().is_none()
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
            None => self.admin_key().or_else(|| {
                // Any process of the user writes the home file: it counts only with nobody to ask.
                self.home_key().filter(|_| !self.admin.as_ref().is_some_and(|a| a.can_ask))
            }),
        }
    }

    /// The other computers' keys, only from a file no process of the user writes.
    pub fn peer_keys(&self) -> Vec<String> {
        let listed = self.peers.as_ref().filter(|file| self.closed(file)).and_then(|file| read_trimmed(file));
        listed.iter().flat_map(|text| text.lines()).map(js::trim).filter(|raw| is_public_key(raw)).map(str::to_string).collect()
    }

    /// The key only an administrator could have written: the root anchor of
    /// macOS, the installed copy elsewhere. Never the home file, which any
    /// process of the user writes.
    pub fn installed(&self) -> Option<String> {
        match &self.anchor {
            Some(_) => self.read(),
            None => self.admin_key(),
        }
    }

    pub fn write(&self, raw: &str, replace: bool) -> Result<(), String> {
        if let Some(anchor) = &self.anchor {
            let install = self.installer.as_ref().ok_or("no way to install the key behind an administrator prompt on this system")?;
            install(anchor, raw, None)?;
            return self.read_back(anchor, raw);
        }
        if let Some(admin) = &self.admin {
            if admin.can_ask {
                (admin.install)(raw)?;
                return match (admin.read)() {
                    Some(found) if found == raw => Ok(()),
                    _ => Err(NOT_WRITTEN.into()),
                };
            }
            if self.admin_key().is_some() {
                return Err(NOBODY_TO_ASK.into());
            }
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

    /// The owner of the machine chose to do without a key: a root-owned file that
    /// says `off`, under the same checks as the key. No route writes it.
    pub fn protection_off(&self) -> bool {
        self.read_root_file(PROTECTION_FILE).as_deref() == Some("off")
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
