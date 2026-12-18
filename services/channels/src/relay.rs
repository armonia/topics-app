//! On a `mac` machine the service opens no channel: WhatsApp, Discord and Telegram live on the main node, and two
//! WhatsApp devices at once are forbidden. What the Mac's own jobs announce is handed to the main node instead,
//! through a command named in `JARVIS_RELAY_CMD` (a JSON array, an address and never a secret), for example
//! `["ssh","main-node",".local/bin/jarvis-channels","send-to"]` (a non-interactive ssh has no ~/.local/bin on PATH:
//! the path is relative to the remote home). Each message calls it with
//! `<channel> <chat> [--thread T] --key <delivery id>` and the text on stdin: the main node deduplicates on the key,
//! so a retry after a crash does not arrive twice. Without the variable messages stay queued here (status pending).
use crate::channel::{Channel, Inbound, SendResult};
use async_trait::async_trait;
use tokio::io::AsyncWriteExt;
use tokio::sync::mpsc::UnboundedSender;

pub struct Relay {
    name: String,
    cmd: Vec<String>,
}

impl Relay {
    pub fn new(name: &str, cmd: Vec<String>) -> Self {
        Relay { name: name.to_string(), cmd }
    }

    /// The relay command from `JARVIS_RELAY_CMD`, if set and a non-empty JSON array of strings.
    pub fn from_env() -> Option<Vec<String>> {
        crate::envvar::var("JARVIS_RELAY_CMD").ok().and_then(|c| serde_json::from_str::<Vec<String>>(&c).ok()).filter(|c| !c.is_empty())
    }

    async fn forward(&self, chat: &str, text: &str, thread: Option<&str>, delivery: Option<&str>) -> SendResult {
        let (bin, base) = self.cmd.split_first().expect("non-empty relay command");
        let mut c = tokio::process::Command::new(bin);
        c.args(base).arg(&self.name).arg(chat);
        if let Some(t) = thread {
            c.args(["--thread", t]);
        }
        if let Some(k) = delivery {
            c.args(["--key", k]);
        }
        c.stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::piped()).kill_on_drop(true);
        let mut child = match c.spawn() {
            Ok(ch) => ch,
            Err(e) => return SendResult::err(format!("inoltro al principale non partito: {e}")),
        };
        if let Some(mut si) = child.stdin.take() {
            let _ = si.write_all(text.as_bytes()).await;
        }
        match tokio::time::timeout(std::time::Duration::from_secs(60), child.wait_with_output()).await {
            Ok(Ok(o)) if o.status.success() => SendResult::ok(),
            Ok(Ok(o)) => SendResult::err(format!("inoltro al principale uscito {}: {}", o.status, String::from_utf8_lossy(&o.stderr).trim())),
            Ok(Err(e)) => SendResult::err(format!("inoltro al principale: {e}")),
            Err(_) => SendResult::err("inoltro al principale: nessuna risposta in 60 s"),
        }
    }
}

#[async_trait]
impl Channel for Relay {
    fn name(&self) -> &str {
        &self.name
    }
    async fn start(&self, _inbox: UnboundedSender<Inbound>) -> Result<(), String> {
        Ok(())
    }
    async fn send(&self, chat: &str, text: &str, thread: Option<&str>) -> SendResult {
        self.forward(chat, text, thread, None).await
    }
    async fn send_once(&self, chat: &str, text: &str, thread: Option<&str>, delivery: &str) -> SendResult {
        self.forward(chat, text, thread, Some(delivery)).await
    }
    async fn stop(&self) {}
}

/// The Mac's heartbeat: the Mac's revisions and hub deliveries (board-notte, the delegation queue) run only there, so
/// the main node must know when the Mac has gone quiet. A `mac` service with a relay calls the same command every
/// `HEARTBEAT_EVERY` with this channel and an empty text; `send-to` on the main node records the instant in
/// `HEARTBEAT_FILE` and sends nothing. `jc health` there reads it (`health.rs`).
pub const HEARTBEAT_CHANNEL: &str = "_mac";
pub const HEARTBEAT_EVERY: std::time::Duration = std::time::Duration::from_secs(5 * 60);
pub const HEARTBEAT_FILE: &str = "mac-seen";

/// One heartbeat through the relay command; the error says why it did not arrive.
pub async fn heartbeat(cmd: &[String]) -> Result<(), String> {
    let r = Relay::new(HEARTBEAT_CHANNEL, cmd.to_vec()).forward("battito", "", None, None).await;
    if r.ok { Ok(()) } else { Err(r.error) }
}

/// The main node's side: the instant (ms) a heartbeat arrived, written whole (temp file, then rename).
pub fn record_heartbeat(home: &std::path::Path, now_ms: i64) -> std::io::Result<()> {
    let tmp = home.join(format!("{HEARTBEAT_FILE}.tmp"));
    std::fs::write(&tmp, now_ms.to_string())?;
    std::fs::rename(&tmp, home.join(HEARTBEAT_FILE))
}

/// The last heartbeat of the Mac, if one ever arrived here.
pub fn last_heartbeat(home: &std::path::Path) -> Option<i64> {
    std::fs::read_to_string(home.join(HEARTBEAT_FILE)).ok().and_then(|s| s.trim().parse().ok())
}
