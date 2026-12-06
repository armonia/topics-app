use crate::channel::{Channel, Inbound, SendResult};
use async_trait::async_trait;
use serde::Deserialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::mpsc::UnboundedSender;

/// Bot API di Telegram. Lo stesso codice serve la barra: il canale «finto» è Telegram verso il finto server di `tests/barra.rs`, solo su localhost.
pub struct Telegram {
    name: &'static str,
    base: String,
    agent: ureq::Agent,
    running: Arc<AtomicBool>,
    username: Arc<Mutex<Option<String>>>,
}

/// Il limite di Telegram per un messaggio di testo.
pub const MAX: usize = 4096;

impl Telegram {
    async fn send_parts(&self, chat: &str, text: &str, _thread: Option<&str>, delivery: Option<&str>) -> SendResult {
        // oltre 4096 caratteri Telegram rifiuta il messaggio intero (400): si spezza come su Discord
        let mut first = None;
        for (i, part) in crate::channels::discord::chunks(&crate::markup::whatsapp(text), MAX).into_iter().enumerate() {
            match self.call_with("sendMessage", serde_json::json!({ "chat_id": chat, "text": part }), delivery.map(|d| format!("{d}{i}"))).await {
                Ok(r) => {
                    first = first.or_else(|| r.pointer("/result/message_id").and_then(|v| v.as_i64()).map(|i| i.to_string()));
                }
                // chat sparita o bot bloccato: ritentare non serve
                Err(Some(c @ (400 | 403))) => return SendResult::permanent(format!("HTTP {c}")),
                Err(Some(c)) => return SendResult::err(format!("HTTP {c}")),
                Err(None) => return SendResult::err("rete"),
            }
        }
        first.map_or_else(SendResult::ok, SendResult::ok_id)
    }

    /// Una chiamata alla Bot API fuori dal runtime: Err(Some(codice)) se risponde con un errore, Err(None) se la rete manca.
    async fn call(&self, method: &str, body: serde_json::Value) -> Result<serde_json::Value, Option<u16>> {
        self.call_with(method, body, None).await
    }

    /// Con l'id di consegna in un'intestazione: Telegram non scarta i doppioni (un rinvio dopo un crash a metà invio
    /// arriva due volte) e la ignora; il canale finto della barra la usa come Discord usa il `nonce`.
    async fn call_with(&self, method: &str, body: serde_json::Value, delivery: Option<String>) -> Result<serde_json::Value, Option<u16>> {
        let (url, agent) = (format!("{}/{method}", self.base), self.agent.clone());
        let send = move || {
            let mut req = agent.post(url);
            if let Some(d) = delivery {
                req = req.header("X-Jarvis-Delivery", d);
            }
            req.send_json(body).and_then(|mut r| r.body_mut().read_json::<serde_json::Value>())
        };
        match tokio::task::spawn_blocking(send).await {
            Ok(Ok(v)) => Ok(v),
            Ok(Err(ureq::Error::StatusCode(c))) => Err(Some(c)),
            _ => Err(None),
        }
    }
}

#[derive(Deserialize)]
struct Updates {
    result: Vec<Update>,
}
#[derive(Deserialize)]
struct Update {
    update_id: i64,
    message: Option<Msg>,
}
#[derive(Deserialize)]
struct Msg {
    #[serde(default)]
    message_id: i64,
    text: Option<String>,
    caption: Option<String>,
    // le foto arrivano in più misure: l'ultima è la più grande
    #[serde(default)]
    photo: Vec<FileRef>,
    voice: Option<FileRef>,
    audio: Option<FileRef>,
    video: Option<FileRef>,
    document: Option<FileRef>,
    chat: Chat,
    from: From,
    reply_to_message: Option<Box<Msg>>,
}
#[derive(Deserialize, Clone)]
struct FileRef {
    file_id: String,
    mime_type: Option<String>,
    file_name: Option<String>,
}
#[derive(Deserialize)]
struct GetFile {
    result: FilePath,
}
#[derive(Deserialize)]
struct FilePath {
    file_path: String,
}

impl Msg {
    /// Il file da scaricare, con l'estensione di ripiego.
    fn file(&self) -> Option<(FileRef, &'static str)> {
        if let Some(p) = self.photo.last() {
            return Some((p.clone(), "jpg"));
        }
        [(&self.voice, "ogg"), (&self.audio, "mp3"), (&self.video, "mp4"), (&self.document, "bin")]
            .into_iter()
            .find_map(|(f, ext)| f.clone().map(|f| (f, ext)))
    }
}

/// Telegram non ha un modo JSON per caricare un file: il corpo multipart si scrive a mano.
fn multipart(fields: &[(&str, &str)], file_field: &str, file_name: &str, mime: &str, data: &[u8]) -> (String, Vec<u8>) {
    let boundary = format!("jarvischannels{}", crate::store::now_ms());
    let mut body = Vec::new();
    for (k, v) in fields {
        body.extend(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n").as_bytes());
    }
    let name = file_name.replace('"', "");
    body.extend(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{file_field}\"; filename=\"{name}\"\r\nContent-Type: {mime}\r\n\r\n").as_bytes());
    body.extend(data);
    body.extend(format!("\r\n--{boundary}--\r\n").as_bytes());
    (format!("multipart/form-data; boundary={boundary}"), body)
}

#[derive(Deserialize)]
struct Chat {
    id: i64,
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    title: Option<String>,
}
#[derive(Deserialize)]
struct From {
    id: i64,
    #[serde(default)]
    is_bot: bool,
    username: Option<String>,
    #[serde(default)]
    first_name: Option<String>,
    #[serde(default)]
    last_name: Option<String>,
}
#[derive(Deserialize)]
struct Me {
    result: From,
}

fn agent() -> ureq::Agent {
    ureq::Agent::config_builder().timeout_global(Some(Duration::from_secs(30))).build().into()
}

impl Telegram {
    pub fn fake_channel(base: &str) -> Result<Self, String> {
        let local = ["http://127.0.0.1:", "http://127.0.0.1/", "http://localhost:", "http://localhost/"];
        if !local.iter().any(|p| base.starts_with(p)) {
            return Err("il canale finto parla solo con localhost".into());
        }
        Ok(Self::with("finto", base.trim_end_matches('/')))
    }

    // il token arriva dalla config del nostro processo all'aggancio
    pub fn real(token: &str) -> Self {
        Self::with("telegram", &format!("https://api.telegram.org/bot{token}"))
    }

    fn with(name: &'static str, base: &str) -> Self {
        Self { name, base: base.into(), agent: agent(), running: Arc::new(AtomicBool::new(false)), username: Arc::default() }
    }
}

fn to_inbound(channel: &str, m: Msg, me: Option<&str>) -> Option<Inbound> {
    let has_file = m.file().is_some();
    let text = match m.text.or(m.caption) {
        Some(t) => t,
        None if has_file => String::new(),
        None => return None,
    };
    if me.is_some_and(|u| m.from.username.as_deref() == Some(u)) {
        return None;
    }
    let mentioned = me.is_some_and(|u| text.contains(&format!("@{u}")))
        || m.reply_to_message.as_ref().is_some_and(|r| me.is_some() && r.from.username.as_deref() == me);
    Some(Inbound {
        channel: channel.into(),
        account: "default".into(),
        chat: m.chat.id.to_string(),
        user: m.from.id.to_string(),
        chat_title: m.chat.title.clone(),
        user_name: [m.from.first_name.clone(), m.from.last_name.clone()].into_iter().flatten().reduce(|a, b| format!("{a} {b}")).or_else(|| m.from.username.clone()),
        chat_type: if m.chat.kind == "private" { "dm" } else { "group" },
        text,
        mentioned,
        from_bot: m.from.is_bot,
        msg_id: Some(m.message_id.to_string()),
        quoted_text: m.reply_to_message.as_ref().and_then(|r| r.text.clone().or_else(|| r.caption.clone())).map(|t| t.trim().to_string()).filter(|t| !t.is_empty()),
        ..Default::default()
    })
}

// i file stanno sotto /file/bot<token>/, non sotto /bot<token>/
fn download(agent: &ureq::Agent, base: &str, f: &FileRef) -> Option<Vec<u8>> {
    let path = agent.get(format!("{base}/getFile?file_id={}", f.file_id)).call().ok()?.body_mut().read_json::<GetFile>().ok()?.result.file_path;
    let url = format!("{}/{path}", base.replacen("/bot", "/file/bot", 1));
    agent.get(url).call().ok()?.body_mut().with_config().limit(50 * 1024 * 1024).read_to_vec().ok()
}

#[async_trait]
impl Channel for Telegram {
    fn name(&self) -> &str {
        self.name
    }

    fn capabilities(&self) -> crate::channel::Capabilities {
        crate::channel::Capabilities { edits: true, reacts: true }
    }

    async fn start(&self, inbox: UnboundedSender<Inbound>) -> Result<(), String> {
        self.running.store(true, Ordering::SeqCst);
        let (base, agent, running, username, name) = (self.base.clone(), self.agent.clone(), Arc::clone(&self.running), Arc::clone(&self.username), self.name);
        tokio::task::spawn_blocking(move || {
            let mut offset = 0;
            let mut last = 0;
            while running.load(Ordering::SeqCst) {
                // il prossimo getUpdates conferma tutto il giro: prima i messaggi passati devono essere su disco
                if !crate::channel::wait_stored(last, || running.load(Ordering::SeqCst)) {
                    break;
                }
                if username.lock().unwrap().is_none()
                    && let Ok(me) = agent.get(format!("{base}/getMe")).call().and_then(|mut r| r.body_mut().read_json::<Me>())
                {
                    *username.lock().unwrap() = me.result.username;
                }
                let got = agent.get(format!("{base}/getUpdates?offset={offset}&timeout=5")).call().and_then(|mut r| r.body_mut().read_json::<Updates>());
                let Ok(u) = got else {
                    std::thread::sleep(Duration::from_secs(2));
                    continue;
                };
                let me = username.lock().unwrap().clone();
                for u in u.result {
                    offset = u.update_id + 1;
                    let Some(m) = u.message else { continue };
                    let file = m.file();
                    if let Some(mut i) = to_inbound(name, m, me.as_deref()) {
                        if let Some((f, fallback)) = file {
                            match download(&agent, &base, &f) {
                                Some(bytes) => {
                                    let named = f.file_name.as_deref().and_then(|n| std::path::Path::new(n).extension()).and_then(|e| e.to_str()).map(str::to_string);
                                    let ext = named.unwrap_or_else(|| crate::media::ext_for(f.mime_type.as_deref(), fallback));
                                    i.media.extend(crate::media::save(&bytes, &ext));
                                }
                                None => eprintln!("{name}: allegato non scaricato"),
                            }
                        }
                        last = crate::channel::pass(&inbox, i);
                    }
                }
            }
        });
        Ok(())
    }

    async fn send(&self, chat: &str, text: &str, thread: Option<&str>) -> SendResult {
        self.send_parts(chat, text, thread, None).await
    }

    async fn send_once(&self, chat: &str, text: &str, thread: Option<&str>, delivery: &str) -> SendResult {
        self.send_parts(chat, text, thread, Some(delivery)).await
    }

    async fn show_activity(&self, chat: &str, _thread: Option<&str>, msg_id: Option<&str>, s: crate::channel::Activity) {
        use crate::channel::Activity;
        if matches!(s, Activity::Received | Activity::Typing) || (s == Activity::Working && msg_id.is_none()) {
            let _ = self.call("sendChatAction", serde_json::json!({ "chat_id": chat, "action": "typing" })).await;
        }
        // come su Discord, con le reazioni che Telegram ammette per i bot (lista chiusa, ReactionTypeEmoji di Bot API, letta
        // il 17/11): ✅, ❌ e ⏳ non ci sono. Per «lavoro in corso» la più vicina è 👨‍💻 (uno che ci sta lavorando); ✍ e ⚡
        // ci sono ma dicono «scrive» e «veloce». La reazione del bot sul messaggio è una sola: la nuova sostituisce la vecchia
        let emoji = match s {
            Activity::Received => "👀",
            Activity::Working => "👨\u{200d}💻",
            Activity::Done => "👍",
            Activity::Failed => "🤷",
            Activity::Typing => return,
        };
        if let Some(id) = msg_id.and_then(|m| m.parse::<i64>().ok()) {
            let body = serde_json::json!({ "chat_id": chat, "message_id": id, "reaction": [{ "type": "emoji", "emoji": emoji }] });
            let _ = self.call("setMessageReaction", body).await;
        }
    }

    // L'avanzamento del proprietario: un messaggio che si modifica e sparisce a lavoro finito, come su Discord.
    async fn progress(&self, chat: &str, _thread: Option<&str>, handle: Option<&str>, text: &str) -> Option<String> {
        let text: String = crate::markup::whatsapp(text).chars().take(MAX).collect();
        match handle {
            None => {
                let r = self.call("sendMessage", serde_json::json!({ "chat_id": chat, "text": text })).await.ok()?;
                r.pointer("/result/message_id").and_then(|v| v.as_i64()).map(|i| i.to_string())
            }
            Some(h) => {
                let id: i64 = h.parse().ok()?;
                // None anche sul 400 dello stesso testo di prima: chi chiama tiene il suo handle, e la risposta finale
                // che non riesce a sostituire l'avanzamento parte come messaggio nuovo
                self.call("editMessageText", serde_json::json!({ "chat_id": chat, "message_id": id, "text": text })).await.ok().map(|_| h.to_string())
            }
        }
    }

    async fn progress_end(&self, chat: &str, _thread: Option<&str>, handle: &str) {
        if let Ok(id) = handle.parse::<i64>() {
            let _ = self.call("deleteMessage", serde_json::json!({ "chat_id": chat, "message_id": id })).await;
        }
    }

    async fn send_file(&self, chat: &str, path: &str, caption: &str, _thread: Option<&str>) -> SendResult {
        let data = match std::fs::read(path) {
            Ok(d) => d,
            Err(e) => return SendResult::permanent(format!("{path}: {e}")),
        };
        // un video si guarda e un vocale si ascolta in chat, come le foto
        use crate::media::Kind;
        let (method, field) = match crate::media::kind_of(path) {
            Kind::Image => ("sendPhoto", "photo"),
            Kind::Video => ("sendVideo", "video"),
            Kind::Voice => ("sendVoice", "voice"),
            Kind::Audio => ("sendAudio", "audio"),
            Kind::Document => ("sendDocument", "document"),
        };
        let name = std::path::Path::new(path).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "file".into());
        let (ctype, body) = multipart(&[("chat_id", chat), ("caption", caption)], field, &name, crate::media::mime_of(path), &data);
        let (url, agent) = (format!("{}/{method}", self.base), self.agent.clone());
        match tokio::task::spawn_blocking(move || agent.post(url).header("Content-Type", ctype).send(&body[..])).await {
            Ok(Ok(mut r)) => r
                .body_mut()
                .read_json::<serde_json::Value>()
                .ok()
                .and_then(|v| v.pointer("/result/message_id").and_then(|v| v.as_i64()))
                .map_or_else(SendResult::ok, SendResult::ok_id),
            Ok(Err(ureq::Error::StatusCode(c @ (400 | 403)))) => SendResult::permanent(format!("HTTP {c}")),
            Ok(Err(e)) => SendResult::err(e),
            Err(e) => SendResult::err(e),
        }
    }

    async fn stop(&self) {
        self.running.store(false, Ordering::SeqCst);
    }
}
