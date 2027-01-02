//! `jarvis-canali message|agent|cron|channels`: la riga di comando per script, cron e hub (03/11, prima uno shim Python chiamato `openclaw`).
//! Parla la stessa lingua di quella di OpenClaw per i comandi usati davvero (misurati il 02/11):
//!   message send · agent · gateway call agent · cron list|runs|run|rm|edit|enable|disable|add · channels status · health
//! Il resto esce 1 con una riga che dice cosa manca: meglio un errore visibile che un comando che finge.
use crate::engine;
use crate::turn::Meta;
use chrono::{Duration as CDur, NaiveDateTime};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

// il binario vero, non il collegamento `openclaw`: chiamato con quel nome ricadrebbe qui e risponderebbe vuoto
// (05/11: `openclaw cron list --json` dava {"jobs":null} e la spia dei cron a vuoto del consumo era cieca)
fn exe() -> PathBuf {
    std::env::current_exe().and_then(std::fs::canonicalize).unwrap_or_else(|_| PathBuf::from("jarvis-channels"))
}

fn unsupported(what: &str) -> i32 {
    eprintln!("jarvis-channels: «{what}» non ha un equivalente qui (OpenClaw è spento).");
    1
}

/// --chiave valore, --chiave=valore e --interruttore; il resto sono gli argomenti posizionali.
fn opts(argv: &[String], with_value: &[&str], alias: &[(&str, &str)]) -> (HashMap<String, String>, Vec<String>) {
    let (mut o, mut pos) = (HashMap::new(), Vec::new());
    let mut i = 0;
    while i < argv.len() {
        let a = alias.iter().find(|(k, _)| *k == argv[i]).map_or(argv[i].as_str(), |(_, v)| v);
        if let Some(k) = a.strip_prefix("--") {
            if let Some((k, v)) = k.split_once('=') {
                o.insert(k.into(), v.into());
            } else if with_value.contains(&k) {
                o.insert(k.into(), argv.get(i + 1).cloned().unwrap_or_default());
                i += 1;
            } else if k == "force" && argv.get(i + 1).is_some_and(|n| is_bool_word(n)) {
                // `--force false` (with a space) is a value too, not a bare force plus a stray argument
                o.insert(k.into(), argv[i + 1].clone());
                i += 1;
            } else {
                o.insert(k.into(), "1".into());
            }
        } else {
            pos.push(a.to_string());
        }
        i += 1;
    }
    (o, pos)
}

fn is_bool_word(v: &str) -> bool {
    matches!(v.trim().to_ascii_lowercase().as_str(), "true" | "yes" | "1" | "on" | "false" | "no" | "0" | "off")
}

/// A bare flag is stored as "1". Only a bare flag or an explicit true value counts as on: `false`, `no`, `0`, `off`,
/// an empty value and anything unrecognised all read as off, so a typo never forces the dangerous path.
fn flag_on(o: &HashMap<String, String>, key: &str) -> bool {
    o.get(key).is_some_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "true" | "yes" | "1" | "on"))
}

fn cfg(home: &Path) -> Value {
    std::fs::read_to_string(home.join("config.json")).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or(Value::Null)
}

/// The slice of config.json that decides the main chat: same field names and aliases as the service's own config.
#[derive(serde::Deserialize, Default)]
struct MainCfg {
    #[serde(default, rename = "main", alias = "principale")]
    main_chat: Option<crate::cron::Deliver>,
    #[serde(default, alias = "regole")]
    rules: crate::rules::Rules,
}

fn main_chat(home: &Path) -> (String, String) {
    let c: MainCfg = std::fs::read_to_string(home.join("config.json")).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
    main_chat_of(&c)
}

fn main_chat_of(c: &MainCfg) -> (String, String) {
    if let Some(d) = &c.main_chat {
        return (d.channel.clone(), d.chat.clone());
    }
    let n = c.rules.owners.iter().find_map(|x| x.strip_prefix("whatsapp:")).unwrap_or("");
    ("whatsapp".into(), n.trim_start_matches('+').into())
}

fn wa_jid(t: &str) -> String {
    if t.contains('@') { t.into() } else { format!("{}@s.whatsapp.net", t.trim_start_matches('+')) }
}

/// Canale e target alla OpenClaw → nome dell'account nella coda e chat.
fn destination(channel: &str, target: &str, account: Option<&str>) -> (String, String) {
    let key = match account {
        Some(a) if a != "default" && !a.is_empty() => format!("{channel}:{a}"),
        _ => channel.to_string(),
    };
    let t = match channel {
        "discord" => target.trim_start_matches("channel:"),
        "telegram" => target.trim_start_matches("telegram:"),
        _ => target,
    };
    (key, t.to_string())
}

/// Chiave di sessione di OpenClaw → (canale, chat, thread), se nomina davvero una conversazione di un canale.
fn channel_session(sk: Option<&str>) -> Option<(String, String, Option<String>)> {
    let p: Vec<&str> = sk.unwrap_or("").split(':').collect();
    if p.len() >= 5 && p[0] == "agent" && ["whatsapp", "discord", "telegram"].contains(&p[2]) {
        let peer = if p[2] == "whatsapp" && p[3] != "group" { wa_jid(p[4]) } else { p[4].to_string() };
        let thread = (p.len() >= 7 && p[5] == "thread").then(|| p[6].to_string());
        return Some((p[2].into(), peer, thread));
    }
    // the key of a saved turn: `<channel>:<chat>:<thread>`, thread empty when there is none
    if p.len() == 3 && ["whatsapp", "discord", "telegram"].contains(&p[0]) && !p[1].is_empty() {
        let peer = if p[0] == "whatsapp" && !p[1].ends_with("@g.us") { wa_jid(p[1]) } else { p[1].to_string() };
        return Some((p[0].into(), peer, (!p[2].is_empty()).then(|| p[2].to_string())));
    }
    None
}

/// Le sessioni senza chat vanno alla principale.
fn from_session_key(home: &Path, sk: Option<&str>) -> (String, String, Option<String>) {
    channel_session(sk).unwrap_or_else(|| {
        let (ch, chat) = main_chat(home);
        let chat = if ch == "whatsapp" { wa_jid(&chat) } else { chat };
        (ch, chat, None)
    })
}

/// Il turno vero di una conversazione, come l'ha lasciato il canale: chiave, account, tipo di chat e Meta.
#[derive(Debug)]
pub struct Session {
    pub key: String,
    pub channel: String,
    /// La chat com'è nel turno salvato: per i DM di WhatsApp è l'id anonimo (@lid), non il numero della chiave di sessione.
    pub chat: String,
    pub chat_type: String,
    pub meta: Meta,
}

/// Una nota da script (`agent --session-key`) deve comportarsi come un turno di QUELLA chat: stesso muro, stessa
/// regola d'invio, stessa conversazione di Topics. Il proprietario e il privato non si indovinano (06/11: le note dei
/// gruppi finivano nella chat privata del proprietario perché il turno nasceva sempre `owner` e `dm`): si copiano dall'ultimo
/// turno reale, lasciando fuori cron e lavori per un gruppo, che hanno chiavi e Meta propri.
/// Righe senza Meta non contano: senza non si sa se c'è un muro.
/// Un DM si trova anche per mittente: WhatsApp salva la chat come @lid (156 turni su 156 al 06/11) e il numero della
/// chiave di sessione sta solo nel Meta (`mittente` nelle righe vecchie).
pub fn resolve_session(home: &Path, channel: &str, chat: &str, thread: Option<&str>) -> Option<Session> {
    let c = rusqlite::Connection::open_with_flags(home.join("channels.sqlite"), rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
    let (key, channel, chat, chat_type, meta) = c
        .query_row(
            "SELECT key, channel, chat, chat_type, meta FROM turns \
             WHERE (chat = ?1 OR (chat_type = 'dm' AND COALESCE(json_extract(meta, '$.sender_id'), json_extract(meta, '$.mittente')) = ?1)) \
             AND COALESCE(thread, '') = ?2 AND (channel = ?3 OR channel LIKE ?3 || ':%') \
             AND key NOT LIKE 'cron:%' AND key NOT LIKE 'jarvis:%' AND chat_type IN ('dm', 'group') AND meta IS NOT NULL ORDER BY id DESC LIMIT 1",
            (chat, thread.unwrap_or(""), channel),
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?, r.get::<_, String>(4)?)),
        )
        .ok()?;
    Some(Session { key, channel, chat, chat_type, meta: serde_json::from_str(&meta).ok()? })
}

fn send_to(home: &Path, key: &str, chat: &str, text: &str, thread: Option<&str>, file: Option<&str>, quiet: bool) -> i32 {
    let mut c = Command::new(exe());
    c.env("JARVIS_CHANNELS_HOME", home).args(["send-to", key, chat]);
    if let Some(t) = thread {
        c.args(["--thread", t]);
    }
    // con un file la didascalia va negli argomenti: `manda` allora non legge stdin
    if let Some(f) = file {
        c.args(["--file", f]);
        if !text.is_empty() {
            c.arg(text);
        }
        c.stdin(Stdio::null());
    } else {
        c.stdin(Stdio::piped());
    }
    c.stdout(Stdio::piped());
    let Ok(mut p) = c.spawn() else { return 1 };
    if file.is_none() {
        use std::io::Write;
        let _ = p.stdin.take().unwrap().write_all(text.as_bytes());
    }
    let out = p.wait_with_output().map(|o| (o.status.code().unwrap_or(1), o.stdout)).unwrap_or((1, vec![]));
    if !quiet {
        print!("{}", String::from_utf8_lossy(&out.1));
    } else if out.0 != 0 {
        // la consegna di `agent --deliver` rifiutata (destinatario sbagliato): stdout è la risposta, il perché va su stderr
        eprint!("{}", String::from_utf8_lossy(&out.1));
    }
    out.0
}

fn message(home: &Path, argv: &[String]) -> i32 {
    if argv.first().map(String::as_str) != Some("send") {
        return unsupported(&format!("message {}", argv.first().map_or("", |s| s)));
    }
    let (o, pos) = opts(&argv[1..], &["channel", "target", "to", "account", "message", "thread-id", "reply-to", "media", "file"], &[("-m", "--message"), ("-t", "--target")]);
    // un'opzione che non conosciamo non si ignora: `--file` ignorato ha mandato un messaggio senza l'allegato (12/12)
    const KNOWN: [&str; 9] = ["channel", "target", "to", "account", "message", "thread-id", "reply-to", "media", "file"];
    if let Some(k) = o.keys().filter(|k| !KNOWN.contains(&k.as_str())).min() {
        eprintln!("message send: opzione sconosciuta --{k} (note: {})", KNOWN.map(|k| format!("--{k}")).join(" "));
        return 2;
    }
    if let Some(p) = pos.first() {
        eprintln!("message send: argomento inatteso «{p}»");
        return 2;
    }
    if o.contains_key("media") && o.contains_key("file") {
        eprintln!("message send: un allegato per messaggio: usa --media oppure --file, non entrambi");
        return 2;
    }
    let media = o.get("media").or(o.get("file")).map(|m| engine::exp(m).display().to_string());
    if let Some(m) = media.as_deref().filter(|m| !m.contains("://")) {
        if !Path::new(m).is_absolute() || !Path::new(m).exists() {
            eprintln!("message send: l'allegato {m} deve essere un percorso assoluto di un file esistente");
            return 2;
        }
    }
    if media.as_deref().is_some_and(|m| m.contains("://")) {
        return unsupported("message send --media con un indirizzo web (solo file locali)");
    }
    let target = o.get("target").or(o.get("to")).cloned().unwrap_or_default();
    let (key, chat) = destination(o.get("channel").map_or("whatsapp", |s| s), &target, o.get("account").map(String::as_str));
    if chat.is_empty() {
        return unsupported("message send senza destinatario");
    }
    // `send-to` esce 3 quando le regole d'uscita fermano il messaggio; il sostituto di `openclaw message send` resta com'era (0: un NO_REPLY non è un errore)
    match send_to(home, &key, &chat, o.get("message").map_or("", |s| s), o.get("thread-id").map(String::as_str), media.as_deref(), false) {
        3 => 0,
        code => code,
    }
}

#[allow(clippy::too_many_arguments)]
async fn turn(home: &Path, text: &str, sk: Option<&str>, agent: Option<&str>, deliver: bool, channel: Option<&str>, to: Option<&str>, as_json: bool) -> i32 {
    // no text, no turn: an empty message used to reach the owner's private chat. Both `agent` and `gateway call agent` pass here
    if text.trim().is_empty() {
        eprintln!("agent: testo vuoto, nessun turno avviato (serve --message, --message-file o params.message con del testo)");
        return 2;
    }
    // a key that is neither `agent:<id>:...` (no chat: goes to the main chat) nor a channel key is refused: it used to run silently in the owner's conversation
    if let Some(k) = sk {
        if !k.starts_with("agent:") && channel_session(sk).is_none() {
            eprintln!("agent: chiave di sessione «{k}» non riconosciuta: usa agent:<id>:<canale>:<tipo>:<chat> oppure <canale>:<chat>:<thread>");
            return 2;
        }
    }
    let (mut ch, mut chat, thread) = from_session_key(home, sk);
    let overridden = channel.is_some() && to.is_some();
    if let (Some(c), Some(t)) = (channel, to) {
        (ch, chat) = destination(c, t, None);
    }
    let mut key = if sk.is_some() { format!("{ch}:{chat}:{}", thread.as_deref().unwrap_or("")) } else { format!("cli:{}", agent.unwrap_or("main")) };
    let mut chat_type = "dm".to_string();
    let mut meta = Meta { agent: agent.unwrap_or("main").into(), owner: true, sender_id: "cli".into(), ..Default::default() };
    // una sessione di canale esiste solo se ha già avuto un turno: sconosciuta = niente turno, mai un proprietario inventato.
    // Le chiavi che non nominano una chat (agent:main:main) restano il giro del proprietario di sempre
    if sk.is_some() && (channel_session(sk).is_some() || overridden) {
        // con --to il numero arriva grezzo («+39…»): il turno salvato lo conosce come jid
        let peer = if overridden && ch == "whatsapp" && !chat.ends_with("@g.us") { wa_jid(&chat) } else { chat.clone() };
        match resolve_session(home, &ch, &peer, thread.as_deref()) {
            Some(s) => {
                // cambiano solo chi esegue e chi scrive: muro, invio esplicito e proprietario restano quelli della chat
                meta = Meta { agent: agent.map_or(s.meta.agent.clone(), Into::into), sender_id: "cli".into(), sender_name: String::new(), media: vec![], authors: vec![], media_authors: vec![], msg_id: None, retry: 0, person: false, ..s.meta };
                if meta.agent.is_empty() {
                    meta.agent = "main".into();
                }
                (key, ch, chat, chat_type) = (s.key, s.channel, s.chat, s.chat_type);
            }
            // un destinatario scelto a mano (--channel/--to) senza turni alle spalle resta il giro del proprietario di prima
            None if overridden => {}
            None => {
                eprintln!("agent: sessione sconosciuta ({ch}, nessun turno in quella chat): niente da cui copiare proprietario e muro");
                return 2;
            }
        }
    }
    let t = engine::Turn { id: -crate::store::now_ms(), key: &key, channel: &ch, chat: &chat, thread: thread.as_deref(), chat_type: &chat_type, text, meta: &meta };
    match engine::run(home, &t).await {
        Ok(out) => {
            // dove il testo finale non parte (invio esplicito) non parte nemmeno la nota consegnata da qui
            if deliver && !out.is_empty() && !meta.explicit_send_only {
                let rc = send_to(home, &ch, &chat, &out, thread.as_deref(), None, true);
                if rc != 0 {
                    eprintln!("agent: consegna rifiutata (exit {rc}): la risposta non è partita");
                    println!("{out}");
                    return rc;
                }
            }
            if as_json {
                println!("{}", json!({"status": "ok", "result": {"payloads": [{"text": out}]}}));
            } else {
                println!("{out}");
            }
            0
        }
        Err(e) => {
            eprintln!("{e}");
            1
        }
    }
}

const AGENT_USAGE: &str = "uso: agent (-m|--message T | --message-file F) [--session-key K] [--agent ID] [--channel C --to DEST] [--deliver] [--json]";
const GATEWAY_USAGE: &str = "uso: gateway call agent --params '{\"message\": \"T\", \"sessionKey\": \"K\", \"agentId\": \"ID\", \"deliver\": true}'";

/// `--help` / `-h` asks for the usage line: it must never start a turn.
fn wants_help(o: &HashMap<String, String>, pos: &[String]) -> bool {
    o.contains_key("help") || pos.iter().any(|a| a == "-h")
}

async fn agent(home: &Path, argv: &[String]) -> i32 {
    let (mut o, pos) = opts(argv, &["message", "message-file", "session-key", "agent", "channel", "to", "target", "timeout", "thinking", "reply-to", "reply-channel", "reply-account", "session-id"], &[("-m", "--message")]);
    if wants_help(&o, &pos) {
        println!("{AGENT_USAGE}");
        return 0;
    }
    if let Some(f) = o.get("message-file").cloned() {
        o.insert("message".into(), std::fs::read_to_string(engine::exp(&f)).unwrap_or_default());
    }
    let g = |k: &str| o.get(k).map(String::as_str);
    turn(home, g("message").unwrap_or(""), g("session-key"), g("agent"), o.contains_key("deliver"), g("reply-channel").or(g("channel")), g("reply-to").or(g("to")).or(g("target")), o.contains_key("json")).await
}

async fn gateway(home: &Path, argv: &[String]) -> i32 {
    // only the options are read: a "--help" inside --params is message text
    let (o, pos) = opts(argv, &["params", "timeout"], &[]);
    if wants_help(&o, &pos) {
        println!("{GATEWAY_USAGE}");
        return 0;
    }
    if argv.len() < 2 || argv[0] != "call" || argv[1] != "agent" {
        return unsupported(&format!("gateway {}", argv.iter().take(2).cloned().collect::<Vec<_>>().join(" ")));
    }
    let p: Value = serde_json::from_str(o.get("params").map_or("{}", |s| s)).unwrap_or(Value::Null);
    turn(home, p["message"].as_str().unwrap_or(""), p["sessionKey"].as_str(), p["agentId"].as_str(), p["deliver"] == true, None, None, true).await
}

fn jobs_rw(home: &Path, change: impl FnOnce(&mut Vec<Value>) -> Result<(), String>) -> Result<(), String> {
    let f = home.join("jobs.json");
    let mut jobs: Vec<Value> = std::fs::read_to_string(&f).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
    change(&mut jobs)?;
    let tmp = f.with_extension("tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(&jobs).unwrap()).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &f).map_err(|e| e.to_string())
}

/// --at ISO (senza fuso = ora locale del dispositivo) o una durata come 20m, 2h, 1d.
fn when_at(at: &str, tz: Option<&str>) -> Result<String, String> {
    let z = crate::fuso::zone(tz).ok_or_else(|| format!("fuso {tz:?}"))?;
    if let Some((n, u)) = at.len().checked_sub(1).map(|i| at.split_at(i)) {
        if let (Ok(n), true) = (n.parse::<i64>(), ["s", "m", "h", "d"].contains(&u)) {
            let d = match u {
                "s" => CDur::seconds(n),
                "m" => CDur::minutes(n),
                "h" => CDur::hours(n),
                _ => CDur::days(n),
            };
            return Ok(z.at(chrono::Utc::now() + d).to_rfc3339_opts(chrono::SecondsFormat::Secs, false));
        }
    }
    if let Ok(t) = chrono::DateTime::parse_from_rfc3339(&at.replace('Z', "+00:00")) {
        return Ok(t.to_rfc3339_opts(chrono::SecondsFormat::Secs, false));
    }
    let naive = NaiveDateTime::parse_from_str(at, "%Y-%m-%dT%H:%M:%S")
        .or_else(|_| NaiveDateTime::parse_from_str(at, "%Y-%m-%dT%H:%M"))
        .or_else(|_| NaiveDateTime::parse_from_str(at, "%Y-%m-%d %H:%M"))
        .map_err(|_| format!("--at {at}: data non valida"))?;
    let t = z.at(z.from_wall(naive).ok_or("ora che non esiste nel fuso")?);
    Ok(t.to_rfc3339_opts(chrono::SecondsFormat::Secs, false))
}

fn every(v: &str) -> u64 {
    let (n, u) = v.split_at(v.len().saturating_sub(1));
    match (n.parse::<u64>(), u) {
        (Ok(n), "m") => n,
        (Ok(n), "h") => n * 60,
        (Ok(n), "d") => n * 1440,
        _ => v.parse::<u64>().unwrap_or(60_000) / 60_000,
    }
}

fn schedule(o: &HashMap<String, String>) -> Result<Option<Value>, String> {
    let tz = o.get("tz").map(String::as_str);
    // un fuso sbagliato si rifiuta qui, non al primo giro dello scheduler; «local» (o niente) resta scritto «local»
    if tz.is_some() && crate::fuso::zone(tz).is_none() {
        return Err(format!("fuso {tz:?} sconosciuto: un nome IANA oppure local"));
    }
    let tz = tz.map(str::trim).map(|t| if t.eq_ignore_ascii_case("local") { "local" } else { t });
    Ok(if let Some(a) = o.get("at") {
        Some(json!({"kind": "at", "at": when_at(a, tz)?}))
    } else if let Some(e) = o.get("every") {
        Some(json!({"kind": "every", "minutes": every(e)}))
    } else {
        o.get("cron").map(|c| json!({"kind": "cron", "expr": c, "tz": tz.filter(|t| !t.trim().is_empty()).unwrap_or("local")}))
    })
}

/// Un lavoro ricorrente (`cron`, `every`) non diventa a data unica con un `edit`: il 13/11 un `edit --at` ha trasformato
/// l'avviso delle mail importanti in un lavoro che parte una volta, e dopo l'unica corsa si è spento senza che nessuno se
/// ne accorgesse per una settimana. Per rimandare un ricorrente si mette in pausa; chi vuole davvero cambiarne la natura
/// passa `--force`.
fn guard_recurring(old: &Value, new: &Value, force: bool, name: &str) -> Result<(), String> {
    let recurring = matches!(old["kind"].as_str(), Some("cron" | "every"));
    if recurring && new["kind"] == "at" && !force {
        return Err(format!("job {name}: è ricorrente, un orario a data unica lo farebbe sparire dopo una corsa (usa disable per fermarlo, o --force)"));
    }
    Ok(())
}

fn sub_out(home: &Path, args: &[&str]) -> (i32, String) {
    // stderr goes to the caller: without it a refused `cron list` looked like a list with no jobs
    Command::new(exe()).env("JARVIS_CHANNELS_HOME", home).args(args).stderr(Stdio::inherit()).output()
        .map(|o| (o.status.code().unwrap_or(1), String::from_utf8_lossy(&o.stdout).into()))
        .unwrap_or((1, String::new()))
}

/// Commands on a job that may live in Topics. `Some(code)` when Topics handled it, `None` to go on with the file.
/// A job in both (the file definition and its Topics clock) is acted on where the clock is: enable and disable
/// toggle the clock, rm removes both, edit changes the clock's time and name. A definition still active in the file runs
/// too: disable pauses it with the clock, enable leaves the clock off, or the job would start twice.
fn topics_dispatch(home: &Path, sub: &str, r: &str, o: &mut HashMap<String, String>, rest: &[String]) -> Option<i32> {
    use crate::topics_cron as tc;
    if !matches!(sub, "enable" | "disable" | "rm" | "remove" | "delete" | "edit" | "run" | "runs" | "get" | "show") {
        return None;
    }
    let base = tc::base(home)?;
    let topics = match tc::fetch(&base) {
        Ok(t) => t,
        Err(e) => {
            if sub == "enable" || (sub == "edit" && o.contains_key("enable")) {
                eprintln!("cron {sub}: {e}");
                return Some(1);
            }
            eprintln!("cron {sub}: Topics non raggiungibile ({e}), si guarda solo il file");
            return None;
        }
    };
    let file: Vec<Value> = std::fs::read_to_string(home.join("jobs.json")).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
    let file_id = crate::cron::find_job(&file, r).ok().and_then(|i| file[i]["id"].as_str().map(str::to_string));
    let hits = tc::matching(&topics, r);
    let clock = hits.iter().find(|t| file_id.as_deref() == t["id"].as_str()).copied();
    // the same reference pointing at two different jobs, one per engine, is never guessed
    if clock.is_none() && file_id.is_some() && !hits.is_empty() || clock.is_none() && hits.len() > 1 {
        let ids: Vec<&str> = file_id.as_deref().into_iter().chain(hits.iter().filter_map(|t| t["id"].as_str())).collect();
        eprintln!("id ambiguo: {r} (candidati: {})", ids.join(", "));
        return Some(1);
    }
    let fail = |e: String| {
        eprintln!("{e}");
        Some(1)
    };
    let target = clock.or(if file_id.is_none() { hits.first().copied() } else { None })?;
    let id = target["id"].as_str().unwrap_or("").to_string();
    let runs_here = clock.is_some() && file.iter().any(|j| j["id"] == id.as_str() && j["paused"] != true);
    let pause_here = || {
        if !runs_here {
            return Ok(());
        }
        jobs_rw(home, |js| {
            let i = crate::cron::find_job(js, &id)?;
            js[i]["paused"] = json!(true);
            Ok(())
        })
    };
    let already_on = || println!("già acceso qui: la copia in Topics resta com'è, o partirebbe due volte");
    match sub {
        "enable" if runs_here => {
            already_on();
            Some(0)
        }
        "enable" | "disable" => {
            let paused = if sub == "disable" { pause_here() } else { Ok(()) };
            Some(paused.and_then(|()| tc::patch(&base, &id, &json!({"enabled": sub == "enable"}))).map_or_else(|e| fail(e).unwrap(), |held| {
                if let Some(why) = held {
                    eprintln!("{}", tc::held_notice(&id, &why));
                }
                0
            }))
        }
        "rm" | "remove" | "delete" => {
            if let Err(e) = tc::delete(&base, &id) {
                return fail(e);
            }
            if clock.is_some() {
                let _ = jobs_rw(home, |js| {
                    let i = crate::cron::find_job(js, &id)?;
                    js.remove(i);
                    Ok(())
                });
            }
            println!("rimosso");
            Some(0)
        }
        // the clock launches `cron-run` by itself: running it by hand stays the file's way
        "run" | "runs" if clock.is_some() => None,
        // The file keeps the definition paused so that it does not start twice: whether the job runs, and when, is the
        // clock's to say (on 1 January a morning report told the owner that working jobs were paused)
        "get" | "show" if clock.is_some() && !runs_here => {
            let mut j = file.iter().find(|j| j["id"] == id.as_str()).cloned().unwrap_or_default();
            let on = target["enabled"] == true;
            j["paused"] = json!(!on);
            j["schedule"] = target["schedule"].clone();
            j["nextRunAt"] = if on { target["nextRunAt"].clone() } else { Value::Null };
            j["startedBy"] = json!("Topics");
            println!("{}", serde_json::to_string_pretty(&j).unwrap());
            Some(0)
        }
        "get" | "show" if clock.is_some() => None,
        "run" => Some(tc::run_now(&base, &id).map_or_else(|e| fail(e).unwrap(), |_| {
            if rest.iter().any(|a| a == "--json") { println!("{}", json!({"ok": true, "enqueued": true, "jobId": id})) } else { println!("avviato") }
            0
        })),
        "runs" => {
            let lim = o.get("limit").and_then(|l| l.parse().ok()).unwrap_or(20);
            Some(tc::runs(&base, &id, lim).map_or_else(|e| fail(e).unwrap(), |v| {
                println!("{v}");
                0
            }))
        }
        "get" | "show" => {
            println!("{}", serde_json::to_string_pretty(target).unwrap());
            Some(0)
        }
        _ => {
            // edit: the clock takes the time, the name and the on/off; the file keeps the body (prompt, model)
            // The body is checked first: a refusal after the clock changed would leave half an edit
            if let Some(mut j) = file.iter().find(|j| clock.is_some() && j["id"] == id.as_str()).cloned()
                && let Err(e) = edit_job(&mut j, o, r)
            {
                return fail(e);
            }
            let mut patch = json!({});
            match schedule(o) {
                Ok(Some(s)) => patch["schedule"] = s,
                // the time zone alone moves the clock too, or Topics would go on at the old hour
                Ok(None) if o.contains_key("tz") && target["schedule"]["kind"] == "cron" => {
                    patch["schedule"] = target["schedule"].clone();
                    patch["schedule"]["tz"] = json!(tz_word(&o["tz"]));
                }
                Ok(None) => {}
                Err(e) => return fail(e),
            }
            if let Some(n) = o.get("name") {
                patch["name"] = json!(n);
            }
            if o.contains_key("enable") && runs_here {
                already_on();
            } else if o.contains_key("enable") || o.contains_key("disable") {
                patch["enabled"] = json!(o.contains_key("enable"));
            }
            if o.contains_key("disable") && let Err(e) = pause_here() {
                return fail(e);
            }
            let (enable, disable) = (o.remove("enable"), o.remove("disable"));
            let _ = (enable, disable);
            if clock.is_none() {
                eprintln!("job {r}: è nativo in Topics, si modifica lì (qui solo enable, disable, rm, run)");
                return Some(1);
            }
            if patch.as_object().is_some_and(|p| !p.is_empty()) {
                match tc::patch(&base, &id, &patch) {
                    Ok(Some(why)) => eprintln!("{}", tc::held_notice(&id, &why)),
                    Ok(None) => {}
                    Err(e) => return fail(e),
                }
            }
            None
        }
    }
}

fn cron(home: &Path, argv: &[String]) -> i32 {
    let (sub, rest) = argv.split_first().map_or(("list", &[][..]), |(s, r)| (s.as_str(), r));
    let (mut o, pos) = opts(rest, &["id", "limit", "sort", "at", "every", "cron", "tz", "message", "agent", "model", "channel", "to", "account", "command", "command-argv", "command-cwd", "command-env", "name", "timeout-seconds", "session", "turn", "remind", "host", "host-reason"], &[("-m", "--message"), ("-t", "--turn")]);
    // `--help` must never reach a handler: `cron add --at +45m --help` once created a real job (card 0515fd88)
    if argv.iter().any(|a| a == "--help" || a == "-h") {
        println!("uso: cron <list|runs|run|add|edit|rm|enable|disable> [opzioni]; per `add`: --name N (--at QUANDO | --every D | --cron E) (--message T | --remind T | --command C) [--tz Z|local] [--host principale|mac --host-reason R]");
        return 0;
    }
    // i cron a condizione di OpenClaw non esistono qui: meglio dirlo che fare un cron qualunque
    if o.contains_key("trigger-script") {
        return unsupported("cron --trigger-script");
    }
    // accepted-then-ignored options are refused: a job must not be born without what was asked (card ca2b762b)
    let refused: &[&str] = match sub {
        "add" => &["session", "sort", "limit", "id"],
        "edit" => &["session", "sort", "limit"],
        _ => &["session", "sort"],
    };
    for &k in refused {
        if o.contains_key(k) {
            eprintln!("cron: --{k} non ha effetto qui e non viene scritto nel job; tolta l'opzione");
            return 2;
        }
    }
    // an edit says ok only for what it writes: `--command` used to exit 0 and change nothing (01/01)
    if sub == "edit" && let Some(k) = o.keys().filter(|k| !EDIT_TAKES.contains(&k.as_str())).min() {
        eprintln!("cron edit: --{k} non si può cambiare qui, il job resta com'era (si cambiano: --{})", EDIT_TAKES.join(", --"));
        return 2;
    }
    let r#ref = o.get("id").cloned().or_else(|| pos.first().cloned()).unwrap_or_default();
    if let Some(code) = topics_dispatch(home, sub, &r#ref, &mut o, rest) {
        return code;
    }
    let res: Result<(), String> = match sub {
        "list" => {
            let (code, out) = sub_out(home, &["cron-list"]);
            let mut d: Value = serde_json::from_str(&out).unwrap_or(Value::Null);
            if let Some(jobs) = d["jobs"].as_array_mut() {
                if !o.contains_key("all") && o.contains_key("json") {
                    jobs.retain(|j| j["enabled"] == true);
                }
            }
            if o.contains_key("json") {
                println!("{d}");
            } else {
                for j in d["jobs"].as_array().into_iter().flatten() {
                    let id = j["id"].as_str().unwrap_or("");
                    println!("{}  {}  {}", &id[..id.len().min(8)], if j["enabled"] == true { "on " } else { "off" }, j["name"].as_str().unwrap_or(""));
                }
            }
            return code;
        }
        "runs" => {
            let lim = o.get("limit").cloned().unwrap_or_else(|| "20".into());
            // `cron-runs` resolves the id and says why it refuses one: its stderr must reach the caller
            return Command::new(exe()).env("JARVIS_CHANNELS_HOME", home).args(["cron-runs", &r#ref, &lim]).status().map_or(1, |s| s.code().unwrap_or(1));
        }
        "run" => {
            // un job che non c'è non parte: il 03/11 «ok» su un id inesistente ha nascosto per giorni la riflessione persa
            let jobs: Vec<Value> = std::fs::read_to_string(home.join("jobs.json")).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
            // the same resolution as runs/edit/rm: on an ambiguous prefix the first match used to start
            let j = match crate::cron::find_job(&jobs, &r#ref) {
                Ok(i) => &jobs[i],
                Err(e) => {
                    if rest.iter().any(|a| a == "--json") {
                        let reason = if e.starts_with("id ambiguo") { "ambiguous" } else { "not-found" };
                        println!("{}", serde_json::json!({"ok": false, "reason": reason, "jobId": r#ref}));
                    }
                    eprintln!("{e}");
                    return 1;
                }
            };
            let id = j["id"].as_str().unwrap_or_default();
            // a job of the other machine is refused here, before answering "started": it must not run on this one
            let state = crate::host_role::read_dir_state(home);
            if !state.lists(j["host"].as_str()) {
                eprintln!("job {} non gira su questa macchina (host {}, ruolo {})", r#ref, j["host"].as_str().unwrap_or("principale"), state.role.as_str());
                return 1;
            }
            // come OpenClaw: parte e si torna subito, il giro finisce nel registro
            let log = std::fs::OpenOptions::new().create(true).append(true).open(home.join("cron-run.log"));
            let mut c = Command::new(exe());
            c.env("JARVIS_CHANNELS_HOME", home).args(["cron-run", id]).stdin(Stdio::null());
            if let Ok(l) = log {
                c.stdout(l.try_clone().map(Stdio::from).unwrap_or(Stdio::null())).stderr(Stdio::from(l));
            }
            #[cfg(unix)]
            {
                use std::os::unix::process::CommandExt;
                c.process_group(0);
            }
            return match c.spawn() {
                Ok(_) => {
                    // con --json la risposta di OpenClaw: la riflessione notturna la legge, «avviato» la faceva fallire ogni notte
                    if rest.iter().any(|a| a == "--json") {
                        println!("{}", serde_json::json!({"ok": true, "enqueued": true, "jobId": id}));
                    } else {
                        println!("avviato");
                    }
                    0
                }
                Err(e) => {
                    eprintln!("{e}");
                    1
                }
            };
        }
        "get" | "show" => {
            let jobs: Vec<Value> = std::fs::read_to_string(home.join("jobs.json")).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
            return match crate::cron::find_job(&jobs, &r#ref) {
                Ok(i) => {
                    println!("{}", serde_json::to_string_pretty(&jobs[i]).unwrap());
                    0
                }
                Err(e) => {
                    eprintln!("{e}");
                    1
                }
            };
        }
        "rm" | "remove" | "delete" => jobs_rw(home, |js| {
            js.remove(crate::cron::find_job(js, &r#ref)?);
            println!("rimosso");
            Ok(())
        }),
        "enable" | "disable" => jobs_rw(home, |js| {
            let i = crate::cron::find_job(js, &r#ref)?;
            js[i]["paused"] = json!(sub == "disable");
            Ok(())
        }),
        "edit" => jobs_rw(home, |js| {
            let i = crate::cron::find_job(js, &r#ref)?;
            let j = &mut js[i];
            edit_job(j, &o, &r#ref)?;
            if o.contains_key("enable") || o.contains_key("disable") {
                j["paused"] = json!(o.contains_key("disable"));
            }
            Ok(())
        }),
        "add" | "create" => {
            // senza nome il job si chiamava «lavoro»: nell'elenco non si capiva cosa fosse
            let name = o.get("name").cloned().or_else(|| pos.first().cloned())
                .or_else(|| o.get("remind").or(o.get("message")).map(|m| m.chars().take(60).collect::<String>().trim().to_string()))
                .unwrap_or_else(|| "lavoro".into());
            let s = match schedule(&o) {
                Ok(Some(s)) => s,
                Ok(None) => return unsupported("cron add senza --at/--every/--cron"),
                Err(e) => {
                    eprintln!("{e}");
                    return 1;
                }
            };
            // un promemoria semplice non scomoda il modello: all'ora giusta parte il testo così com'è
            let run = if let Some(text) = o.get("remind") {
                json!({"kind": "command", "argv": [exe().display().to_string(), "echo", format!("⏰ {}", text.trim())]})
            } else if o.contains_key("command-argv") || o.contains_key("command") {
                let argv = match command_argv(&o) {
                    Ok(a) => a,
                    Err(e) => {
                        eprintln!("cron add: {e}");
                        return 2;
                    }
                };
                let mut r = json!({"kind": "command", "argv": argv});
                if let Some(c) = o.get("command-cwd") {
                    r["cwd"] = json!(c);
                }
                r
            } else {
                let mut r = json!({"kind": "agent", "prompt": o.get("message").cloned().or_else(|| pos.get(1).cloned()).unwrap_or_default()});
                if let Some(a) = o.get("agent") {
                    r["agent"] = json!(a);
                }
                if let Some(m) = o.get("model") {
                    r["model"] = json!(m);
                }
                r
            };
            // il 02/12 `--timeout-seconds` era accettato e mai scritto: una prova chiesta a 12000 s è stata fermata a 3600
            let mut run = run;
            if let Some(e) = o.get("command-env") {
                match command_env(e, &run) {
                    Ok(e) => run["env"] = e,
                    Err(e) => {
                        eprintln!("cron add: {e}");
                        return 2;
                    }
                }
            }
            if let Some(t) = o.get("timeout-seconds") {
                match timeout_seconds(t, &run) {
                    Ok(t) => run["timeoutSeconds"] = json!(t),
                    Err(e) => {
                        eprintln!("cron add: {e}");
                        return 2;
                    }
                }
            }
            // dal turno di una chat (`--turn <id>`, o le variabili del turno nel Bash degli ospiti) l'esito torna in quella chat:
            // al 04/11 i promemoria creati in chat nascevano senza destinazione, giravano e non arrivavano a nessuno
            let from_turn = if o.contains_key("channel") { None } else { turn_chat(home, o.get("turn").map(String::as_str)) };
            // un turno nominato ma non trovato è un errore, non un promemoria muto (06/11: `-t 1` creava un job senza destinazione).
            // Un turno di cron senza chat (`-`) invece esiste: il job nasce senza destinazione, come lui. Il 23/11 la catena
            // «Zeno: temi notaio e Archivolto» si è sentita dire «il turno non esiste» al tentativo 6 (turno 995629)
            let chatless = o.get("turn").is_some_and(|n| turn_without_chat(home, n));
            if let (Some(n), None, false, false) = (o.get("turn"), &from_turn, o.contains_key("channel"), chatless) {
                eprintln!("cron add: il turno {n} non esiste o è chiuso da più di 24 ore, il promemoria non saprebbe a chi arrivare");
                return 2;
            }
            let deliver = if let Some(d) = from_turn {
                // il thread viaggia con la chat: un promemoria chiesto in un thread torna nel thread
                let mut v = json!({"channel": d.channel, "chat": d.chat});
                if let Some(t) = d.thread {
                    v["thread"] = json!(t);
                }
                v
            } else if o.contains_key("announce") || o.contains_key("channel") {
                let ch = o.get("channel").map_or("last", |s| s);
                match o.get("to") {
                    Some(to) if ch != "last" => {
                        let (k, chat) = destination(ch, to, o.get("account").map(String::as_str));
                        json!({"channel": k, "chat": chat})
                    }
                    _ => json!({"channel": main_chat(home).0, "chat": "principale"}),
                }
            } else {
                Value::Null
            };
            // the host is one of the two exact words: a typo would make a job that runs nowhere
            let host = match o.get("host").map(String::as_str) {
                None => None,
                Some(h @ ("principale" | "mac")) => Some(h.to_string()),
                Some(h) => {
                    eprintln!("cron add: --host {h:?} non valido, usa \"principale\" o \"mac\"");
                    return 2;
                }
            };
            let id = uuid();
            let mut j = json!({"id": id, "name": name, "paused": o.contains_key("disabled"), "schedule": s, "run": run, "deliver": deliver});
            if let Some(h) = host {
                j["host"] = json!(h);
            }
            if let Some(r) = o.get("host-reason") {
                j["host_reason"] = json!(r);
            }
            let base = crate::topics_cron::base(home);
            // a clock's definition is on disk, paused, before Topics is asked: Topics judges what it reads there
            let native = base.is_some() && crate::topics_cron::runs_natively(&j["run"], &j["deliver"], j["host"].is_string());
            if base.is_some() && !native {
                j["paused"] = json!(true);
            }
            let file = home.join("jobs.json");
            let before = std::fs::read(&file).ok();
            let written = if native {
                Ok(())
            } else {
                jobs_rw(home, |js| {
                    js.push(j.clone());
                    Ok(())
                })
            };
            let after = std::fs::read(&file).ok();
            let r = written.and_then(|()| {
                let Some(base) = &base else { return Ok(()) };
                let enabled = !o.contains_key("disabled");
                match crate::topics_cron::create(base, &id, &name, &j["schedule"], &j["run"], &j["deliver"], j["host"].is_string(), enabled, home, &exe()) {
                    Ok(held) => {
                        if let Some(why) = held {
                            eprintln!("{}", crate::topics_cron::held_notice(&id, &why));
                        }
                        Ok(())
                    }
                    Err(e) => {
                        // refused or unreachable: the definition of a clock nobody keeps goes away
                        if !native {
                            // untouched since: back to the very bytes it had; otherwise only this entry goes
                            match &before {
                                Some(bytes) if std::fs::read(&file).ok() == after => {
                                    let _ = std::fs::write(&file, bytes);
                                }
                                _ => {
                                    let _ = jobs_rw(home, |js| {
                                        js.retain(|x| x["id"] != id.as_str());
                                        Ok(())
                                    });
                                }
                            }
                        }
                        Err(e)
                    }
                }
            });
            if r.is_ok() {
                println!("{}", serde_json::to_string_pretty(&json!({"id": id, "name": name})).unwrap());
            }
            r
        }
        _ => return unsupported(&format!("cron {sub}")),
    };
    match res {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("{e}");
            1
        }
    }
}

/// La chat del turno nominato con `--turn` (in corso, o chiuso da meno di 24 ore), o quella delle variabili del turno.
pub fn turn_chat(home: &Path, turn: Option<&str>) -> Option<crate::store::TurnDest> {
    if let Some(n) = turn {
        let db = crate::store::open(home.join("channels.sqlite").to_str()?).ok()?;
        return crate::store::turn_dest(&db, n, crate::store::TURN_DEST_MAX_AGE_MS).filter(|d| d.channel != "-");
    }
    let (channel, chat) = (crate::envvar::var("JARVIS_TURN_CHANNEL").ok()?, crate::envvar::var("JARVIS_TURN_CHAT").ok()?);
    let thread = crate::envvar::var("JARVIS_TURN_THREAD").ok().filter(|t| !t.is_empty());
    (!channel.is_empty() && channel != "-" && !chat.is_empty()).then_some(crate::store::TurnDest { channel, chat, thread })
}

/// Il turno `n` c'è (in corso, o chiuso da meno di 24 ore) ma non ha una chat: è il turno di un cron con `deliver: null`.
fn turn_without_chat(home: &Path, n: &str) -> bool {
    let Some(db) = home.join("channels.sqlite").to_str().and_then(|p| crate::store::open(p).ok()) else { return false };
    crate::store::turn_dest(&db, n, crate::store::TURN_DEST_MAX_AGE_MS).is_some_and(|d| d.channel == "-")
}

/// Un id come quelli di OpenClaw (uuid v4), senza una dipendenza in più.
pub fn uuid() -> String {
    let mut b = [0u8; 16];
    if std::fs::File::open("/dev/urandom").and_then(|mut f| std::io::Read::read_exact(&mut f, &mut b)).is_err() {
        let n = crate::store::now_ms() as u128 ^ (std::process::id() as u128) << 64;
        b = n.to_le_bytes();
    }
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &h[..8], &h[8..12], &h[12..16], &h[16..20], &h[20..])
}

/// Whether the service is loaded: launchd on macOS, systemd (user manager first, then the system one) elsewhere.
fn service_running() -> bool {
    let ok = |c: &mut Command| c.stdout(Stdio::null()).stderr(Stdio::null()).status().is_ok_and(|s| s.success());
    if cfg!(target_os = "macos") {
        let uid = Command::new("id").arg("-u").output().map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).unwrap_or_default();
        return ok(Command::new("launchctl").args(["print", &format!("gui/{uid}/com.jarvis.channels")]));
    }
    ok(Command::new("systemctl").args(["--user", "is-active", "--quiet", "jarvis-channels"])) || ok(Command::new("systemctl").args(["is-active", "--quiet", "jarvis-channels"]))
}

fn channels(home: &Path, argv: &[String]) -> i32 {
    if argv.first().map(String::as_str) != Some("status") {
        return unsupported(&format!("channels {}", argv.first().map_or("", |s| s)));
    }
    let c = cfg(home);
    let up = service_running();
    let wa = home.join("whatsapp-connected").exists();
    let mut acc = serde_json::Map::new();
    for (ch, v) in c["channels"].as_object().into_iter().flatten() {
        let names: Vec<String> = if ch == "discord" { v.as_object().map(|m| m.keys().cloned().collect()).unwrap_or_default() } else { vec!["default".into()] };
        let list: Vec<Value> = names.iter().map(|n| json!({"accountId": n, "configured": true, "running": up, "connected": up && (ch != "whatsapp" || wa)})).collect();
        acc.insert(ch.clone(), json!(list));
    }
    println!("{}", json!({"channelAccounts": acc}));
    0
}

pub async fn main(home: &Path, argv: &[String]) -> i32 {
    let (cmd, rest) = argv.split_first().map_or(("", &[][..]), |(c, r)| (c.as_str(), r));
    match cmd {
        "message" => message(home, rest),
        "agent" => agent(home, rest).await,
        "gateway" => gateway(home, rest).await,
        "cron" => cron(home, rest),
        "channels" => channels(home, rest),
        // il JSON della salute di OpenClaw (code di ingresso e il resto) qui non si calcola, e non lo legge più nessuno:
        // meglio un errore che un testo su cui jq si rompe
        "health" | "salute" if rest.iter().any(|a| a == "--json") => unsupported("health --json"),
        "health" | "salute" => crate::health::cli(home),
        "--version" | "-V" => {
            // JC_COMMIT is set by tools/publish.sh at compile time; a hand-built binary says so
            println!("jarvis-channels {} commit {}", env!("CARGO_PKG_VERSION"), option_env!("JC_COMMIT").unwrap_or("unknown"));
            0
        }
        _ => unsupported(&argv.iter().take(2).cloned().collect::<Vec<_>>().join(" ")),
    }
}

/// The argv of a command job, from `--command-argv` or `--command`: the same check for `add` and `edit`.
fn command_argv(o: &HashMap<String, String>) -> Result<Value, String> {
    if let Some(raw) = o.get("command-argv") {
        let v: Option<Vec<String>> = serde_json::from_str(raw).ok();
        return v.filter(|a| a.first().is_some_and(|p| !p.trim().is_empty())).map(|a| json!(a))
            .ok_or_else(|| format!("--command-argv {raw:?}: serve un elenco JSON di stringhe, il programma per primo"));
    }
    match o.get("command").filter(|c| !c.trim().is_empty()) {
        Some(c) => Ok(json!(["/bin/sh", "-lc", c])),
        None => Err("--command è vuoto: serve il comando da lanciare".into()),
    }
}

/// What `cron edit` can change. Anything else is refused: an option it ignored looked like an edit that worked.
const EDIT_TAKES: &[&str] = &["id", "at", "every", "cron", "tz", "message", "model", "command", "command-argv", "command-cwd", "command-env", "name", "timeout-seconds", "enable", "disable", "force", "json"];

/// Writes an edit into the job, or says why it cannot: nothing asked for is dropped in silence.
fn edit_job(j: &mut Value, o: &HashMap<String, String>, r: &str) -> Result<(), String> {
    if let Some(s) = schedule(o)? {
        guard_recurring(&j["schedule"], &s, flag_on(o, "force"), j["name"].as_str().unwrap_or(""))?;
        j["schedule"] = s;
    } else if let Some(tz) = o.get("tz") {
        // il 28/11 `edit <id> --tz local` rispondeva ok e non cambiava niente: il fuso da solo sposta un cron
        if j["schedule"]["kind"] != "cron" {
            return Err(format!("job {r}: --tz da solo cambia solo un job --cron; per un --at dai l'ora con l'offset"));
        }
        j["schedule"]["tz"] = json!(tz_word(tz));
    }
    let is_command = j["run"]["kind"] == "command";
    for (option, field) in [("message", "prompt"), ("model", "model")] {
        let Some(v) = o.get(option) else { continue };
        if j["run"]["kind"] != "agent" {
            return Err(format!("job {r}: --{option} vale solo per un lavoro d'agente, questo lancia un comando"));
        }
        j["run"][field] = json!(v);
    }
    if let Some(option) = ["command", "command-argv", "command-cwd"].into_iter().find(|k| !is_command && o.contains_key(*k)) {
        return Err(format!("job {r}: --{option} vale solo per un lavoro a comando, questo è d'agente"));
    }
    if o.contains_key("command") || o.contains_key("command-argv") {
        j["run"]["argv"] = command_argv(o).map_err(|e| format!("job {r}: {e}"))?;
    }
    if let Some(c) = o.get("command-cwd") {
        j["run"]["cwd"] = json!(c);
    }
    if let Some(n) = o.get("name") {
        j["name"] = json!(n);
    }
    if let Some(t) = o.get("timeout-seconds") {
        let t = timeout_seconds(t, &j["run"]).map_err(|e| format!("job {r}: {e}"))?;
        j["run"]["timeoutSeconds"] = json!(t);
    }
    if let Some(e) = o.get("command-env") {
        let e = command_env(e, &j["run"]).map_err(|e| format!("job {r}: {e}"))?;
        j["run"]["env"] = e;
    }
    Ok(())
}

fn tz_word(tz: &str) -> &str {
    let tz = tz.trim();
    if tz.is_empty() || tz.eq_ignore_ascii_case("local") { "local" } else { tz }
}

/// `--command-env` is a JSON object of string values, only for a command job.
fn command_env(raw: &str, run: &Value) -> Result<Value, String> {
    if run["kind"] != "command" {
        return Err("--command-env vale solo per un lavoro a comando (--command o --command-argv)".into());
    }
    let v: Value = serde_json::from_str(raw).map_err(|_| format!("--command-env {raw:?}: serve un oggetto JSON {{\"NOME\":\"valore\"}}"))?;
    if v.as_object().is_some_and(|m| m.values().all(Value::is_string)) { Ok(v) } else { Err(format!("--command-env {raw:?}: serve un oggetto JSON di stringhe")) }
}

/// Il tetto di un lavoro a comando, in secondi. Un turno d'agente ha il suo tetto fisso: lì l'opzione non vale.
fn timeout_seconds(raw: &str, run: &Value) -> Result<u64, String> {
    if run["kind"] != "command" {
        return Err("--timeout-seconds vale solo per un lavoro a comando (--command o --command-argv)".into());
    }
    raw.trim().parse::<u64>().ok().filter(|t| *t > 0).ok_or_else(|| format!("--timeout-seconds {raw:?}: serve un numero di secondi"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `cron add --help` prints help and leaves jobs.json untouched.
    #[test]
    fn help_never_creates_a_job() {
        let home = std::env::temp_dir().join(format!("jc-help-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        for args in [&["add", "--help"][..], &["add", "--at", "+45m", "--name", "x", "--message", "m", "--help"], &["add", "-h"], &["--help"]] {
            let a: Vec<String> = args.iter().map(|s| s.to_string()).collect();
            assert_eq!(cron(&home, &a), 0);
            assert!(!home.join("jobs.json").exists(), "{args:?}");
        }
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn main_chat_reads_rules_owners() {
        let c: MainCfg = serde_json::from_value(json!({"rules": {"owners": ["discord:1", "whatsapp:+3900"]}})).unwrap();
        assert_eq!(main_chat_of(&c), ("whatsapp".into(), "3900".into()));
        let c: MainCfg = serde_json::from_value(json!({"regole": {"proprietari": ["whatsapp:+3911"]}})).unwrap();
        assert_eq!(main_chat_of(&c).1, "3911");
        let c: MainCfg = serde_json::from_value(json!({"main": {"channel": "discord", "chat": "7"}})).unwrap();
        assert_eq!(main_chat_of(&c), ("discord".into(), "7".into()));
    }

    #[test]
    fn saved_turn_keys_and_unknown_keys() {
        assert_eq!(channel_session(Some("whatsapp:3900:")), Some(("whatsapp".into(), "3900@s.whatsapp.net".into(), None)));
        assert_eq!(channel_session(Some("discord:5:9")), Some(("discord".into(), "5".into(), Some("9".into()))));
        assert!(channel_session(Some("agent:main:main")).is_none());
        let home = std::env::temp_dir().join(format!("jc-chiave-{}", std::process::id()));
        std::fs::create_dir_all(&home).unwrap();
        let rt = tokio::runtime::Runtime::new().unwrap();
        assert_eq!(rt.block_on(turn(&home, "x", Some("pippo"), None, true, None, None, false)), 2);
    }

    #[test]
    fn options_and_destinations() {
        crate::fuso::pin(chrono_tz::Europe::Rome); // tz-fixed: test, i casi sono scritti a Roma
        let a: Vec<String> = ["send", "--channel", "discord", "-m", "ciao", "--target=channel:42", "--json"].iter().map(|s| s.to_string()).collect();
        let (o, pos) = opts(&a, &["channel", "message"], &[("-m", "--message")]);
        assert_eq!((o["channel"].as_str(), o["message"].as_str(), o["target"].as_str(), o.contains_key("json")), ("discord", "ciao", "channel:42", true));
        assert_eq!(pos, vec!["send"]);
        assert_eq!(destination("discord", "channel:42", Some("visione")), ("discord:visione".into(), "42".into()));
        assert_eq!(every("2h"), 120);
        assert!(when_at("2026-11-04T10:00", None).unwrap().starts_with("2026-11-04T10:00:00+01:00"));
        assert_eq!(uuid().len(), 36);
    }

    /// `cron add --host` writes only the two exact words; `cron run` of a job of the other machine is refused before
    /// anything starts.
    #[test]
    fn cron_add_host_and_run_of_the_other_machine() {
        let home = std::env::temp_dir().join(format!("jc-host-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        let a = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<String>>();
        assert_eq!(cron(&home, &a(&["add", "--name", "x", "--every", "5m", "--command-argv", "[\"true\"]", "--host", "Mac"])), 2);
        assert_eq!(cron(&home, &a(&["add", "--name", "bk", "--every", "5m", "--command-argv", "[\"true\"]", "--host", "mac", "--host-reason", "Keychain"])), 0);
        let jobs: Vec<Value> = serde_json::from_str(&std::fs::read_to_string(home.join("jobs.json")).unwrap()).unwrap();
        assert_eq!(jobs.len(), 1, "the miscased host created nothing");
        assert_eq!((jobs[0]["host"].as_str(), jobs[0]["host_reason"].as_str()), (Some("mac"), Some("Keychain")));
        let id = jobs[0]["id"].as_str().unwrap().to_string();
        if crate::envvar::var("JARVIS_HOST_ROLE").is_err() {
            std::fs::write(home.join("host-role"), "principale").unwrap();
            assert_eq!(cron(&home, &a(&["run", &id[..8]])), 1, "a mac job does not start on the main node");
        }
        let _ = std::fs::remove_dir_all(&home);
    }

    /// `edit --tz` senza `--cron` sposta il fuso di un cron (28/11: rispondeva ok e non cambiava niente).
    #[test]
    fn the_zone_alone_moves_a_cron_job() {
        let home = std::env::temp_dir().join(format!("jc-solo-fuso-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        let jobs = json!([
            // tz-fixed: test (un cron scritto prima, a Roma, che il test sposta su local)
            {"id": "bbbbbbbb-0000", "name": "punto", "paused": false, "schedule": {"kind": "cron", "expr": "*/30 7-22 * * *", "tz": "Europe/Rome"}, "run": {"kind": "command", "argv": ["x"]}},
            {"id": "cccccccc-0000", "name": "una volta", "paused": false, "schedule": {"kind": "at", "at": "2026-11-29T09:00:00+00:00"}, "run": {"kind": "command", "argv": ["x"]}}
        ]);
        std::fs::write(home.join("jobs.json"), jobs.to_string()).unwrap();
        let read = || -> Vec<Value> { serde_json::from_str(&std::fs::read_to_string(home.join("jobs.json")).unwrap()).unwrap() };
        let edit = |id: &str, tz: &str| cron(&home, &["edit", id, "--tz", tz].iter().map(|s| s.to_string()).collect::<Vec<_>>());
        assert_eq!(edit("bbbbbbbb", "Local"), 0);
        assert_eq!(read()[0]["schedule"], json!({"kind": "cron", "expr": "*/30 7-22 * * *", "tz": "local"}));
        // un nome inventato si rifiuta, e un job a data unica non si sposta col solo fuso
        assert_ne!(edit("bbbbbbbb", "Marte/Olimpo"), 0);
        assert_eq!(read()[0]["schedule"]["tz"], "local");
        assert_ne!(edit("cccccccc", "local"), 0);
        assert_eq!(read()[1]["schedule"]["at"], "2026-11-29T09:00:00+00:00");
        let _ = std::fs::remove_dir_all(&home);
    }

    /// Un `edit --at` su un lavoro ricorrente è rifiutato e lascia il job com'era (13/11: l'avviso mail importanti).
    #[test]
    fn editing_a_recurring_job_into_a_one_shot_is_refused() {
        let home = std::env::temp_dir().join(format!("jc-ricorrente-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        // tz-fixed: test
        let sched = json!({"kind": "cron", "expr": "*/10 7-23 * * *", "tz": "Europe/Rome"});
        let jobs = json!([{"id": "aaaaaaaa-0000", "name": "avviso", "paused": false, "schedule": sched, "run": {"kind": "command", "argv": ["x"]}}]);
        std::fs::write(home.join("jobs.json"), jobs.to_string()).unwrap();
        let read = || -> Vec<Value> { serde_json::from_str(&std::fs::read_to_string(home.join("jobs.json")).unwrap()).unwrap() };
        let edit = |extra: &[&str]| {
            let mut a: Vec<String> = ["edit", "aaaaaaaa", "--at", "2026-11-13T19:50"].iter().map(|s| s.to_string()).collect();
            a.extend(extra.iter().map(|s| s.to_string()));
            cron(&home, &a)
        };
        assert_ne!(edit(&[]), 0);
        assert_eq!(read()[0]["schedule"], sched);
        // un'altra cadenza ricorrente resta permessa, e `--force` apre la porta a chi lo vuole davvero
        let a: Vec<String> = ["edit", "aaaaaaaa", "--cron", "0 9 * * *"].iter().map(|s| s.to_string()).collect();
        assert_eq!(cron(&home, &a), 0);
        // `--force=false` and friends are NOT a force
        for off in [&["--force=false"][..], &["--force=no"], &["--force=0"], &["--force=maybe"], &["--force", "false"], &["--force", "no"]] {
            assert_ne!(edit(off), 0, "{off:?}");
            assert_eq!(read()[0]["schedule"]["kind"], "cron", "{off:?}");
        }
        assert_eq!(edit(&["--force"]), 0);
        assert_eq!(read()[0]["schedule"]["kind"], "at");
        let _ = std::fs::remove_dir_all(&home);
    }

    /// «Ricordami domani alle 9» da una chat: il job nasce col nome giusto e consegna nella chat del turno.
    #[test]
    fn a_reminder_from_a_turn_goes_back_to_that_chat() {
        crate::fuso::pin(chrono_tz::Europe::Rome); // tz-fixed: test, i casi sono scritti a Roma
        let home = std::env::temp_dir().join(format!("jc-promemoria-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        let db = crate::store::open(home.join("channels.sqlite").to_str().unwrap()).unwrap();
        db.lock().unwrap().execute("INSERT INTO turns (id, key, channel, chat, chat_type, text, status, created) VALUES (7, 'k', 'whatsapp', '500000000004@s.whatsapp.net', 'dm', 'ricordami', 'pending', 0)", []).unwrap();
        let a: Vec<String> = ["add", "--turn", "7", "--at", "2026-11-05T09:00", "--remind", "chiamare Luigi di Armatore"].iter().map(|s| s.to_string()).collect();
        assert_eq!(cron(&home, &a), 0);
        let jobs: Vec<Value> = serde_json::from_str(&std::fs::read_to_string(home.join("jobs.json")).unwrap()).unwrap();
        let j = &jobs[0];
        assert_eq!(j["name"], "chiamare Luigi di Armatore");
        assert_eq!(j["deliver"], json!({"channel": "whatsapp", "chat": "500000000004@s.whatsapp.net"}));
        assert_eq!(j["schedule"]["at"], "2026-11-05T09:00:00+01:00");
        assert_eq!(j["run"]["argv"][1], "echo");
        assert_eq!(j["run"]["argv"][2], "⏰ chiamare Luigi di Armatore");
        // il job vale per il servizio: si legge come Job
        let _: crate::cron::Job = serde_json::from_value(j.clone()).unwrap();
        // un turno chiuso da più di 24 ore (created 0) non presta più la sua chat
        db.lock().unwrap().execute("UPDATE turns SET status = 'done' WHERE id = 7", []).unwrap();
        assert!(turn_chat(&home, Some("7")).is_none());
        let _ = std::fs::remove_dir_all(&home);
    }
}
