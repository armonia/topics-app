//! The security probes of one machine (`machine-security.ts`,
//! `machine-probe-env.ts`, `machine-security-msgs.ts`). All read-only; a
//! command that gives no answer becomes `unknown`, never an error.

use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use serde_json::{json, Value};
use tokio::sync::OnceCell;

use super::parse::{self, Declared};
use super::settings::MachineHealthSettings;
use super::{firewall, health_probes, js_trim, re};
use crate::api::machine::{AccessFacts, CheckMsg, CheckStatus, MachineSecurityReport, RunResult, SecurityCheck, SshAccess};
use crate::ports::machine::{Calendar, Fut, MemoryPressure, Versions};

pub const PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const MAC_LOG_TIMEOUT: Duration = Duration::from_secs(20);
const PENDING_WARN_DAYS: i64 = 7;
const REBOOT_WARN_MS: i64 = 24 * 3_600_000;
const DAY_MS: i64 = 86_400_000;
const FAILED_LOGINS_WARN: usize = 1000;
const SIGNATURE_WARN_DAYS: i64 = 3;
const WINDOWS_KB_WARN_DAYS: i64 = 45;
const XPROTECT_WARN_DAYS: i64 = 30;
const RISKY_PORTS: [u32; 10] = [21, 23, 3389, 5900, 3306, 5432, 6379, 11211, 27017, 9200];
const DETAIL_MAX: usize = 60;

/// Every access a probe makes to the machine it describes.
pub trait ProbeIo: Send + Sync {
    /// `None`: the runner's own deadline.
    fn run(&self, argv: Vec<String>, timeout: Option<Duration>) -> Fut<'_, RunResult>;
    fn read_file(&self, path: String) -> Fut<'_, Option<String>>;
    fn list_dir(&self, path: String) -> Fut<'_, Option<Vec<String>>>;
    fn mtime_ms(&self, path: String) -> Fut<'_, Option<f64>>;
}

pub type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;

#[derive(Clone)]
pub struct ProbeEnv {
    /// As `process.platform` names it: `darwin`, `linux`, `win32`.
    pub platform: String,
    pub io: Arc<dyn ProbeIo>,
    pub app_data_dir: String,
    pub now: Clock,
    pub machine_health: Option<MachineHealthSettings>,
    pub home_dir: String,
    pub calendar: Arc<dyn Calendar>,
    pub versions: Arc<dyn Versions>,
    pub pressure: Arc<dyn MemoryPressure>,
}

type Cell = Arc<OnceCell<RunResult>>;

/// One round: the same command runs once, two probes read the same register.
pub(crate) struct Round {
    pub env: ProbeEnv,
    seen: Mutex<HashMap<String, Cell>>,
}

impl Round {
    pub fn new(env: ProbeEnv) -> Self {
        Self { env, seen: Mutex::default() }
    }

    pub async fn run(&self, argv: &[&str]) -> RunResult {
        self.run_within(argv.iter().map(|a| a.to_string()).collect(), None).await
    }

    pub async fn run_within(&self, argv: Vec<String>, timeout: Option<Duration>) -> RunResult {
        let cell = self.seen.lock().unwrap_or_else(|p| p.into_inner()).entry(argv.join("\0")).or_default().clone();
        cell.get_or_init(|| self.env.io.run(argv, timeout)).await.clone()
    }

    pub async fn read_file(&self, path: &str) -> Option<String> {
        self.env.io.read_file(path.to_string()).await
    }

    async fn list_dir(&self, path: &str) -> Option<Vec<String>> {
        self.env.io.list_dir(path.to_string()).await
    }

    pub fn now(&self) -> i64 {
        (self.env.now)()
    }

    fn short_date(&self, ms: i64) -> String {
        let parts = self.env.calendar.zoned_parts(ms);
        format!("{:02}/{:02}", parts.day, parts.month)
    }
}

/// Cuts a sentence to the contract maximum (UTF-16 units), with an ellipsis.
pub fn clip(text: &str) -> String {
    let joined = text.split(|c: char| c.is_whitespace() || c == '\u{feff}').filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ");
    let units: Vec<u16> = joined.encode_utf16().collect();
    if units.len() <= DETAIL_MAX {
        return joined;
    }
    format!("{}…", String::from_utf16_lossy(&units[..DETAIL_MAX - 1]).trim_end())
}

pub fn why_no_answer(r: &RunResult) -> &'static str {
    if r.missing {
        "comando non disponibile"
    } else if r.timed_out {
        "nessuna risposta in tempo"
    } else if re!(r"(?i)permission denied|not permitted|operation not permitted|must be root|need to be root|access is denied|accesso negato").is_match(&r.stderr) {
        "permessi insufficienti"
    } else {
        "lettura non riuscita"
    }
}

/// The reason code the client words in its own language.
pub(crate) fn why_code(why: &str) -> &'static str {
    match why {
        "comando non disponibile" => "missing",
        "nessuna risposta in tempo" => "timeout",
        "permessi insufficienti" => "denied",
        "lettura non riuscita" => "failed",
        "risposta non riconosciuta" => "unrecognized",
        "nessun registro" => "noLog",
        "registri non leggibili da questo utente" => "logsUnreadable",
        "XProtect non trovato" => "noXprotect",
        "nessuna correzione di sicurezza registrata" => "noHotfix",
        _ => "failed",
    }
}

pub(crate) fn msg(code: &str, params: Value) -> CheckMsg {
    CheckMsg { code: code.to_string(), params: params.as_object().cloned() }
}

pub(crate) fn coded(key: &str, status: CheckStatus, detail: impl Into<String>, msgs: Vec<CheckMsg>) -> SecurityCheck {
    SecurityCheck { key: key.to_string(), status, detail: detail.into(), msgs: Some(msgs) }
}

pub(crate) fn unknown(key: &str, what: &str, why: &str) -> SecurityCheck {
    coded(key, CheckStatus::Unknown, clip(&format!("{what}: {why}")), vec![msg("unknown", json!({ "why": why_code(why) }))])
}

/// The worst of the statuses: `info` does not count, `unknown` only when nothing else spoke.
pub fn worst_status(statuses: impl IntoIterator<Item = CheckStatus>) -> CheckStatus {
    let (mut worst, mut known) = (-1, false);
    for status in statuses {
        let severity = match status {
            CheckStatus::Info => continue,
            CheckStatus::Unknown => -1,
            CheckStatus::Ok => 0,
            CheckStatus::Warn => 1,
            CheckStatus::Problem => 2,
        };
        known |= status != CheckStatus::Unknown;
        worst = worst.max(severity);
    }
    match (known, worst) {
        (false, _) => CheckStatus::Unknown,
        (_, 2) => CheckStatus::Problem,
        (_, 1) => CheckStatus::Warn,
        _ => CheckStatus::Ok,
    }
}

fn ok(r: &RunResult) -> bool {
    !r.missing && !r.timed_out && r.code == Some(0)
}

fn days_between(now: i64, then: i64) -> i64 {
    (now - then).div_euclid(DAY_MS).max(0)
}

fn plural(n: usize, one: &str, many: &str) -> String {
    if n == 1 {
        format!("1 {one}")
    } else {
        format!("{n} {many}")
    }
}

// ── macOS ──

const MAC_HISTORY: [&str; 3] = ["plutil", "-p", "/Library/Receipts/InstallHistory.plist"];
const MAC_SOFTWAREUPDATE: [&str; 3] = ["plutil", "-p", "/Library/Preferences/com.apple.SoftwareUpdate.plist"];
const MAC_NETSTAT: [&str; 4] = ["netstat", "-an", "-p", "tcp"];

async fn mac_updates(r: &Round) -> SecurityCheck {
    let (hist, pend, ver) = tokio::join!(r.run(&MAC_HISTORY), r.run(&MAC_SOFTWAREUPDATE), r.run(&["sw_vers", "-productVersion"]));
    if !ok(&hist) && !ok(&pend) {
        return unknown("updates", "Aggiornamenti", why_no_answer(&hist));
    }
    let now = r.now();
    let calendar = r.env.calendar.as_ref();
    let last = ok(&hist).then(|| parse::last_mac_security_update(&parse::mac_install_history(&hist.stdout, calendar))).flatten();
    let installed = ok(&ver).then_some(ver.stdout.as_str());
    let waiting = if ok(&pend) { parse::mac_pending_updates(&pend.stdout, installed, calendar, r.env.versions.as_ref()) } else { Vec::new() };
    let oldest = waiting.iter().filter_map(|w| w.offered_at).min();
    let n = waiting.len();
    let count = plural(n, "aggiornamento", "aggiornamenti");
    if let Some(oldest) = oldest.filter(|o| now - o > PENDING_WARN_DAYS * DAY_MS) {
        let days = days_between(now, oldest);
        return coded("updates", CheckStatus::Warn, clip(&format!("{count} in attesa da {days} giorni")), vec![msg("updates.macWaitingOld", json!({ "n": n, "days": days }))]);
    }
    if n > 0 {
        return coded("updates", CheckStatus::Ok, clip(&format!("{count} in arrivo, offerti da poco")), vec![msg("updates.macWaitingRecent", json!({ "n": n }))]);
    }
    if let Some(last) = last {
        return last_security(r, last.at);
    }
    coded("updates", CheckStatus::Ok, "Nessun aggiornamento in attesa", vec![CheckMsg { code: "updates.none".into(), params: None }])
}

fn last_security(r: &Round, at: i64) -> SecurityCheck {
    let date = r.short_date(at);
    coded("updates", CheckStatus::Ok, clip(&format!("Ultimo aggiornamento di sicurezza il {date}")), vec![msg("updates.lastSecurity", json!({ "date": date }))])
}

/// A check whose message has no parameters.
fn plain(key: &str, status: CheckStatus, detail: &str, code: &str) -> SecurityCheck {
    coded(key, status, detail, vec![CheckMsg { code: code.into(), params: None }])
}

async fn mac_disk(r: &Round) -> SecurityCheck {
    let answer = r.run(&["fdesetup", "status"]).await;
    if !ok(&answer) {
        return unknown("disk", "Cifratura del disco", why_no_answer(&answer));
    }
    match parse::file_vault(&answer.stdout) {
        Some("on") => plain("disk", CheckStatus::Ok, "Disco cifrato (FileVault acceso)", "disk.fileVaultOn"),
        Some("working") => plain("disk", CheckStatus::Warn, "Cifratura del disco in corso", "disk.encrypting"),
        Some("off") => plain("disk", CheckStatus::Warn, "Disco non cifrato (FileVault spento)", "disk.fileVaultOff"),
        _ => unknown("disk", "Cifratura del disco", "risposta non riconosciuta"),
    }
}

async fn mac_access(r: &Round) -> SecurityCheck {
    let (net, fw) = tokio::join!(r.run(&MAC_NETSTAT), r.run(&["/usr/libexec/ApplicationFirewall/socketfilterfw", "--getglobalstate"]));
    let ports = ok(&net).then(|| parse::netstat_listening(&net.stdout));
    let ssh = match &ports {
        None => SshAccess::Unknown { why: why_no_answer(&net).into() },
        Some(ports) if ports.contains(&22) => SshAccess::On { password: password_from_config_files(r).await },
        Some(_) => SshAccess::Off,
    };
    let firewall = if ok(&fw) { parse::mac_firewall(&fw.stdout).map_or(Value::Null, Value::from) } else { Value::from("unknown") };
    compose_access(&AccessFacts {
        ssh,
        ports: ports.map(|p| p.into_iter().filter(|p| *p != 22).collect()),
        ports6: None,
        firewall,
        firewall_by: None,
        ipv6_open: None,
        linux_server: false,
        provider_firewall: None,
    })
}

async fn mac_antivirus(r: &Round) -> SecurityCheck {
    let hist = r.run(&MAC_HISTORY).await;
    if !ok(&hist) {
        return unknown("antivirus", "Protezione antivirus", why_no_answer(&hist));
    }
    let Some(x) = parse::last_xprotect(&parse::mac_install_history(&hist.stdout, r.env.calendar.as_ref())) else {
        return unknown("antivirus", "Protezione antivirus", "XProtect non trovato");
    };
    let stale = r.now() - x.at > XPROTECT_WARN_DAYS * DAY_MS;
    let date = r.short_date(x.at);
    let base = format!("XProtect {} del {date}", x.version);
    let net = r.run(&MAC_NETSTAT).await;
    let remote = ok(&net).then(|| parse::netstat_listening(&net.stdout).contains(&22));
    let mut tail = String::new();
    let mut tail_msg = None;
    if remote == Some(false) {
        tail = "accesso remoto spento".into();
        tail_msg = Some(CheckMsg { code: "antivirus.remoteOff".into(), params: None });
    } else if remote == Some(true) {
        let argv = ["log", "show", "--last", "24h", "--style", "compact", "--predicate", r#"process == "sshd" AND (eventMessage CONTAINS "Failed" OR eventMessage CONTAINS "Invalid user")"#];
        let log = r.run_within(argv.iter().map(|a| a.to_string()).collect(), Some(MAC_LOG_TIMEOUT)).await;
        match ok(&log).then(|| parse::failed_logins(&log.stdout, None, r.env.calendar.as_ref())) {
            Some(failed) => {
                tail = format!("{failed} accessi falliti in 24 ore");
                tail_msg = Some(msg("antivirus.failedDay", json!({ "n": failed })));
            }
            None => {
                tail = "accessi falliti non leggibili".into();
                tail_msg = Some(CheckMsg { code: "antivirus.failedUnreadable".into(), params: None });
            }
        }
    }
    let mut msgs = vec![msg("antivirus.xprotect", json!({ "version": x.version, "date": date }))];
    msgs.extend(tail_msg);
    let detail = if tail.is_empty() { base } else { format!("{base}, {tail}") };
    coded("antivirus", if stale { CheckStatus::Warn } else { CheckStatus::Ok }, clip(&detail), msgs)
}

// ── Linux ──

async fn password_from_config_files(r: &Round) -> Option<bool> {
    let main = r.read_file("/etc/ssh/sshd_config").await?;
    let mut files = r.list_dir("/etc/ssh/sshd_config.d").await.unwrap_or_default();
    files.retain(|f| f.ends_with(".conf"));
    files.sort();
    let mut extra = Vec::new();
    for file in files {
        if let Some(text) = r.read_file(&format!("/etc/ssh/sshd_config.d/{file}")).await.filter(|t| !t.is_empty()) {
            extra.push(text);
        }
    }
    // The included files stand in place of the `Include` line.
    let merged = match re!(r"(?im)^\s*Include(?-u:\b).*$").find(&main) {
        Some(include) => format!("{}{}{}", &main[..include.start()], replacement(&extra.join("\n"), include.as_str()), &main[include.end()..]),
        None => main.clone(),
    };
    Some(parse::sshd_config(&merged))
}

/// The `$` patterns `String.prototype.replace` expands in a replacement text.
fn replacement(with: &str, matched: &str) -> String {
    let mut out = String::new();
    let mut chars = with.chars().peekable();
    while let Some(c) = chars.next() {
        match (c, chars.peek()) {
            ('$', Some('$')) => {
                chars.next();
                out.push('$');
            }
            ('$', Some('&')) => {
                chars.next();
                out.push_str(matched);
            }
            _ => out.push(c),
        }
    }
    out
}

async fn linux_updates(r: &Round) -> SecurityCheck {
    let (auto, hist, apt, reboot) = tokio::join!(
        r.read_file("/var/log/security-autopatch.log"),
        r.read_file("/var/log/apt/history.log"),
        r.run(&["apt", "list", "--upgradable"]),
        r.env.io.mtime_ms("/var/run/reboot-required".into()),
    );
    let now = r.now();
    let calendar = r.env.calendar.as_ref();
    let last = auto.and_then(|a| parse::autopatch_log(&a, calendar)).max(hist.and_then(|h| parse::apt_history(&h, calendar)));
    if !ok(&apt) && last.is_none() {
        return unknown("updates", "Aggiornamenti", why_no_answer(&apt));
    }
    let pending = if ok(&apt) { parse::apt_security_pending(&apt.stdout) } else { 0 };
    if let Some(reboot) = reboot.filter(|at| now as f64 - at > REBOOT_WARN_MS as f64) {
        let days = (((now as f64 - reboot) / DAY_MS as f64).floor() as i64).max(0);
        let waiting = plural(days as usize, "giorno", "giorni");
        return coded("updates", CheckStatus::Warn, clip(&format!("Riavvio in attesa da {waiting} per gli aggiornamenti")), vec![msg("updates.rebootDays", json!({ "days": days }))]);
    }
    if pending > 0 && last.is_none_or(|l| now - l > PENDING_WARN_DAYS * DAY_MS) {
        let count = plural(pending, "aggiornamento", "aggiornamenti");
        let since = last.map(|l| days_between(now, l));
        let tail = since.map(|d| format!(" da {d} giorni")).unwrap_or_default();
        let message = match since {
            Some(days) => msg("updates.pendingSince", json!({ "n": pending, "days": days })),
            None => msg("updates.pending", json!({ "n": pending })),
        };
        return coded("updates", CheckStatus::Warn, clip(&format!("{count} di sicurezza in attesa{tail}")), vec![message]);
    }
    match last {
        Some(last) => last_security(r, last),
        None => plain("updates", CheckStatus::Ok, "Nessun aggiornamento di sicurezza in attesa", "updates.noneSecurity"),
    }
}

async fn linux_disk(r: &Round) -> SecurityCheck {
    let raw = r.read_file(&format!("{}/harness-sync.json", r.env.app_data_dir)).await;
    let declared = raw.filter(|t| !t.is_empty()).and_then(|t| serde_json::from_str::<Value>(&t).ok()).and_then(|v| parse::declared_private(&v));
    let Some(declared) = declared else {
        return plain("disk", CheckStatus::Info, "Disco di sistema non cifrato", "disk.systemPlain");
    };
    let crypt = r.read_file("/proc/mounts").await.map(|m| parse::gocryptfs_mounts(&m)).unwrap_or_default();
    let mounted = match &declared {
        Declared::Somewhere(_) => !crypt.is_empty(),
        Declared::Path(path) => crypt.iter().any(|m| m == path || path.starts_with(&format!("{m}/")) || m.ends_with(path.as_str())),
    };
    if mounted {
        plain("disk", CheckStatus::Ok, "Dati privati in cartella cifrata, aperta", "disk.privateOpen")
    } else {
        plain("disk", CheckStatus::Info, "Dati privati in cartella cifrata, chiusa", "disk.privateClosed")
    }
}

async fn linux_firewall(r: &Round, sockets: Option<&[firewall::ListenSocket]>) -> (Value, firewall::FirewallVerdict) {
    let (ufw, v4, v6, nft, addr) = tokio::join!(
        r.run(&["ufw", "status"]),
        r.run(&["iptables", "-S"]),
        r.run(&["ip6tables", "-S"]),
        r.run(&["nft", "list", "ruleset"]),
        r.run(&["ip", "-6", "addr"]),
    );
    let text = |a: &RunResult| ok(a).then(|| a.stdout.clone());
    let input = firewall::FirewallInputs { ufw: text(&ufw), iptables4: text(&v4), iptables6: text(&v6), nft: text(&nft) };
    let verdict = firewall::assess(&input, sockets, ok(&addr).then(|| firewall::has_global_ipv6(&addr.stdout)));
    if verdict.on {
        return (Value::Bool(true), verdict);
    }
    if ok(&v4) || ok(&v6) || ok(&nft) || ok(&ufw) {
        return (Value::Bool(false), verdict);
    }
    let conf = r.read_file("/etc/ufw/ufw.conf").await;
    let answer = conf.map_or(Value::from("unknown"), |c| Value::Bool(re!(r"(?im)^ENABLED=yes").is_match(&c)));
    (answer, verdict)
}

async fn linux_access(r: &Round) -> (SecurityCheck, Option<AccessFacts>) {
    let (sshd, ss) = tokio::join!(r.run(&["sshd", "-T"]), r.run(&["ss", "-ltnH"]));
    let sockets = ok(&ss).then(|| firewall::listen_sockets(&ss.stdout));
    let (fw, verdict) = linux_firewall(r, sockets.as_deref()).await;
    let mut password = ok(&sshd).then(|| parse::sshd_t(&sshd.stdout)).flatten();
    if password.is_none() {
        password = password_from_config_files(r).await;
    }
    let listens = sockets.as_ref().map(|s| s.iter().any(|s| s.port == 22));
    let open6: Vec<u32> = verdict.open6.iter().copied().filter(|p| *p != 22).collect();
    let ssh = match (listens, password) {
        (None, None) => SshAccess::Unknown { why: why_no_answer(&ss).into() },
        (Some(false), _) => SshAccess::Off,
        _ => SshAccess::On { password },
    };
    let ports = sockets.is_some().then(|| verdict.open4.iter().chain(&verdict.open6).copied().filter(|p| *p != 22).collect::<BTreeSet<_>>().into_iter().collect());
    let facts = AccessFacts {
        ssh,
        ports,
        ports6: sockets.is_some().then_some(open6),
        firewall: fw,
        firewall_by: Some(verdict.by.iter().map(|s| s.to_string()).collect()),
        ipv6_open: Some(verdict.ipv6_open),
        linux_server: true,
        provider_firewall: None,
    };
    (compose_access(&facts), Some(facts))
}

async fn failed_logins_last_day(r: &Round) -> Option<usize> {
    let calendar = r.env.calendar.as_ref();
    let journal = r.run(&["journalctl", "-u", "ssh", "-u", "sshd", "--since", "24 hours ago", "--no-pager", "--grep", parse::FAILED_LOGIN_PATTERN]).await;
    let nothing = |a: &RunResult| !a.missing && !a.timed_out && a.code == Some(1);
    let hidden = re!(r"(?i)not seeing messages from other users").is_match(&format!("{}{}", journal.stdout, journal.stderr));
    if !hidden && (ok(&journal) || (nothing(&journal) && re!(r"(?m)^-- No entries --$").is_match(&journal.stdout))) {
        return Some(parse::failed_logins(&journal.stdout, None, calendar));
    }
    let grep = r.run(&["grep", "-a", "-E", parse::FAILED_LOGIN_PATTERN, "/var/log/auth.log"]).await;
    if ok(&grep) {
        return Some(parse::failed_logins(&grep.stdout, Some(r.now() - DAY_MS), calendar));
    }
    (nothing(&grep) && js_trim(&grep.stdout).is_empty()).then_some(0)
}

async fn linux_antivirus(r: &Round) -> SecurityCheck {
    let Some(count) = failed_logins_last_day(r).await else {
        return unknown("antivirus", "Accessi falliti", "registri non leggibili da questo utente");
    };
    let sshd = r.run(&["sshd", "-T"]).await;
    let password = if ok(&sshd) { parse::sshd_t(&sshd.stdout) } else { password_from_config_files(r).await };
    let password_on = password == Some(true);
    let warn = count > FAILED_LOGINS_WARN || (password_on && count > 0);
    let attempts = plural(count, "tentativo", "tentativi");
    let (detail, code) = if password_on || warn {
        (format!("{attempts} di accesso in 24 ore"), "antivirus.attempts")
    } else {
        (format!("{attempts} di accesso respinti in 24 ore"), "antivirus.attemptsRejected")
    };
    coded("antivirus", if warn { CheckStatus::Warn } else { CheckStatus::Ok }, clip(&detail), vec![msg(code, json!({ "n": count }))])
}

// ── Windows ──

/// PowerShell without a profile, the script in base64: no quoting inside ssh or cmd.
pub fn powershell_argv(script: &str) -> Vec<String> {
    let body = format!("$ProgressPreference='SilentlyContinue'\n{script}");
    let bytes: Vec<u8> = body.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
    ["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand"].iter().map(|s| s.to_string()).chain([encoded]).collect()
}

pub const WINDOWS_UPDATES: &str = r"$ErrorActionPreference='SilentlyContinue'
Get-CimInstance Win32_QuickFixEngineering | Where-Object { $_.InstalledOn } | Sort-Object InstalledOn -Descending | Select-Object -First 8 | ForEach-Object { 'hotfix=' + $_.HotFixID + '|' + $_.Description + '|' + $_.InstalledOn.ToString('yyyy-MM-dd') }
'reboot=' + (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired')";

pub const WINDOWS_DISK: &str = "$ErrorActionPreference='Stop'
$d = $env:SystemDrive; if (-not $d) { $d = 'C:' }
'bitlocker=' + (New-Object -ComObject Shell.Application).NameSpace($d).Self.ExtendedProperty('System.Volume.BitLockerProtection')";

pub const WINDOWS_ACCESS: &str = r"$ErrorActionPreference='SilentlyContinue'
foreach ($f in Get-NetFirewallProfile) { 'fw=' + $f.Name + '|' + $f.Enabled }
Get-NetTCPConnection -State Listen | Where-Object { $_.LocalAddress -notin '127.0.0.1','::1' } | ForEach-Object { 'listen=' + $_.LocalPort }
$c = Join-Path $env:ProgramData 'ssh\sshd_config'
if (Test-Path $c) { 'sshd=present'; Get-Content $c | ForEach-Object { 'cfg=' + $_ } } else { 'sshd=absent' }";

pub const WINDOWS_ANTIVIRUS: &str = "$ErrorActionPreference='Stop'
$s = Get-MpComputerStatus
'av=' + $s.AntivirusEnabled + '|' + $s.RealTimeProtectionEnabled + '|' + $s.AntivirusSignatureLastUpdated.ToString('yyyy-MM-dd') + '|' + $s.AntivirusSignatureVersion
try { 'failed=' + @(Get-WinEvent -FilterHashtable @{LogName='Security';Id=4625;StartTime=(Get-Date).AddHours(-24)} -ErrorAction Stop).Count } catch { if ($_.FullyQualifiedErrorId -like 'NoMatchingEventsFound*') { 'failed=0' } else { 'failed=?' } }";

async fn powershell(r: &Round, script: &str) -> RunResult {
    r.run_within(powershell_argv(script), None).await
}

fn first<'a>(kv: &'a [(String, String)], key: &str) -> Option<&'a str> {
    kv.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str())
}

fn noon(r: &Round, date: &str) -> Option<i64> {
    super::jsdate::parse(&format!("{date}T12:00:00Z"), r.env.calendar.as_ref())
}

async fn win_updates(r: &Round) -> SecurityCheck {
    let answer = powershell(r, WINDOWS_UPDATES).await;
    if !ok(&answer) {
        return unknown("updates", "Aggiornamenti", why_no_answer(&answer));
    }
    let kv = parse::key_value_lines(&answer.stdout);
    let now = r.now();
    let last = kv
        .iter()
        .filter(|(k, _)| k == "hotfix")
        .filter_map(|(_, v)| {
            let mut parts = v.split('|');
            let (_, description, date) = (parts.next(), parts.next(), parts.next());
            if description != Some("Security Update") {
                return None;
            }
            noon(r, date?)
        })
        .max();
    let Some(last) = last else {
        return unknown("updates", "Aggiornamenti", "nessuna correzione di sicurezza registrata");
    };
    let date = r.short_date(last);
    if first(&kv, "reboot") == Some("True") {
        return coded("updates", CheckStatus::Warn, clip(&format!("Riavvio in attesa dopo l'aggiornamento del {date}")), vec![msg("updates.rebootAfter", json!({ "date": date }))]);
    }
    if now - last > WINDOWS_KB_WARN_DAYS * DAY_MS {
        let days = days_between(now, last);
        return coded("updates", CheckStatus::Warn, clip(&format!("Ultima correzione di sicurezza {days} giorni fa")), vec![msg("updates.lastFixAgo", json!({ "days": days }))]);
    }
    last_security(r, last)
}

async fn win_disk(r: &Round) -> SecurityCheck {
    let answer = powershell(r, WINDOWS_DISK).await;
    if !ok(&answer) {
        return unknown("disk", "Cifratura del disco", why_no_answer(&answer));
    }
    match first(&parse::key_value_lines(&answer.stdout), "bitlocker") {
        Some("1" | "6") => plain("disk", CheckStatus::Ok, "Disco cifrato (BitLocker acceso)", "disk.bitlockerOn"),
        Some("3" | "4") => plain("disk", CheckStatus::Warn, "Cifratura del disco in corso", "disk.encrypting"),
        Some("5") => plain("disk", CheckStatus::Warn, "Cifratura del disco sospesa", "disk.suspended"),
        Some("2" | "0") => plain("disk", CheckStatus::Warn, "Disco non cifrato (BitLocker spento)", "disk.bitlockerOff"),
        _ => unknown("disk", "Cifratura del disco", "risposta non riconosciuta"),
    }
}

async fn win_access(r: &Round) -> SecurityCheck {
    let answer = powershell(r, WINDOWS_ACCESS).await;
    if !ok(&answer) {
        return unknown("access", "Accessi e rete", why_no_answer(&answer));
    }
    let kv = parse::key_value_lines(&answer.stdout);
    let profiles: Vec<Option<&str>> = kv.iter().filter(|(k, _)| k == "fw").map(|(_, v)| v.split('|').nth(1)).collect();
    let firewall = if profiles.is_empty() { Value::from("unknown") } else { Value::Bool(profiles.iter().all(|p| *p == Some("True"))) };
    let ports: BTreeSet<u32> = kv.iter().filter(|(k, _)| k == "listen").filter_map(|(_, v)| v.parse().ok()).collect();
    let config = kv.iter().filter(|(k, _)| k == "cfg").map(|(_, v)| v.as_str()).collect::<Vec<_>>().join("\n");
    let ssh = if first(&kv, "sshd") == Some("absent") || !ports.contains(&22) { SshAccess::Off } else { SshAccess::On { password: Some(parse::sshd_config(&config)) } };
    compose_access(&AccessFacts {
        ssh,
        ports: Some(ports.into_iter().filter(|p| *p != 22).collect()),
        ports6: None,
        firewall,
        firewall_by: None,
        ipv6_open: None,
        linux_server: false,
        provider_firewall: None,
    })
}

async fn win_antivirus(r: &Round) -> SecurityCheck {
    let answer = powershell(r, WINDOWS_ANTIVIRUS).await;
    if !ok(&answer) {
        return unknown("antivirus", "Defender", why_no_answer(&answer));
    }
    let kv = parse::key_value_lines(&answer.stdout);
    let Some(av) = first(&kv, "av").filter(|a| !a.is_empty()) else {
        return unknown("antivirus", "Defender", "risposta non riconosciuta");
    };
    let parts: Vec<&str> = av.split('|').collect();
    let signed_at = parts.get(2).and_then(|d| noon(r, d));
    let stale = signed_at.is_some_and(|at| r.now() - at > SIGNATURE_WARN_DAYS * DAY_MS);
    let failed = first(&kv, "failed").filter(|f| !f.is_empty() && *f != "?").and_then(|f| f.parse::<usize>().ok());
    let tail = failed.map(|n| format!(", {}", plural(n, "accesso fallito", "accessi falliti"))).unwrap_or_default();
    let tail_msgs: Vec<CheckMsg> = failed.map(|n| msg("antivirus.failedLogins", json!({ "n": n }))).into_iter().collect();
    if parts.first() != Some(&"True") {
        return plain("antivirus", CheckStatus::Problem, "Defender spento", "antivirus.defenderOff");
    }
    if parts.get(1) != Some(&"True") {
        return plain("antivirus", CheckStatus::Problem, "Protezione in tempo reale spenta", "antivirus.realtimeOff");
    }
    let Some(signed_at) = signed_at else {
        // Bun builds a date from the unreadable text and throws: the round words it so.
        return unknown("antivirus", "Controllo", "lettura non riuscita");
    };
    let date = r.short_date(signed_at);
    let (status, detail, code) = if stale {
        (CheckStatus::Warn, format!("Firme di Defender ferme al {date}{tail}"), "antivirus.sigStale")
    } else {
        (CheckStatus::Ok, format!("Defender attivo, firme del {date}{tail}"), "antivirus.defenderOn")
    };
    let mut msgs = vec![msg(code, json!({ "date": date }))];
    msgs.extend(tail_msgs);
    coded("antivirus", status, clip(&detail), msgs)
}

// ── access: the single sentence ──

/// SSH key, open ports and firewall in one check, the worst part first.
pub fn compose_access(f: &AccessFacts) -> SecurityCheck {
    use CheckStatus::{Ok as Fine, Problem, Unknown, Warn};
    let mut parts: Vec<(CheckStatus, String, CheckMsg)> = Vec::new();
    let mut add = |status, text: &str, code: &str, params: Value| parts.push((status, text.to_string(), msg(code, params)));
    match &f.ssh {
        SshAccess::On { password: Some(true) } => add(Problem, "SSH accetta la password", "access.sshPassword", Value::Null),
        SshAccess::On { password: Some(false) } => add(Fine, "solo chiave SSH", "access.sshKeyOnly", Value::Null),
        SshAccess::Off => add(Fine, "accesso SSH spento", "access.sshOff", Value::Null),
        _ => add(Unknown, "SSH non verificabile", "access.sshUnverifiable", Value::Null),
    }
    let measured = f.provider_firewall.as_ref();
    let ports = measured.map(|m| &m.open).or(f.ports.as_ref());
    if measured.is_some_and(|m| m.open.is_empty()) {
        add(Fine, "firewall del provider: aperta solo la 22", "access.providerFirewall", Value::Null);
    } else if let Some(ports) = ports {
        match ports.iter().find(|p| RISKY_PORTS.contains(p)) {
            Some(port) => add(Warn, &format!("porta {port} aperta alla rete"), "access.riskyPort", json!({ "port": port })),
            None if ports.is_empty() => add(Fine, "nessuna porta aperta", "access.noPorts", Value::Null),
            None => add(Fine, &plural(ports.len(), "porta aperta", "porte aperte"), "access.ports", json!({ "n": ports.len() })),
        }
    }
    let no_ports = ports.is_some_and(|p| p.is_empty());
    if measured.is_some() && no_ports {
        // The provider's firewall already answered.
    } else if f.firewall == Value::Bool(true) {
        match f.firewall_by.as_ref().map(|by| by.join(", ")).filter(|by| !by.is_empty()) {
            Some(by) => add(Fine, &format!("firewall {by}"), "access.firewallOnBy", json!({ "by": by })),
            None => add(Fine, "firewall acceso", "access.firewallOn", Value::Null),
        }
    } else if f.firewall == Value::Bool(false) {
        add(if f.linux_server && no_ports { Fine } else { Warn }, "firewall spento", "access.firewallOff", Value::Null);
    } else if f.firewall == "unknown" && !(f.linux_server && no_ports) {
        add(Unknown, "firewall non leggibile", "access.firewallUnreadable", Value::Null);
    }
    if f.ipv6_open == Some(true) {
        add(Warn, "IPv6 pubblico senza filtro", "access.ipv6Open", Value::Null);
    }
    let status = worst_status(parts.iter().map(|p| p.0));
    parts.sort_by_key(|p| match p.0 {
        Problem => 0,
        Warn => 1,
        Fine => 2,
        _ => 3,
    });
    let text = parts.iter().map(|p| p.1.as_str()).collect::<Vec<_>>().join(", ");
    let mut chars = text.chars();
    let capital = chars.next().map(|c| c.to_uppercase().chain(chars).collect::<String>()).unwrap_or_default();
    coded("access", status, clip(&capital), parts.into_iter().map(|p| p.2).collect())
}

// ── the round ──

const KEYS: [&str; 4] = ["updates", "disk", "access", "antivirus"];

/// What a node reports when its build does not know the probe route.
pub fn probe_unavailable_report(now_ms: i64) -> MachineSecurityReport {
    let checks = KEYS.iter().map(|key| unknown(key, "Controllo", "il nodo ha una versione senza sonda di sicurezza")).collect();
    MachineSecurityReport { checked_at: now_ms.div_euclid(1000), status: CheckStatus::Unknown, checks, access_facts: None }
}

/// This machine's four probes in parallel, then the optional health checks.
pub async fn probe_machine_security(env: &ProbeEnv) -> MachineSecurityReport {
    let round = Round::new(env.clone());
    let r = &round;
    let mut facts = None;
    let mut checks = match env.platform.as_str() {
        "darwin" => {
            let (a, b, c, d) = tokio::join!(mac_updates(r), mac_disk(r), mac_access(r), mac_antivirus(r));
            vec![a, b, c, d]
        }
        "linux" => {
            let (a, b, (c, f), d) = tokio::join!(linux_updates(r), linux_disk(r), linux_access(r), linux_antivirus(r));
            facts = f;
            vec![a, b, c, d]
        }
        "win32" => {
            let (a, b, c, d) = tokio::join!(win_updates(r), win_disk(r), win_access(r), win_antivirus(r));
            vec![a, b, c, d]
        }
        _ => KEYS.iter().map(|key| unknown(key, "Controllo", "sistema non supportato")).collect(),
    };
    checks.extend(health_probes::optional_checks(r).await);
    MachineSecurityReport { checked_at: r.now().div_euclid(1000), status: worst_status(checks.iter().map(|c| c.status)), checks, access_facts: facts }
}
