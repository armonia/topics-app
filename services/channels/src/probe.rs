//! Synthetic end-to-end probes of the channels. A light probe (every `light_every_secs`) injects a marked message
//! from a configured probe sender into a test chat, through the real receive path, and measures how long the
//! service takes to put its reply on the wire (`TurnQueue::receive` answers it without the model). A full probe
//! (every `full_every_secs`) is an ordinary message that needs a real turn: it also proves Topics, the quota and
//! the model. A failure is read back to a cause (network, WhatsApp session, Discord gateway, Topics, quota) and
//! raised once per streak, with a recovery notice when the probe turns green again.
//! Nothing here is personal: the sender, the chats, the intervals and the alarm sinks come from `probe.json` in the
//! data folder, and an absent or empty file means no probes.
use crate::channel::Inbound;
use crate::store::{Db, note, now_ms};
use serde::Deserialize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tokio::sync::mpsc::UnboundedSender;

#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(default)]
pub struct Target {
    pub channel: String,
    pub account: String,
    pub chat: String,
    pub thread: Option<String>,
    /// `dm` or anything else (a group or a channel).
    pub chat_type: String,
}

impl Default for Target {
    fn default() -> Self {
        Self { channel: String::new(), account: "default".into(), chat: String::new(), thread: None, chat_type: "group".into() }
    }
}

impl Target {
    pub fn name(&self) -> String {
        format!("{}:{}", crate::channel::send_key(&self.channel, &self.account), self.chat)
    }
}

#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(default)]
pub struct Config {
    /// The id of the probe sender on the channel; the light answer only fires for this sender in a listed chat.
    pub user: String,
    /// What a probe message starts with.
    pub marker: String,
    pub light_every_secs: u64,
    pub full_every_secs: u64,
    pub light_timeout_secs: u64,
    pub full_timeout_secs: u64,
    /// Consecutive failures of one target and kind before the alarm.
    pub alarm_after: u32,
    /// Where an alarm entry goes (the «Ti aspetta» endpoint). Empty = nowhere.
    pub attention_url: String,
    /// A command that gets the alarm text as its last argument (a push notification). Empty = none.
    pub notify_argv: Vec<String>,
    pub targets: Vec<Target>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            user: String::new(),
            marker: "[probe]".into(),
            light_every_secs: 900,
            full_every_secs: 3600,
            light_timeout_secs: 60,
            full_timeout_secs: 300,
            alarm_after: 1,
            attention_url: String::new(),
            notify_argv: Vec::new(),
            targets: Vec::new(),
        }
    }
}

impl Config {
    pub fn load(home: &Path) -> Config {
        std::fs::read_to_string(home.join("probe.json")).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
    }
    pub fn enabled(&self) -> bool {
        !self.user.is_empty() && !self.targets.is_empty()
    }
}

static ACTIVE: Mutex<Option<Config>> = Mutex::new(None);

/// The service publishes its probe settings so the receive path can recognise a light probe.
pub fn set_active(cfg: Option<Config>) {
    *ACTIVE.lock().unwrap() = cfg;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Light,
    Full,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Light => "light",
            Kind::Full => "full",
        }
    }
}

/// The text of a light probe: the marker, `light`, the nonce. A full one carries `full` and asks for a short reply.
pub fn text_of(cfg: &Config, kind: Kind, nonce: &str) -> String {
    match kind {
        Kind::Light => format!("{} light {nonce}", cfg.marker),
        Kind::Full => format!("{} full {nonce} rispondi solo con la parola pong", cfg.marker),
    }
}

/// Origin of the reply to a light probe, so the prober finds it in the queue.
pub fn origin_of(nonce: &str) -> String {
    format!("probe:{nonce}")
}

/// The nonce of a light probe addressed to us, if `m` is one: right sender, listed chat, marker and `light`.
pub fn light_nonce(m: &Inbound) -> Option<String> {
    let guard = ACTIVE.lock().unwrap();
    let cfg = guard.as_ref().filter(|c| c.enabled())?;
    if m.user != cfg.user || !cfg.targets.iter().any(|t| t.channel == m.channel && t.chat == m.chat && t.thread == m.thread) {
        return None;
    }
    let rest = m.text.strip_prefix(cfg.marker.as_str())?.trim_start().strip_prefix("light ")?;
    Some(rest.split_whitespace().next()?.to_string())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Cause {
    Network,
    WhatsappSession,
    DiscordGateway,
    TopicsDown,
    Quota,
    NoAnswer,
    Unknown,
}

impl Cause {
    pub fn as_str(self) -> &'static str {
        match self {
            Cause::Network => "network",
            Cause::WhatsappSession => "whatsapp_session",
            Cause::DiscordGateway => "discord_gateway",
            Cause::TopicsDown => "topics_down",
            Cause::Quota => "quota",
            Cause::NoAnswer => "no_answer",
            Cause::Unknown => "unknown",
        }
    }
    /// What the person reads.
    pub fn label(self) -> &'static str {
        match self {
            Cause::Network => "rete: il canale non raggiunge il server",
            Cause::WhatsappSession => "sessione WhatsApp scollegata",
            Cause::DiscordGateway => "gateway Discord non connesso",
            Cause::TopicsDown => "Topics non risponde",
            Cause::Quota => "quota del modello esaurita",
            Cause::NoAnswer => "nessuna risposta nel tempo previsto",
            Cause::Unknown => "causa non riconosciuta",
        }
    }
}

/// Reads a failure back to its cause. `error` is what the transport said (empty when nothing came back at all);
/// `topics_up` is None when it was not asked (a light probe never touches Topics).
pub fn classify(channel: &str, error: &str, whatsapp_down: bool, topics_up: Option<bool>, quota_blocked: bool) -> Cause {
    let e = error.to_lowercase();
    let net = ["dns", "resolve", "network", "unreachable", "connection refused", "connection reset", "timed out", "tls", "no route"];
    if channel == "whatsapp" && (whatsapp_down || e.contains("not connected") || e.contains("disconnected")) {
        return Cause::WhatsappSession;
    }
    if channel == "discord" && (e.contains("gateway") || e.contains("not connected") || e.contains("shard")) {
        return Cause::DiscordGateway;
    }
    if net.iter().any(|n| e.contains(n)) {
        return Cause::Network;
    }
    if topics_up == Some(false) {
        return Cause::TopicsDown;
    }
    if quota_blocked {
        return Cause::Quota;
    }
    if error.is_empty() { Cause::NoAnswer } else { Cause::Unknown }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Record {
    pub target: String,
    pub kind: Kind,
    pub ok: bool,
    pub latency_ms: i64,
    pub cause: Option<Cause>,
    pub detail: String,
}

/// What an alarm sink receives.
#[derive(Debug, Clone, PartialEq)]
pub struct Alert {
    pub key: String,
    pub title: String,
    pub why: String,
    pub cleared: bool,
}

fn store(db: &Db, r: &Record) {
    let _ = db.lock().unwrap().execute(
        "INSERT INTO probes (t, target, kind, ok, latency_ms, cause, detail) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        (now_ms(), &r.target, r.kind.as_str(), r.ok as i64, r.latency_ms, r.cause.map(Cause::as_str), &r.detail),
    );
}

/// The last `n` outcomes of one target and kind, newest first.
fn recent(db: &Db, target: &str, kind: Kind, n: u32) -> Vec<bool> {
    let c = db.lock().unwrap();
    let Ok(mut q) = c.prepare("SELECT ok FROM probes WHERE target = ?1 AND kind = ?2 ORDER BY id DESC LIMIT ?3") else { return vec![] };
    q.query_map((target, kind.as_str(), n), |r| Ok(r.get::<_, i64>(0)? != 0)).into_iter().flatten().flatten().collect()
}

/// The history, newest first, one line each: for `jc probes`.
pub fn history(db: &Db, limit: u32) -> Vec<String> {
    let c = db.lock().unwrap();
    let Ok(mut q) = c.prepare("SELECT t, target, kind, ok, latency_ms, cause FROM probes ORDER BY id DESC LIMIT ?1") else { return vec![] };
    q.query_map([limit], |r| {
        let (t, target, kind, ok, ms, cause): (i64, String, String, i64, i64, Option<String>) = (r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?);
        let when = chrono::DateTime::from_timestamp_millis(t).map(|d| d.to_rfc3339()).unwrap_or_default();
        Ok(format!("{when} {target} {kind} {} {ms} ms{}", if ok != 0 { "ok" } else { "FAIL" }, cause.map(|c| format!(" ({c})")).unwrap_or_default()))
    })
    .into_iter()
    .flatten()
    .flatten()
    .collect()
}

pub struct Prober {
    pub home: PathBuf,
    pub db: Db,
    pub inbox: UnboundedSender<Inbound>,
}

impl Prober {
    /// One probe of one target. The message goes through `channel::pass` like any arrival, so the whole receive path runs.
    pub async fn run_once(&self, cfg: &Config, t: &Target, kind: Kind) -> Record {
        let started = now_ms();
        let nonce = format!("{started:x}");
        let text = text_of(cfg, kind, &nonce);
        crate::channel::pass(
            &self.inbox,
            Inbound {
                channel: t.channel.clone(),
                account: t.account.clone(),
                chat: t.chat.clone(),
                thread: t.thread.clone(),
                user: cfg.user.clone(),
                chat_type: if t.chat_type == "dm" { "dm" } else { "group" },
                text,
                mentioned: true,
                msg_id: Some(format!("probe-{nonce}")),
                ..Default::default()
            },
        );
        let limit = Duration::from_secs(if kind == Kind::Light { cfg.light_timeout_secs } else { cfg.full_timeout_secs });
        let (ok, error) = self.wait_reply(t, kind, &nonce, started, limit).await;
        let latency_ms = now_ms() - started;
        let cause = (!ok).then(|| self.read_cause(t, kind, &error));
        let detail = if ok { String::new() } else { error };
        let r = Record { target: t.name(), kind, ok, latency_ms, cause, detail };
        store(&self.db, &r);
        r
    }

    /// Polls the queue for the reply: sent = ok; a failed attempt = the transport's error, at once; nothing before
    /// the limit = silence. An unsent reply is revoked so a recovered channel does not deliver a stale probe.
    async fn wait_reply(&self, t: &Target, kind: Kind, nonce: &str, since: i64, limit: Duration) -> (bool, String) {
        let key = crate::channel::send_key(&t.channel, &t.account);
        let deadline = std::time::Instant::now() + limit;
        loop {
            let row: Option<(i64, String, i64, Option<String>)> = {
                let c = self.db.lock().unwrap();
                let (sql, p): (&str, String) = match kind {
                    Kind::Light => ("SELECT id, status, attempts, error FROM outbox WHERE origin = ?1 ORDER BY id DESC LIMIT 1", origin_of(nonce)),
                    Kind::Full => (
                        "SELECT id, status, attempts, error FROM outbox WHERE channel = ?1 AND chat = ?2 AND created >= ?3 AND origin NOT LIKE 'probe:%' ORDER BY id DESC LIMIT 1",
                        key.clone(),
                    ),
                };
                let r = match kind {
                    Kind::Light => c.query_row(sql, [&p], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))),
                    Kind::Full => c.query_row(sql, (&p, &t.chat, since), |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))),
                };
                r.ok()
            };
            if let Some((id, ref status, attempts, ref error)) = row {
                if status.as_str() == "sent" {
                    return (true, String::new());
                }
                if status.as_str() == "failed" || (attempts > 0 && error.is_some()) {
                    let _ = crate::outbox::revoke_unsent(&self.db, id);
                    return (false, error.clone().unwrap_or_default());
                }
            }
            if std::time::Instant::now() >= deadline {
                if let Some((id, ..)) = row {
                    let _ = crate::outbox::revoke_unsent(&self.db, id);
                }
                return (false, String::new());
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    fn read_cause(&self, t: &Target, kind: Kind, error: &str) -> Cause {
        let now = now_ms();
        let topics_up = (kind == Kind::Full).then(|| crate::engine::streaming_topics(&self.home).is_some());
        let blocked = [false, true].iter().any(|w| crate::quota::active(&self.db, crate::quota::path_of(*w), now).is_some());
        classify(&t.channel, error, crate::health::whatsapp_down(&self.home, now), topics_up, blocked)
    }

    /// A probe plus its alarm: fires once when the failures in a row reach `alarm_after`, and says so when it recovers.
    pub async fn cycle(&self, cfg: &Config, t: &Target, kind: Kind, sink: &mut (dyn FnMut(&Alert) + Send)) -> Record {
        let before = recent(&self.db, &t.name(), kind, cfg.alarm_after.max(1) + 1);
        let r = self.run_once(cfg, t, kind).await;
        let need = cfg.alarm_after.max(1) as usize;
        let key = format!("probe {} {}", t.name(), kind.as_str());
        if r.ok {
            if before.first() == Some(&false) && before.iter().take_while(|ok| !**ok).count() >= need {
                sink(&Alert { key, title: format!("Canale di nuovo raggiungibile: {}", t.name()), why: format!("La prova {} è tornata verde in {} ms.", kind.as_str(), r.latency_ms), cleared: true });
            }
        } else {
            let streak = 1 + before.iter().take_while(|ok| !**ok).count();
            if streak == need {
                let cause = r.cause.unwrap_or(Cause::Unknown);
                note(&self.db, "prova_fallita", &format!("{} {} {}", t.name(), kind.as_str(), cause.as_str()));
                sink(&Alert {
                    key,
                    title: format!("Jarvis non risponde su {}", t.name()),
                    why: format!("Prova {} fallita: {}. {}", kind.as_str(), cause.label(), r.detail),
                    cleared: false,
                });
            }
        }
        r
    }
}

/// The production sink: an entry in «Ti aspetta» and the notification command, both from the settings.
pub fn deliver(cfg: &Config, a: &Alert) {
    let text = format!("{}: {}", a.title, a.why);
    if !cfg.attention_url.is_empty() && !a.cleared {
        let body = serde_json::json!({"tipo": "decisione", "title": a.title, "why": a.why, "from": "jarvis", "key": a.key});
        let _ = crate::engine::call(&crate::engine::http(10), "POST", &cfg.attention_url, Some(&body));
    }
    if let Some((cmd, args)) = cfg.notify_argv.split_first() {
        let _ = std::process::Command::new(cmd).args(args).arg(&text).stdin(std::process::Stdio::null()).status();
    }
}

/// The service loop: each target and kind on its own interval, the first round after one interval so a restart
/// does not fire a burst.
pub async fn run_loop(prober: Prober, cfg: Config) {
    let mut last: std::collections::HashMap<(String, &'static str), i64> = std::collections::HashMap::new();
    let start = now_ms();
    loop {
        for t in &cfg.targets {
            for (kind, every) in [(Kind::Light, cfg.light_every_secs), (Kind::Full, cfg.full_every_secs)] {
                if every == 0 {
                    continue;
                }
                let at = last.entry((t.name(), kind.as_str())).or_insert(start);
                if now_ms() - *at < (every * 1000) as i64 {
                    continue;
                }
                *at = now_ms();
                let c = cfg.clone();
                prober.cycle(&cfg, t, kind, &mut |a| deliver(&c, a)).await;
            }
        }
        tokio::time::sleep(Duration::from_secs(5)).await;
    }
}
