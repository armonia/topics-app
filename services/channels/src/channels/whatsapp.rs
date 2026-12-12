use crate::channel::Inbound;
#[cfg(feature = "whatsapp")]
use crate::channel::{Channel, SendResult};
#[cfg(feature = "whatsapp")]
use async_trait::async_trait;
use std::path::Path;
#[cfg(feature = "whatsapp")]
use std::sync::Mutex;
#[cfg(feature = "whatsapp")]
use tokio::sync::mpsc::UnboundedSender;

pub struct Raw<'a> {
    pub chat: &'a str,
    pub sender: &'a str,
    // WhatsApp sempre più spesso manda l'id anonimo (@lid): il numero sta qui, e gli elenchi sono per numero
    pub sender_pn: Option<&'a str>,
    pub is_group: bool,
    pub from_me: bool,
    pub text: Option<&'a str>,
    pub mentions: &'a [String],
    pub quoted_from: Option<&'a str>,
    pub quoted_text: Option<&'a str>,
    // i nostri id (numero e @lid), per capire se siamo menzionati
    pub own: &'a [String],
    // foto, vocale, video o documento: entra anche senza testo
    pub has_media: bool,
    pub msg_id: &'a str,
    // una reazione: l'emoji e l'id del messaggio a cui si reagisce (senza testo, non è un messaggio)
    pub reaction: Option<(&'a str, &'a str)>,
}

fn user_part(jid: &str) -> &str {
    jid.split(['@', ':']).next().unwrap_or(jid)
}

/// Messaggio in arrivo → Inbound. Senza dipendenze dalla libreria: si prova anche senza la feature.
pub fn to_inbound(r: Raw) -> Option<Inbound> {
    if r.from_me || r.chat == "status@broadcast" {
        return None;
    }
    if let Some((emoji, on)) = r.reaction {
        let user = if r.is_group { r.sender_pn.filter(|p| p.ends_with("@s.whatsapp.net")).unwrap_or(r.sender) } else { r.sender_pn.unwrap_or(r.chat) };
        return Some(Inbound {
            channel: "whatsapp".into(),
            account: "default".into(),
            chat: r.chat.into(),
            user: user.into(),
            chat_type: if r.is_group { "group" } else { "dm" },
            msg_id: Some(on.into()),
            reaction: Some(emoji.into()),
            ..Default::default()
        });
    }
    let text = match r.text.filter(|t| !t.is_empty()) {
        Some(t) => t,
        None if r.has_media => "",
        None => return None,
    };
    let is_own = |j: &str| r.own.iter().any(|o| user_part(o) == user_part(j));
    let user = r.sender_pn.filter(|p| p.ends_with("@s.whatsapp.net")).unwrap_or(r.sender);
    Some(Inbound {
        channel: "whatsapp".into(),
        account: "default".into(),
        chat: r.chat.into(),
        user: if r.is_group { user.into() } else { r.sender_pn.unwrap_or(r.chat).into() },
        chat_type: if r.is_group { "group" } else { "dm" },
        text: text.into(),
        mentioned: r.mentions.iter().any(|m| is_own(m)) || r.quoted_from.is_some_and(is_own),
        quoted_text: r.quoted_text.map(str::trim).filter(|t| !t.is_empty()).map(Into::into),
        // per la spunta di lettura in un gruppo serve anche chi l'ha mandato
        msg_id: Some(if r.is_group { format!("{}|{}", r.msg_id, r.sender) } else { r.msg_id.into() }),
        ..Default::default()
    })
}

/// L'id del messaggio in arrivo: «id» in privato, «id|mittente» in un gruppo (vedi to_inbound).
pub fn split_msg_id(m: &str) -> (String, Option<String>) {
    match m.split_once('|') {
        Some((id, sender)) => (id.into(), Some(sender.into())),
        None => (m.into(), None),
    }
}

/// Un messaggio di una chat, per reagirgli, modificarlo o toglierlo: in un gruppo serve anche chi l'ha mandato.
#[cfg(feature = "whatsapp")]
fn message_ref<'a>(chat: &'a whatsapp_rust::Jid, id: &str, sender: Option<&'a whatsapp_rust::Jid>, from_me: bool) -> Result<whatsapp_rust::MessageRef<'a>, String> {
    let id = whatsapp_rust::MessageId::new(id).map_err(|e| format!("{e:?}"))?;
    whatsapp_rust::MessageRef::new(chat, id, sender, from_me).map_err(|e| format!("{e:?}"))
}

/// Un numero diventa un jid, un jid resta com'è.
pub fn to_jid(chat: &str) -> String {
    if chat.contains('@') { chat.into() } else { format!("{}@s.whatsapp.net", chat.trim_start_matches('+')) }
}

/// Il message id WhatsApp di una riga della coda, dal suo id di consegna: sempre lo stesso, nella forma dei client web
/// («3EB0» e esadecimale maiuscolo, 20 caratteri).
pub fn message_id_of(delivery: &str) -> String {
    format!("3EB0{:016X}", crate::detach_run::fnv1a(delivery.as_bytes()))
}

/// Le opzioni d'invio di una riga della coda: lo stesso message id a ogni tentativo. Vale per ogni tipo di messaggio,
/// testo, immagini, documenti e vocali (`send_message_with_options` prende un `Message` qualunque).
#[cfg(feature = "whatsapp")]
fn once_options(delivery: &str) -> whatsapp_rust::SendOptions {
    match whatsapp_rust::MessageId::new(message_id_of(delivery)) {
        Ok(id) => whatsapp_rust::SendOptions::default().with_message_id(id),
        Err(_) => whatsapp_rust::SendOptions::default(),
    }
}

/// Un invio a un gruppo che è fallito su una richiesta al server (IQ) e che vale la pena riprovare dopo aver
/// risolto i membri per LID. Il 12/12 il primo messaggio in un gruppo nuovo falliva sempre con «IQ request failed:
/// … code=400, text=bad-request»: whatsapp-rust (f077a5d) chiede la chiave del telefono di un membro mai risolto
/// sotto il suo NUMERO, e dal 07/12 il server rifiuta quella forma. Lo stesso membro chiesto per LID passa.
fn group_send_needs_lid_warmup(chat: &str, error: &str) -> bool {
    chat.ends_with("@g.us") && error.starts_with("IQ request failed")
}

/// I membri di un gruppo da risolvere per LID: chi ne ha uno (in un gruppo lid è l'id stesso, in uno pn sta accanto).
fn lid_members(members: impl IntoIterator<Item = (String, Option<String>)>) -> Vec<String> {
    let mut out: Vec<String> = members
        .into_iter()
        .filter_map(|(jid, lid)| lid.filter(|l| l.ends_with("@lid")).or_else(|| jid.ends_with("@lid").then_some(jid)))
        .collect();
    out.sort();
    out.dedup();
    out
}

/// Chiede i dispositivi dei membri del gruppo per LID: la libreria li salva, e il nuovo tentativo d'invio li trova
/// già risolti invece di rifare la richiesta per numero che il server rifiuta. Torna quanti membri ha chiesto.
#[cfg(feature = "whatsapp")]
async fn warm_group_members_by_lid(client: &whatsapp_rust::Client, group: &whatsapp_rust::Jid) -> Result<usize, String> {
    let meta = client.groups().fetch_metadata(group).await.map_err(|e| e.to_string())?;
    let lids: Vec<whatsapp_rust::Jid> = lid_members(meta.participants.iter().map(|p| (p.jid.to_string(), p.lid.as_ref().map(|l| l.to_string()))))
        .iter()
        .filter_map(|l| l.parse().ok())
        .collect();
    if lids.is_empty() {
        return Ok(0);
    }
    client.signal().get_user_devices(&lids).await.map_err(|e| e.to_string())?;
    Ok(lids.len())
}

/// Un invio, e per un gruppo che fallisce su una IQ un secondo tentativo dopo aver risolto i membri per LID.
/// Lo stesso message id a entrambi i tentativi (lo mette chi chiama nelle opzioni): niente doppioni.
#[cfg(feature = "whatsapp")]
async fn send_with_group_retry<T, E, Fut>(client: &whatsapp_rust::Client, jid: &whatsapp_rust::Jid, send: impl Fn() -> Fut) -> Result<T, E>
where
    E: std::fmt::Display,
    Fut: std::future::Future<Output = Result<T, E>>,
{
    let first = send().await;
    let chat = jid.to_string();
    match &first {
        Err(e) if group_send_needs_lid_warmup(&chat, &e.to_string()) => {}
        _ => return first,
    }
    match warm_group_members_by_lid(client, jid).await {
        Ok(0) => first,
        Ok(n) => {
            eprintln!("whatsapp: {chat}: invio fallito su una IQ, {n} membri risolti per LID, riprovo");
            send().await
        }
        Err(e) => {
            eprintln!("whatsapp: {chat}: membri non risolti per LID: {e}");
            first
        }
    }
}

/// Una chat a cui si può scrivere: un numero (col + o senza) o un id che il canale usa (…@s.whatsapp.net, …@lid,
/// …@g.us). Un nome diventava «Owner@s.whatsapp.net», che WhatsApp non rifiuta e non consegna: il 06/11 un
/// messaggio è rimasto in coda 12 ore, 27 tentativi da 90 s l'uno.
pub fn check_chat(chat: &str) -> Result<(), String> {
    let (user, server) = chat.split_once('@').unwrap_or((chat.strip_prefix('+').unwrap_or(chat), "s.whatsapp.net"));
    // i gruppi vecchi hanno il trattino (393331234567-1500000000@g.us), un dispositivo i due punti (39331:5@…)
    let digits = user.split(['-', ':']).all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()));
    if digits && matches!(server, "s.whatsapp.net" | "lid" | "g.us") {
        return Ok(());
    }
    Err(format!(
        "«{chat}» non è una chat WhatsApp: serve il numero (393331234567) o l'id del canale (…@s.whatsapp.net, …@lid, …@g.us); `jc chats {}` cerca quelle conosciute per nome",
        user.to_lowercase()
    ))
}

/// Il segnale per la salute dei canali, accanto alla sessione: `whatsapp-connected` c'è finché la sessione è viva,
/// `whatsapp-disconnected` dice da quando non lo è. Una caduta tiene l'ora della prima volta, così i giri dopo non la
/// ringiovaniscono e la salute sa se è un collegamento in corso (avvio, riconnessione) o un canale fermo.
pub fn set_link(dir: &Path, up: bool) -> bool {
    let (on, off) = (dir.join("whatsapp-connected"), dir.join("whatsapp-disconnected"));
    if up {
        let came_up = !on.exists();
        if came_up {
            let _ = std::fs::write(&on, crate::store::now_ms().to_string());
        }
        let _ = std::fs::remove_file(&off);
        return came_up;
    } else {
        let _ = std::fs::remove_file(&on);
        if let Ok(mut f) = std::fs::OpenOptions::new().write(true).create_new(true).open(&off) {
            use std::io::Write;
            let _ = write!(f, "{}", crate::store::now_ms());
        }
        false
    }
}

/// The session came back up: whatever waited in the queue for it leaves now, not at its retry time.
fn link_up(dir: &Path, db: &Option<crate::store::Db>) {
    let came_up = !dir.join("whatsapp-connected").exists();
    set_link_noted(dir, true, db.as_ref());
    if came_up {
        if let Some(db) = db {
            crate::outbox::release_channel(db, "whatsapp");
        }
    }
}

/// `set_link` plus one log event per transition (not per call): `whatsapp_caduto` when it goes from connected to not
/// connected, `whatsapp_ripreso` (with how long it was down) when it comes back. 26/11: the link fell with the Mac asleep and
/// nothing in the log said when, so the 6 hours of silence had no start and no end.
pub fn set_link_noted(dir: &Path, up: bool, db: Option<&crate::store::Db>) {
    let (on, off) = (dir.join("whatsapp-connected"), dir.join("whatsapp-disconnected"));
    let was_up = on.exists();
    let down_since = std::fs::read_to_string(&off).ok().and_then(|s| s.trim().parse::<i64>().ok());
    set_link(dir, up);
    let Some(db) = db else { return };
    if was_up && !up {
        crate::store::note(db, "whatsapp_caduto", "connesso -> non connesso");
    } else if up && !was_up && down_since.is_some() {
        let secs = (crate::store::now_ms() - down_since.unwrap_or(0)).max(0) / 1000;
        crate::store::note(db, "whatsapp_ripreso", &format!("non connesso -> connesso, giù da {secs} s"));
    }
}

#[cfg(feature = "whatsapp")]
pub struct WhatsApp {
    store: String,
    // numero dell'account, solo per il primo abbinamento col codice a 8 caratteri
    number: Option<String>,
    // l'handle va tenuto: buttarlo via ferma il bot
    bot: Mutex<Option<whatsapp_rust::prelude::BotHandle>>,
    // titoli dei gruppi: una domanda al server per gruppo, non una per messaggio
    titles: std::sync::Arc<Mutex<std::collections::HashMap<String, String>>>,
    // dove scrivere le ricevute di consegna e lettura; senza, si ignorano
    db: Option<crate::store::Db>,
    // il guardiano del segnale `whatsapp-connected`
    watch: Mutex<Option<tokio::task::JoinHandle<()>>>,
    // le chiamate con Gemini Live; senza, le chiamate squillano solo sul telefono di Jarvis come prima
    #[cfg(feature = "voce")]
    voice: Option<std::sync::Arc<crate::voice::Voice>>,
}

#[cfg(feature = "whatsapp")]
impl WhatsApp {
    pub fn new(store: &str, number: Option<&str>) -> Result<Self, String> {
        Ok(Self {
            store: store.into(),
            number: number.map(|n| n.trim_start_matches('+').into()),
            bot: Mutex::new(None),
            titles: Default::default(),
            db: None,
            watch: Mutex::new(None),
            #[cfg(feature = "voce")]
            voice: None,
        })
    }

    #[cfg(feature = "voce")]
    pub fn with_voice(mut self, v: crate::voice::Voice) -> Self {
        self.voice = Some(std::sync::Arc::new(v));
        self
    }

    pub fn with_db(mut self, db: crate::store::Db) -> Self {
        self.db = Some(db);
        self
    }

    /// Un file con la sua didascalia; con `delivery` il message id è quello fisso della riga della coda.
    async fn send_media(&self, chat: &str, path: &str, caption: &str, delivery: Option<&str>) -> SendResult {
        use crate::media::Kind;
        use whatsapp_rust::media::{AudioOptions, DocumentOptions, ImageOptions, VideoOptions, audio_message, document_message, image_message, video_message};
        use whatsapp_rust::wacore::download::MediaType;
        if let Err(e) = check_chat(chat) {
            return SendResult::permanent(e);
        }
        let Some(client) = self.bot.lock().unwrap().as_ref().map(|b| b.client()) else { return SendResult::err("non connesso") };
        let jid: whatsapp_rust::Jid = match to_jid(chat).parse() {
            Ok(j) => j,
            Err(e) => return SendResult::permanent(format!("jid non valido: {e:?}")),
        };
        let caption = (!caption.is_empty()).then(|| crate::markup::whatsapp(caption));
        // le immagini e i video si vedono in chat, i vocali si ascoltano; il resto arriva come documento col suo nome.
        // Il 03/11 i video arrivavano come file: c'erano solo immagini e documenti.
        let kind = crate::media::kind_of(path);
        let video = if kind == Kind::Video { Some(crate::media::prepare_video(path).await) } else { None };
        let src = video.as_ref().map_or(path, |v| v.path.as_str());
        let data = match std::fs::read(src) {
            Ok(d) => d,
            Err(e) => return SendResult::permanent(format!("{src}: {e}")),
        };
        if src != path {
            let _ = std::fs::remove_file(src);
        }
        let mime = crate::media::mime_of(src).to_string();
        let media_type = match kind {
            Kind::Image => MediaType::Image,
            Kind::Video => MediaType::Video,
            Kind::Voice | Kind::Audio => MediaType::Audio,
            Kind::Document => MediaType::Document,
        };
        let up = match client.upload(data, media_type, Default::default()).await {
            Ok(u) => u,
            Err(e) => return SendResult::err(e),
        };
        let msg = match kind {
            // le opzioni non si costruiscono più con `{ .. }` (non_exhaustive): si parte dal default
            Kind::Image => {
                let mut o = ImageOptions::default();
                (o.caption, o.mimetype) = (caption, Some(mime));
                image_message(up, o)
            }
            Kind::Video => {
                let v = video.unwrap();
                let mut o = VideoOptions::default();
                (o.caption, o.mimetype, o.jpeg_thumbnail, o.duration_seconds) = (caption, Some(mime), v.thumb, v.seconds);
                video_message(up, o)
            }
            Kind::Voice => {
                let mut o = AudioOptions::default();
                (o.mimetype, o.ptt) = (Some("audio/ogg; codecs=opus".into()), Some(true));
                audio_message(up, o)
            }
            Kind::Audio => {
                let mut o = AudioOptions::default();
                o.mimetype = Some(mime);
                audio_message(up, o)
            }
            Kind::Document => {
                let mut o = DocumentOptions::default();
                let name = Path::new(path).file_name().map(|n| n.to_string_lossy().into_owned());
                (o.caption, o.mimetype, o.file_name) = (caption, Some(mime), name);
                document_message(up, o)
            }
        };
        let send = || client.send(whatsapp_rust::SendRequest::new(&jid, msg.clone()).with_options(delivery.map(once_options).unwrap_or_default()));
        match send_with_group_retry(&client, &jid, send).await {
            Ok(r) => SendResult::ok_id(r.message_id.to_string()),
            Err(e) => SendResult::err(e),
        }
    }
}

#[cfg(feature = "whatsapp")]
#[async_trait]
impl Channel for WhatsApp {
    fn name(&self) -> &str {
        "whatsapp"
    }

    // modifica (nei primi 15 minuti, poi la modifica non riesce e resta il messaggio com'è) e toglie i messaggi, e reagisce
    fn capabilities(&self) -> crate::channel::Capabilities {
        crate::channel::Capabilities { edits: true, reacts: true }
    }

    async fn start(&self, inbox: UnboundedSender<Inbound>) -> Result<(), String> {
        use whatsapp_rust::prelude::*;
        // senza sessione salvata si abbina: il codice va in un file accanto, da inserire sul telefono
        let first = !std::path::Path::new(&self.store).exists();
        let backend = SqliteStore::open(&self.store).await.map_err(|e| e.to_string())?;
        let code_file = std::path::Path::new(&self.store).with_file_name("whatsapp-codice.txt");
        // segnale per il taglio e per lo stato dei canali (`set_link`): all'avvio la sessione non è ancora viva, e da
        // adesso si sta collegando. Prima il segnale spariva e basta, e una salute che girava in quei secondi diceva
        // «WhatsApp scollegato» a ogni riavvio (06/11, 23:20)
        let dir = std::path::Path::new(&self.store).parent().map(Path::to_path_buf).unwrap_or_default();
        set_link(&dir, false);
        let (on, off, gone) = (dir.clone(), dir.clone(), dir);
        let (db_on, db_off, db_gone) = (self.db.clone(), self.db.clone(), self.db.clone());
        let mut builder = Bot::builder()
            .with_backend(backend)
            .on_qr_code(|code, _| async move { eprintln!("whatsapp: codice QR\n{code}") })
            .on_connected(move |_| {
                let (d, db) = (on.clone(), db_on.clone());
                async move { link_up(&d, &db) }
            })
            .on_logged_out(move |_| {
                let (d, db) = (off.clone(), db_off.clone());
                async move {
                    eprintln!("whatsapp: dispositivo scollegato dal telefono");
                    set_link_noted(&d, false, db.as_ref());
                }
            })
            // la sessione può cadere senza che il telefono scolleghi niente (04/11, «client is not connected» per 9 minuti):
            // il segnale va via a ogni caduta e torna a ogni connessione, così lo stato dei canali dice la verità
            .on_event_for(&[EventKind::Disconnected], {
                let gone = gone.clone();
                move |_, _| {
                    let (d, db) = (gone.clone(), db_gone.clone());
                    async move { set_link_noted(&d, false, db.as_ref()) }
                }
            })
            .on_pair_code(move |code, _| {
                let f = code_file.clone();
                async move {
                    eprintln!("whatsapp: codice di abbinamento {code}");
                    let _ = std::fs::write(f, &code);
                }
            });
        if let (true, Some(n)) = (first, &self.number) {
            builder = builder.with_pair_code(whatsapp_rust::pair_code::PairCodeOptions { phone_number: n.clone(), ..Default::default() });
        }
        if let Some(db) = self.db.clone() {
            use whatsapp_rust::wacore::types::presence::ReceiptType;
            builder = builder.on_event_for(&[EventKind::Receipt], move |ev, _| {
                let db = db.clone();
                async move {
                    let Event::Receipt(r) = &*ev else { return };
                    let kind = match r.r#type {
                        ReceiptType::Delivered => crate::store::ReceiptKind::Delivered,
                        ReceiptType::Read | ReceiptType::Played => crate::store::ReceiptKind::Read,
                        _ => return,
                    };
                    let t = r.timestamp.timestamp_millis();
                    for id in &r.message_ids {
                        crate::store::receipt(&db, "whatsapp", id, kind, t);
                    }
                }
            });
        }
        #[cfg(feature = "voce")]
        if let Some(v) = self.voice.clone() {
            v.set_inbox(inbox.clone());
            builder = builder.on_event_for(&[EventKind::IncomingCall], move |ev, client| {
                let v = std::sync::Arc::clone(&v);
                async move {
                    if let Event::IncomingCall(c) = &*ev {
                        v.on_signal(client, (**c).clone()).await;
                    }
                }
            });
        }
        let titles = std::sync::Arc::clone(&self.titles);
        let bot = builder
            .on_message(move |ctx| {
                let inbox = inbox.clone();
                let titles = std::sync::Arc::clone(&titles);
                async move {
                    let s = &ctx.info.source;
                    let own: Vec<String> = [ctx.client.pn(), ctx.client.lid()].into_iter().flatten().map(|j| j.to_string()).collect();
                    let base = ctx.message.get_base_message();
                    let info = base.extended_text_message.as_option().and_then(|e| e.context_info.as_option());
                    let mentions: Vec<String> = info.map(|i| i.mentioned_jid.clone()).unwrap_or_default();
                    let quoted = info.and_then(|i| i.participant.clone());
                    let quoted_text = info.and_then(|i| i.quoted_message.as_option()).and_then(|q| q.text_content().or(q.get_caption())).map(str::to_string);
                    let (chat, sender) = (s.chat.to_string(), s.sender.to_string());
                    let pn = s.sender_alt.as_ref().map(|j| j.to_string());
                    let raw = Raw {
                        chat: &chat,
                        sender: &sender,
                        sender_pn: pn.as_deref(),
                        is_group: s.is_group,
                        from_me: s.is_from_me,
                        // la didascalia di una foto è il suo testo
                        text: ctx.message.text_content().or(ctx.message.get_caption()),
                        mentions: &mentions,
                        quoted_from: quoted.as_deref(),
                        quoted_text: quoted_text.as_deref(),
                        own: &own,
                        msg_id: &ctx.info.id,
                        reaction: base.reaction_message.as_option().and_then(|x| Some((x.text.as_deref().filter(|t| !t.is_empty())?, x.key.as_option()?.id.as_deref()?))),
                        has_media: base.image_message.is_set() || base.audio_message.is_set() || base.video_message.is_set() || base.document_message.is_set(),
                    };
                    let Some(mut m) = to_inbound(raw) else { return };
                    // senza il nome l'agente vedeva solo il numero e non riconosceva Dario nel gruppo di Acme Impianti (03/11)
                    m.user_name = Some(ctx.info.push_name.trim().to_string()).filter(|n| !n.is_empty());
                    if s.is_group {
                        let known = titles.lock().unwrap().get(&chat).cloned();
                        m.chat_title = match known {
                            Some(t) => Some(t),
                            None => match ctx.client.groups().fetch_metadata(&s.chat).await {
                                Ok(g) if g.subject.as_deref().is_some_and(|t| !t.trim().is_empty()) => {
                                    let t = g.subject.as_deref().unwrap_or_default().trim().to_string();
                                    titles.lock().unwrap().insert(chat.clone(), t.clone());
                                    Some(t)
                                }
                                _ => None,
                            },
                        };
                    }
                    let got = if let Some(x) = base.image_message.as_option() {
                        Some((ctx.client.download(x, Default::default()).await, crate::media::ext_for(x.mimetype.as_deref(), "jpg")))
                    } else if let Some(x) = base.audio_message.as_option() {
                        Some((ctx.client.download(x, Default::default()).await, crate::media::ext_for(x.mimetype.as_deref(), "ogg")))
                    } else if let Some(x) = base.video_message.as_option() {
                        Some((ctx.client.download(x, Default::default()).await, crate::media::ext_for(x.mimetype.as_deref(), "mp4")))
                    } else if let Some(x) = base.document_message.as_option() {
                        let ext = x.file_name.as_deref().and_then(|f| std::path::Path::new(f).extension()).and_then(|e| e.to_str()).map(str::to_string);
                        Some((ctx.client.download(x, Default::default()).await, ext.unwrap_or_else(|| crate::media::ext_for(x.mimetype.as_deref(), "bin"))))
                    } else {
                        None
                    };
                    match got {
                        Some((Ok(bytes), ext)) => m.media.extend(crate::media::save(&bytes, &ext)),
                        Some((Err(e), _)) => eprintln!("whatsapp: allegato non scaricato: {e:?}"),
                        None => {}
                    }
                    let _ = inbox.send(m);
                }
            })
            .build()
            .await
            .map_err(|e| e.to_string())?;
        // la libreria si riconnette da sola; si ferma solo se il telefono scollega il dispositivo
        let handle = bot.spawn();
        // `Disconnected` non arriva quando è la libreria a riconnettersi (socket morto, tentativi falliti): il segnale
        // si allinea allo stato vero ogni 15 secondi, altrimenti la salute non vede un WhatsApp fermo a sessione viva
        let (client, dir) = (handle.client(), std::path::Path::new(&self.store).parent().map(Path::to_path_buf).unwrap_or_default());
        let db = self.db.clone();
        *self.watch.lock().unwrap() = Some(tokio::spawn(async move {
            loop {
                tokio::time::sleep(std::time::Duration::from_secs(15)).await;
                if client.is_socket_connected() && client.is_logged_in() {
                    link_up(&dir, &db);
                } else {
                    set_link_noted(&dir, false, db.as_ref());
                }
            }
        }));
        *self.bot.lock().unwrap() = Some(handle);
        Ok(())
    }

    async fn send(&self, chat: &str, text: &str, _thread: Option<&str>) -> SendResult {
        // prima della connessione: un destinatario sbagliato resta sbagliato anche a canale vivo, non si ritenta
        if let Err(e) = check_chat(chat) {
            return SendResult::permanent(e);
        }
        let Some(client) = self.bot.lock().unwrap().as_ref().map(|b| b.client()) else { return SendResult::err("non connesso") };
        let jid: whatsapp_rust::Jid = match to_jid(chat).parse() {
            Ok(j) => j,
            Err(e) => return SendResult::permanent(format!("jid non valido: {e:?}")),
        };
        let body = crate::markup::whatsapp(text);
        match send_with_group_retry(&client, &jid, || client.send_text(jid.clone(), body.clone())).await {
            Ok(r) => SendResult::ok_id(r.message_id),
            Err(e) => SendResult::err(e),
        }
    }

    // l'id del messaggio lo dà la coda, uguale a ogni tentativo: un rinvio dopo un crash a metà invio ha lo stesso id, e
    // WhatsApp (server e telefoni) tiene un messaggio per id
    async fn send_once(&self, chat: &str, text: &str, _thread: Option<&str>, delivery: &str) -> SendResult {
        use whatsapp_rust::wacore::proto_helpers::MessageBuilderExt;
        if let Err(e) = check_chat(chat) {
            return SendResult::permanent(e);
        }
        let Some(client) = self.bot.lock().unwrap().as_ref().map(|b| b.client()) else { return SendResult::err("non connesso") };
        let jid: whatsapp_rust::Jid = match to_jid(chat).parse() {
            Ok(j) => j,
            Err(e) => return SendResult::permanent(format!("jid non valido: {e:?}")),
        };
        let msg = whatsapp_rust::waproto::whatsapp::Message::text(crate::markup::whatsapp(text));
        let send = || client.send(whatsapp_rust::SendRequest::new(&jid, msg.clone()).with_options(once_options(delivery)));
        match send_with_group_retry(&client, &jid, send).await {
            Ok(r) => SendResult::ok_id(r.message_id.to_string()),
            Err(e) => SendResult::err(e),
        }
    }

    async fn show_activity(&self, chat: &str, _thread: Option<&str>, msg_id: Option<&str>, s: crate::channel::Activity) {
        use crate::channel::Activity;
        let Some(client) = self.bot.lock().unwrap().as_ref().map(|b| b.client()) else { return };
        let Ok(jid) = to_jid(chat).parse::<whatsapp_rust::Jid>() else { return };
        // un compito affidato a voce non è un messaggio della chat: niente spunte né reazioni su un id che non esiste
        let target = msg_id.filter(|m| !m.starts_with("chiamata:")).map(split_msg_id);
        // come su Discord: 👀 appena arriva, ✅ o ❌ a lavoro finito. WhatsApp tiene una reazione per persona,
        // quella nuova sostituisce la vecchia. Il 03/11 qui c'erano solo le spunte blu: non si capiva se lavorava.
        let react = |emoji: &'static str| {
            let (client, jid, target) = (client.clone(), jid.clone(), target.clone());
            async move {
                if let Some((id, sender)) = target {
                    let sender = sender.as_deref().and_then(|s| s.parse::<whatsapp_rust::Jid>().ok());
                    let sent = match message_ref(&jid, &id, sender.as_ref(), false) {
                        Ok(r) => client.send_reaction(&r, emoji).await.map(drop).map_err(|e| format!("{e:?}")),
                        Err(e) => Err(e),
                    };
                    if let Err(e) = sent {
                        eprintln!("whatsapp: reazione {emoji} non mandata: {e}");
                    }
                }
            }
        };
        match s {
            Activity::Received => {
                if let Some((id, sender)) = &target {
                    let sender = sender.as_deref().and_then(|s| s.parse::<whatsapp_rust::Jid>().ok());
                    let _ = client.mark_as_read(&jid, sender.as_ref(), &[id.as_str()]).await;
                }
                react("👀").await;
                let _ = client.chatstate().send_composing(&jid).await;
            }
            Activity::Typing => {
                let _ = client.chatstate().send_composing(&jid).await;
            }
            // un lavoro in background: ⏳ sul messaggio d'origine, che il ✅ o ❌ di fine lavoro sostituisce (una reazione per persona)
            Activity::Working => {
                let _ = client.chatstate().send_composing(&jid).await;
                react("⏳").await;
            }
            Activity::Done | Activity::Failed => {
                let _ = client.chatstate().send_paused(&jid).await;
                react(if s == Activity::Done { "✅" } else { "❌" }).await;
            }
        }
    }

    // L'avanzamento del proprietario: un messaggio che si modifica e sparisce a lavoro finito, come su Discord.
    async fn progress(&self, chat: &str, _thread: Option<&str>, handle: Option<&str>, text: &str) -> Option<String> {
        use whatsapp_rust::wacore::proto_helpers::MessageBuilderExt;
        let client = self.bot.lock().unwrap().as_ref().map(|b| b.client())?;
        let jid: whatsapp_rust::Jid = to_jid(chat).parse().ok()?;
        let body = crate::markup::whatsapp(text);
        match handle {
            None => client.send_text(jid, body).await.ok().map(|r| r.message_id.to_string()),
            Some(h) => {
                let msg = whatsapp_rust::waproto::whatsapp::Message::text(body);
                let target = message_ref(&jid, h, None, true).ok()?;
                client.edit_message(whatsapp_rust::EditRequest::new(target, msg)).await.ok().map(|_| h.to_string())
            }
        }
    }

    async fn progress_end(&self, chat: &str, _thread: Option<&str>, handle: &str) {
        let Some(client) = self.bot.lock().unwrap().as_ref().map(|b| b.client()) else { return };
        let Ok(jid) = to_jid(chat).parse::<whatsapp_rust::Jid>() else { return };
        let removed = match message_ref(&jid, handle, None, true) {
            Ok(r) => client.revoke_message(&r).await.map(drop).map_err(|e| format!("{e:?}")),
            Err(e) => Err(e),
        };
        if let Err(e) = removed {
            eprintln!("whatsapp: avanzamento non tolto: {e}");
        }
    }

    async fn send_file(&self, chat: &str, path: &str, caption: &str, _thread: Option<&str>) -> SendResult {
        self.send_media(chat, path, caption, None).await
    }

    // file e vocali con l'id di consegna della riga, come il testo: un rinvio dopo un crash a metà invio ha lo stesso
    // message id, e WhatsApp tiene un messaggio per id (prima ripiegava su `send_file`, senza id: il doppione era possibile)
    async fn send_file_once(&self, chat: &str, path: &str, caption: &str, _thread: Option<&str>, delivery: &str) -> SendResult {
        self.send_media(chat, path, caption, Some(delivery)).await
    }

    // Jarvis chiama: l'esito dice solo se il telefono squilla, la chiamata vive per conto suo (voice::service)
    async fn call(&self, chat: &str, reason: &str) -> SendResult {
        #[cfg(feature = "voce")]
        {
            if let Err(e) = check_chat(chat) {
                return SendResult::permanent(e);
            }
            let Some(v) = self.voice.clone() else { return SendResult::permanent("chiamate spente: manca `voce` nella configurazione di whatsapp") };
            let Some(client) = self.bot.lock().unwrap().as_ref().map(|b| b.client()) else { return SendResult::err("non connesso") };
            match v.place(client, chat, reason).await {
                Ok(id) => SendResult::ok_id(id),
                Err(e) => SendResult::permanent(e),
            }
        }
        #[cfg(not(feature = "voce"))]
        {
            let _ = (chat, reason);
            SendResult::permanent("chiamate escluse dalla build (feature voce)")
        }
    }

    async fn stop(&self) {
        if let Some(w) = self.watch.lock().unwrap().take() {
            w.abort();
        }
        let bot = self.bot.lock().unwrap().take();
        if let Some(b) = bot {
            // la sessione si salva alla chiusura: se non ci riesce, al riavvio WhatsApp può chiedere di riabbinare
            if let Err(e) = b.shutdown().await.shutdown.device {
                eprintln!("whatsapp: sessione non salvata alla chiusura: {e}");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn raw<'a>(chat: &'a str, sender: &'a str, is_group: bool) -> Raw<'a> {
        Raw { chat, sender, sender_pn: None, is_group, from_me: false, text: Some("ok"), mentions: &[], quoted_from: None, quoted_text: None, own: &[], has_media: false, msg_id: "m1", reaction: None }
    }

    #[test]
    fn tells_group_from_direct_and_skips_own_messages() {
        let g = to_inbound(raw("1@g.us", "39@s.whatsapp.net", true)).unwrap();
        assert_eq!((g.user.as_str(), g.chat_type), ("39@s.whatsapp.net", "group"));
        assert!(to_inbound(Raw { from_me: true, ..raw("39@s.whatsapp.net", "39@s.whatsapp.net", false) }).is_none());
        assert!(to_inbound(Raw { text: None, ..raw("39@s.whatsapp.net", "39@s.whatsapp.net", false) }).is_none());
        // un vocale senza testo entra
        assert!(to_inbound(Raw { text: None, has_media: true, ..raw("39@s.whatsapp.net", "39@s.whatsapp.net", false) }).is_some());
    }

    #[test]
    fn an_anonymous_sender_is_recognised_by_number() {
        let g = to_inbound(Raw { sender_pn: Some("39777@s.whatsapp.net"), ..raw("1@g.us", "123456@lid", true) }).unwrap();
        assert_eq!(g.user, "39777@s.whatsapp.net");
    }

    #[test]
    fn a_mention_counts_by_number_by_lid_and_by_reply() {
        let own = ["39331:5@s.whatsapp.net".to_string(), "98765@lid".to_string()];
        let m = ["98765@lid".to_string()];
        assert!(to_inbound(Raw { mentions: &m, own: &own, ..raw("1@g.us", "x@lid", true) }).unwrap().mentioned);
        assert!(to_inbound(Raw { quoted_from: Some("39331@s.whatsapp.net"), own: &own, ..raw("1@g.us", "x@lid", true) }).unwrap().mentioned);
        assert!(!to_inbound(Raw { own: &own, ..raw("1@g.us", "x@lid", true) }).unwrap().mentioned);
    }

    #[test]
    fn only_a_group_send_failed_on_an_iq_is_retried_by_lid() {
        let iq = "IQ request failed: received a server error response: code=400, text=bad-request, class=None, backoff=None";
        assert!(group_send_needs_lid_warmup("500000000000000002@g.us", iq));
        assert!(!group_send_needs_lid_warmup("393331234567@s.whatsapp.net", iq));
        assert!(!group_send_needs_lid_warmup("500000000000000002@g.us", "client is not connected"));
    }

    #[test]
    fn group_members_are_resolved_by_their_lid() {
        let s = |x: &str| x.to_string();
        let members = [
            (s("1000000000001@lid"), None),
            (s("300000000001@s.whatsapp.net"), Some(s("1000000000002@lid"))),
            (s("300000000002@s.whatsapp.net"), None),
            (s("1000000000002@lid"), Some(s("1000000000002@lid"))),
        ];
        assert_eq!(lid_members(members), vec![s("1000000000001@lid"), s("1000000000002@lid")]);
    }

    #[test]
    fn a_group_message_id_carries_its_sender() {
        assert_eq!(split_msg_id("ABC|39@s.whatsapp.net"), ("ABC".into(), Some("39@s.whatsapp.net".into())));
        assert_eq!(split_msg_id("ABC"), ("ABC".into(), None));
    }

    #[cfg(feature = "whatsapp")]
    #[test]
    fn a_resend_of_any_kind_of_message_keeps_the_same_message_id() {
        let id = message_id_of("jc2ft1a");
        assert_eq!(once_options("jc2ft1a").message_id.as_ref().map(|m| m.as_str()), Some(id.as_str()));
        assert_ne!(once_options("jc3ft1a").message_id.as_ref().map(|m| m.as_str()), Some(id.as_str()));
    }

    #[test]
    fn a_number_becomes_a_jid() {
        assert_eq!(to_jid("+39333"), "39333@s.whatsapp.net");
        assert_eq!(to_jid("1@g.us"), "1@g.us");
    }

    #[test]
    fn a_chat_is_a_number_or_an_id_of_the_channel_never_a_name() {
        for ok in ["300000000000", "+393000000000", "1234567890123@lid", "500000000000000002@g.us", "393331234567-1500000000@g.us", "39331@s.whatsapp.net", "39331:5@s.whatsapp.net"] {
            assert_eq!(check_chat(ok), Ok(()), "{ok}");
        }
        for bad in ["Owner", "owner@s.whatsapp.net", "+39 000 000 0000", "", "+", "39331@", "39331@example.org", "status@broadcast", "user:39331"] {
            assert!(check_chat(bad).is_err(), "{bad}");
        }
        assert!(check_chat("Owner").unwrap_err().contains("jc chats owner"));
    }

    #[test]
    fn a_reply_carries_the_text_it_quotes() {
        let r = to_inbound(Raw { quoted_text: Some("  Mail da Dario: chiede la fattura  "), ..raw("39@s.whatsapp.net", "39@s.whatsapp.net", false) }).unwrap();
        assert_eq!(r.quoted_text.as_deref(), Some("Mail da Dario: chiede la fattura"));
        assert_eq!(r.text, "ok");
        assert!(to_inbound(Raw { quoted_text: Some("  "), ..raw("39@s.whatsapp.net", "39@s.whatsapp.net", false) }).unwrap().quoted_text.is_none());
    }
}
