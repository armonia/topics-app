//! I lavori che un turno lancia su Topics (comandi con `run_command`, sottoagenti) e il loro ingresso nel registro
//! `bg_jobs`. Qui solo la lettura e la registrazione: chi li guarda nel tempo e riferisce in chat è il tick.
use crate::bg::{self, NewJob};
use crate::store::{self, Db};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Mutex;

/// Quanti messaggi di una chat di Topics legge il tick (`messages?limit=`; il server taglia a 500). Il risveglio di un
/// agente o la sua riga di ripiego sono un messaggio fra gli altri: in una chat affollata, trenta messaggi in dieci minuti
/// (una conversazione viva col proprietario, un agente che scrive molto) li spingevano fuori dalla finestra e la chat
/// riceveva «⏸️ non ho l'esito» al posto dell'esito che Topics aveva già scritto.
pub const MESSAGES_LIMIT: usize = 100;

/// Ciò che il tick e la chiusura di un turno chiedono a Topics. Un trait perché le prove lo sostituiscono.
/// Sincrono: chi lo chiama lo fa da un thread di blocco.
pub trait Probe: Send + Sync {
    /// La chat di Topics di una conversazione (`engine::conv_key`).
    fn topic_for(&self, conv: &str) -> Option<String>;
    /// `GET /api/scripts`: tutti i comandi, di tutte le chat.
    fn scripts(&self) -> Result<Value, String>;
    /// `GET /api/topics/<id>/live-work`: righe `agent` e `command` della chat.
    fn live_work(&self, topic: &str) -> Result<Value, String>;
    /// `GET /api/topics/<id>/messages?limit=MESSAGES_LIMIT`: `{messages: […]}`, dal più vecchio. Pesa centinaia di KB: lo legge solo
    /// chi aspetta un risveglio. Senza questa lettura il tick non decide niente sugli esiti.
    fn messages(&self, _topic: &str) -> Result<Value, String> {
        Err("messaggi non leggibili".into())
    }
    /// `GET /api/scripts/<id>/output`: ciò che il comando ha stampato (le ultime righe servono a dire perché è fallito).
    fn script_output(&self, _process_id: &str) -> Result<String, String> {
        Err("output non leggibile".into())
    }
    /// Come `script_output`, con il file che Topics segue per quel comando (`follows`: lo stdout rediretto), se c'è.
    fn script_log(&self, process_id: &str) -> Result<(String, Option<String>), String> {
        self.script_output(process_id).map(|o| (o, None))
    }
    /// `GET /api/scripts/<id>/end`: how a command ended, also once `GET /api/scripts` no longer lists it (it keeps only
    /// the latest finished ones). An error is «not known»: an unknown id, or a Topics without the route.
    fn script_end(&self, _process_id: &str) -> Result<Value, String> {
        Err("fine del comando non leggibile".into())
    }
    /// `POST /api/digest/reply`: the owner's text as a possible reply to the decision digest. Without a reading the message goes on as a normal one.
    fn digest_reply(&self, _text: &str) -> Result<Value, String> {
        Err("riepilogo non raggiungibile".into())
    }
    /// L'ultima risposta finita di un sottoagente di Topics (`agent` = il suo agentId, che è anche la sua chat), letta dalla
    /// sua chat: serve quando il risveglio col suo esito non arriva al padre. `Ok(None)` = Topics ha risposto ma un esito
    /// non c'è (risposta in volo, chiusa male, un avanzamento).
    fn agent_reply(&self, _agent: &str) -> Result<Option<String>, String> {
        Err("risposta dell'agente non leggibile".into())
    }
    /// Il segno di vita di un sottoagente di Topics (`agent` = agentId = la sua chat): l'ora (ms) del suo ultimo messaggio,
    /// o adesso se un suo comando è in corso. È ciò che dice se è fermo (`tick::TurnQueue::stale`): la frase di live-work no,
    /// un orchestratore vivo da giorni ripete la stessa («ok / ok ma 2 no») e veniva chiuso come fermo (23/11, 5 su 6).
    /// `Ok(None)` = la chat non ha messaggi; `Err` = non si sa, e chi chiede non decide niente.
    fn agent_last_activity(&self, _agent: &str) -> Result<Option<i64>, String> {
        Err("attività dell'agente non leggibile".into())
    }
    /// La trascrizione della sessione `claude -p` di un turno nel muro (una riga JSON per voce).
    fn transcript(&self, _key: &str) -> Result<String, String> {
        Err("trascrizione non leggibile".into())
    }
    /// I comandi bash che il turno ha eseguito (creato a `since_ms`): dalla trascrizione nel muro, da Topics altrove.
    fn turn_commands(&self, conv: &str, key: &str, walled: bool, since_ms: i64) -> Result<Vec<String>, String> {
        if walled {
            return self.transcript(key).map(|t| crate::detached::commands_from_transcript(&t, since_ms));
        }
        let topic = self.topic_for(conv).ok_or_else(|| "la chat non ha una conversazione in Topics".to_string())?;
        self.messages(&topic).map(|m| crate::detached::commands_from_messages(&m, since_ms))
    }
}

/// Il token agente di Topics dal Portachiavi (vuoto se manca); `TOPICS_AGENT_TOKEN` lo sostituisce nelle prove.
pub fn topics_token() -> String {
    if let Ok(t) = std::env::var("TOPICS_AGENT_TOKEN") {
        return t;
    }
    crate::secrets::lookup("topics", "agent-token").unwrap_or_default()
}

/// Topics vero, in locale. Mai `/scripts/<id>/wait`: aprirebbe un watch e Topics non risveglierebbe più l'agente.
pub struct HttpProbe {
    home: PathBuf,
    base: Option<String>,
    token: Mutex<Option<String>>,
}

impl HttpProbe {
    /// Indirizzo da engine.json e token dal Portachiavi, letto alla prima richiesta che lo vuole.
    pub fn new(home: PathBuf) -> Self {
        HttpProbe { home, base: None, token: Mutex::new(None) }
    }

    /// Indirizzo e token dati (le prove).
    pub fn at(home: PathBuf, base: &str, token: &str) -> Self {
        HttpProbe { home, base: Some(base.into()), token: Mutex::new(Some(token.into())) }
    }

    fn base(&self) -> String {
        self.base.clone().unwrap_or_else(|| crate::engine::topics_base(&self.home))
    }

    fn token(&self) -> String {
        let mut t = self.token.lock().unwrap();
        if t.is_none() {
            *t = Some(topics_token()).filter(|s| !s.is_empty());
        }
        t.clone().unwrap_or_default()
    }

    fn get(&self, path: &str, auth: bool) -> Result<Value, String> {
        let agent = crate::engine::http(10);
        let url = format!("{}{path}", self.base());
        let mut req = agent.get(&url);
        if auth {
            let token = self.token();
            req = req.header("authorization", &format!("Bearer {token}")).header("x-agent-token", &token);
        }
        let (code, body) = crate::revalidate::get(req, &url).map_err(|e| format!("Topics non risponde: {e}"))?;
        if code != 200 {
            return Err(format!("Topics: HTTP {code} su {path}"));
        }
        body.map_err(|e| format!("Topics: risposta illeggibile su {path}: {e}"))
    }
}

impl Probe for HttpProbe {
    fn digest_reply(&self, text: &str) -> Result<Value, String> {
        crate::card::Topics::new(self.base(), self.token(), "").call("POST", "/api/digest/reply", Some(&json!({ "text": text })))
    }
    fn topic_for(&self, conv: &str) -> Option<String> {
        crate::engine::topic_id(&self.home, conv)
    }
    fn scripts(&self) -> Result<Value, String> {
        self.get("/api/scripts", false)
    }
    fn live_work(&self, topic: &str) -> Result<Value, String> {
        self.get(&format!("/api/topics/{topic}/live-work"), true)
    }
    fn messages(&self, topic: &str) -> Result<Value, String> {
        // No `fit=1`: a page cut by weight can leave out the message looked for (FEEDCOST-09).
        self.get(&format!("/api/topics/{topic}/messages?limit={MESSAGES_LIMIT}"), true)
    }
    fn agent_reply(&self, agent: &str) -> Result<Option<String>, String> {
        // le ultime righe bastano: l'esito è l'ultima risposta dell'assistente
        self.get(&format!("/api/topics/{agent}/messages?limit=5"), true).map(|v| last_reply(&v))
    }
    fn agent_last_activity(&self, agent: &str) -> Result<Option<i64>, String> {
        // un comando della sua chat ancora in corso: è vivo adesso, anche se l'ultimo messaggio è di ore fa
        if self.get("/api/scripts", false).is_ok_and(|v| running_in(&v, agent)) {
            return Ok(Some(crate::store::now_ms()));
        }
        self.get(&format!("/api/topics/{agent}/messages?limit=1&fit=1"), true).map(|v| last_activity(&v))
    }
    fn script_output(&self, process_id: &str) -> Result<String, String> {
        let v = self.get(&format!("/api/scripts/{process_id}/output"), false)?;
        Ok(v["output"].as_str().unwrap_or_default().to_string())
    }
    fn script_log(&self, process_id: &str) -> Result<(String, Option<String>), String> {
        let v = self.get(&format!("/api/scripts/{process_id}/output"), false)?;
        Ok((v["output"].as_str().unwrap_or_default().to_string(), v["follows"].as_str().map(str::to_string)))
    }
    fn script_end(&self, process_id: &str) -> Result<Value, String> {
        self.get(&format!("/api/scripts/{process_id}/end"), false)
    }
    fn transcript(&self, key: &str) -> Result<String, String> {
        let sessions: std::collections::HashMap<String, String> =
            std::fs::read_to_string(self.home.join("sessions.json")).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
        let sid = sessions.get(key).ok_or_else(|| "il turno non ha una sessione".to_string())?;
        let found = crate::engine::transcript_file(sid);
        std::fs::read_to_string(found.ok_or_else(|| "trascrizione non trovata".to_string())?).map_err(|e| e.to_string())
    }
}

/// Come è finito un lavoro che a registrazione era già concluso.
#[derive(Debug, Clone, PartialEq)]
pub struct End {
    /// Lo stato di bg_jobs: «ended», «failed» o «closed» (fermato da una persona: nessun avviso).
    pub state: &'static str,
    pub exit_code: Option<i64>,
    pub at: i64,
}

/// Un comando o un agente trovato in Topics, pronto per il registro.
#[derive(Debug, Clone, PartialEq)]
pub struct Launch {
    /// «command» o «agent».
    pub kind: &'static str,
    /// processId o id dell'agente: lo stesso che compare nel blocco del risveglio.
    pub reference: String,
    pub label: String,
    pub started: i64,
    pub wakes: bool,
    pub end: Option<End>,
    /// Il lavoro che l'agente dice di rilanciare (`retry_of` nella chiamata che l'ha avviato): il suo processId o agentId.
    /// Lo riempie `attach_retries` leggendo i messaggi; `launches_from` non lo sa.
    pub retry_of: Option<String>,
}

/// Un istante di Topics: millisecondi, oppure la stringa ISO che scrive `/api/scripts` («2026-11-05T10:27:18.077Z»).
pub(crate) fn instant(v: &Value) -> Option<i64> {
    match v {
        Value::Number(n) => n.as_i64(),
        Value::String(s) => chrono::DateTime::parse_from_rfc3339(s).ok().map(|d| d.timestamp_millis()),
        _ => None,
    }
}

fn non_empty(v: &Value) -> bool {
    v.as_array().is_some_and(|a| !a.is_empty())
}

/// L'ultima risposta dell'assistente in una chat di Topics (`{messages: […]}`, dal più vecchio), se è finita bene
/// (`endReason: done`) e non è un avanzamento («⏳ …»). Il testo è l'ultimo blocco di testo: `content` incolla tutti i
/// blocchi senza spazio («…settembre.Leggo la chat…**Risultato: …»), e l'esito sta sempre in fondo. Il 18/11 (lavoro 930)
/// l'esito «5.100 €» stava qui mentre la chat riceveva «non ho l'esito dell'agente».
pub fn last_reply(messages: &Value) -> Option<String> {
    let last = messages["messages"].as_array()?.iter().rev().find(|m| m["role"] == "assistant")?;
    if last["endReason"] != "done" {
        return None;
    }
    let parsed;
    let blocks = match &last["blocks"] {
        Value::String(s) => {
            parsed = serde_json::from_str::<Value>(s).unwrap_or(Value::Null);
            &parsed
        }
        b => b,
    };
    let from_blocks = blocks.as_array().and_then(|b| b.iter().rev().filter(|b| b["kind"] == "text").filter_map(|b| b["text"].as_str()).find(|t| !t.trim().is_empty()));
    let text = from_blocks.or_else(|| last["content"].as_str()).map(str::trim).filter(|t| !t.is_empty())?;
    (!text.starts_with('⏳')).then(|| text.to_string())
}

/// L'ora del messaggio più recente di una chat di Topics (`{messages: […]}`, campo `timestamp` ISO o millisecondi).
pub fn last_activity(messages: &Value) -> Option<i64> {
    messages["messages"].as_array()?.iter().filter_map(|m| instant(&m["timestamp"])).max()
}

/// C'è un comando in corso nella chat `topic` (`/api/scripts`, `topicId`)?
pub fn running_in(scripts: &Value, topic: &str) -> bool {
    scripts["scripts"].as_array().is_some_and(|a| a.iter().any(|s| s["topicId"] == topic && s["status"] == "running"))
}

/// I lavori della chat `topic` partiti fra `since_ms` e `until_ms` (se dato): comandi, anche già finiti, e agenti.
/// I server (porte aperte) non sono lavori: restano accesi per sempre e non finiscono mai. `live_work` può mancare.
pub fn launches_from(scripts: &Value, live_work: &Value, topic: &str, since_ms: i64, until_ms: Option<i64>) -> Vec<Launch> {
    let rows = live_work["rows"].as_array().map(Vec::as_slice).unwrap_or_default();
    let id_of = |r: &Value| r["id"].as_str().map(str::to_string);
    let commands = || rows.iter().filter(|r| r["kind"] == "command");
    let listening: HashSet<String> = commands().filter(|r| non_empty(&r["listen"])).filter_map(id_of).collect();
    let silent: HashSet<String> = commands().filter(|r| r["wakes"] == false).filter_map(id_of).collect();
    let inside = |t: i64| t >= since_ms && until_ms.is_none_or(|u| t <= u);
    let mut out = Vec::new();
    for s in scripts["scripts"].as_array().map(Vec::as_slice).unwrap_or_default() {
        let (Some(id), Some(started)) = (s["processId"].as_str(), instant(&s["startedAt"])) else { continue };
        if s["topicId"] != topic || !inside(started) || non_empty(&s["ports"]) || listening.contains(id) {
            continue;
        }
        let Some(end) = script_end(s, started) else { continue };
        out.push(Launch { kind: "command", reference: id.into(), label: clean_label(s["scriptName"].as_str().unwrap_or("")), started, wakes: !silent.contains(id), end, retry_of: None });
    }
    for r in rows.iter().filter(|r| r["kind"] == "agent") {
        let (Some(id), Some(started)) = (id_of(r), instant(&r["startedAt"])) else { continue };
        if !inside(started) {
            continue;
        }
        let end = (r["state"] == "ended").then(|| End { state: "ended", exit_code: None, at: instant(&r["endedAt"]).unwrap_or(started) });
        out.push(Launch { kind: "agent", reference: id, label: clean_label(r["name"].as_str().unwrap_or("")), started, wakes: true, end, retry_of: None });
    }
    out
}

/// Un istante dentro la finestra di un turno (o di una risposta): da `since_ms` a `until_ms`, se dato.
fn within(t: i64, since_ms: i64, until_ms: Option<i64>) -> bool {
    t >= since_ms && until_ms.is_none_or(|u| t <= u)
}

/// Gli agenti di live-work nati prima della finestra e attivi dentro: ancora al lavoro, o finiti dopo il suo inizio. Solo
/// per loro un incarico in più (`send_to_agent`) è possibile, e solo allora vale la pena leggere i messaggi, che pesano.
fn older_agents(live_work: &Value, since_ms: i64) -> Vec<&Value> {
    let rows = live_work["rows"].as_array().map(Vec::as_slice).unwrap_or_default();
    rows.iter()
        .filter(|r| r["kind"] == "agent" && instant(&r["startedAt"]).is_some_and(|s| s < since_ms))
        .filter(|r| r["state"] != "ended" || instant(&r["endedAt"]).is_some_and(|e| e >= since_ms))
        .collect()
}

/// Gli incarichi in più dati nella finestra a un sottoagente nato prima: la chat gira una richiesta nuova all'agente che
/// già esiste con `send_to_agent`, e `launches_from`, che guarda solo chi è nato nella finestra, non lo vedeva. Senza un
/// lavoro nel registro niente ⏳ e niente esito: il 13/11 due incarichi così (una landing, un archivio di temi) sono passati
/// senza una riga in chat. Conta solo una chiamata riuscita (un 409 «sta ancora lavorando» non consegna niente); il lavoro
/// parte dall'ora della prima chiamata nella finestra e porta il nome dell'agente.
pub fn resends_from(messages: &Value, live_work: &Value, since_ms: i64, until_ms: Option<i64>) -> Vec<Launch> {
    let older = older_agents(live_work, since_ms);
    if older.is_empty() {
        return vec![];
    }
    let rows = messages["messages"].as_array().map(Vec::as_slice).unwrap_or_default();
    let mut out: Vec<Launch> = Vec::new();
    for m in rows.iter().filter(|m| m["role"] == "assistant") {
        for b in m["blocks"].as_array().into_iter().flatten().filter(|b| b["kind"] == "tool") {
            let tc = &b["toolCall"];
            let name = tc["name"].as_str().unwrap_or("");
            if name != "send_to_agent" && !name.ends_with("__send_to_agent") {
                continue;
            }
            let result = tool_result(tc);
            if tc["status"] == "error" || !result.trim_start().starts_with("sent to") {
                continue;
            }
            let Some(agent) = tc["args"]["agent_id"].as_str().or_else(|| tc["detail"]["args"]["agent_id"].as_str()) else { continue };
            let Some(at) = instant(&tc["startedAt"]).or_else(|| instant(&m["timestamp"])) else { continue };
            if !within(at, since_ms, until_ms) || out.iter().any(|l| l.reference == agent) {
                continue;
            }
            let Some(row) = older.iter().find(|r| r["id"].as_str() == Some(agent)) else { continue };
            // live-work può dare ancora la fine dell'incarico di prima: conta solo una fine venuta dopo la chiamata
            let end = (row["state"] == "ended").then(|| instant(&row["endedAt"])).flatten().filter(|e| *e >= at).map(|e| End { state: "ended", exit_code: None, at: e });
            out.push(Launch { kind: "agent", reference: agent.into(), label: clean_label(row["name"].as_str().unwrap_or("")), started: at, wakes: true, end, retry_of: None });
        }
    }
    out
}

/// I messaggi completano ciò che live-work e /api/scripts dicono dei lavori di una finestra: chi rilancia un guasto
/// (`retry_of`) e gli incarichi in più ai sottoagenti già nati. Si leggono solo se c'è qualcosa da registrare o un agente
/// nato prima della finestra ancora attivo dentro. Torna l'errore di lettura, se c'è.
pub fn complete_from_messages(launches: &mut Vec<Launch>, live_work: &Value, since_ms: i64, until_ms: Option<i64>, messages: impl FnOnce() -> Result<Value, String>) -> Option<String> {
    let resends = !older_agents(live_work, since_ms).is_empty();
    if launches.is_empty() && !resends {
        return None;
    }
    let m = match messages() {
        Ok(m) => m,
        Err(e) => return Some(e),
    };
    attach_retries(launches, &m);
    for l in resends_from(&m, live_work, since_ms, until_ms) {
        if !launches.iter().any(|o| o.kind == l.kind && o.reference == l.reference) {
            launches.push(l);
        }
    }
    None
}

/// Gli id che una chiamata di strumento dichiara nel suo risultato: `processId=…` di run_command, `agentId=…` dei sottoagenti.
fn ids_in_result(result: &str) -> Vec<String> {
    ["processId=", "agentId="]
        .iter()
        .filter_map(|key| result.split_once(key))
        .map(|(_, rest)| rest.chars().take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_')).collect::<String>())
        .filter(|id| !id.is_empty())
        .collect()
}

/// The text a tool call returned, wherever Topics puts it. `leanToolCall` (shared/lean-tool-call.ts) drops `toolCall.result`
/// when `detail` carries the same string, and on the messages this crate reads it always does: `run_command` is a shell
/// detail with the text in `detail.output` (shared/tool-detail.ts), `spawn_agent` and the MCP tools keep it in
/// `detail.result`, a read in `detail.content`.
fn tool_result(tc: &Value) -> &str {
    let d = &tc["detail"];
    tc["result"].as_str().or_else(|| d["output"].as_str()).or_else(|| d["result"].as_str()).or_else(|| d["content"].as_str()).unwrap_or("")
}

/// I rilanci dichiarati nei messaggi di una chat (`{messages: […]}`): per ogni chiamata di strumento con `retry_of` fra gli
/// argomenti, l'id del lavoro che ha avviato (dal suo risultato) e quello che rilancia. È l'unico legame fra un lavoro e il
/// guasto che rimedia: nessun orario, nessuna finestra. Una chiamata ancora senza risultato non lega niente.
pub fn retries_in(messages: &Value) -> HashMap<String, String> {
    let rows = messages["messages"].as_array().map(Vec::as_slice).unwrap_or_default();
    let mut out = HashMap::new();
    for b in rows.iter().filter(|m| m["role"] == "assistant").flat_map(|m| m["blocks"].as_array().into_iter().flatten()).filter(|b| b["kind"] == "tool") {
        let retry = match &b["toolCall"]["args"]["retry_of"] {
            Value::String(s) if !s.trim().is_empty() => s.trim().to_string(),
            Value::Number(n) => n.to_string(),
            _ => continue,
        };
        for id in ids_in_result(tool_result(&b["toolCall"])) {
            out.insert(id, retry.clone());
        }
    }
    out
}

/// Segna sui lavori trovati quelli che i messaggi dichiarano come rilancio di un altro.
pub fn attach_retries(launches: &mut [Launch], messages: &Value) {
    let retries = retries_in(messages);
    for l in launches.iter_mut() {
        l.retry_of = retries.get(&l.reference).filter(|r| **r != l.reference).cloned();
    }
}

/// Il rilancio fatto senza `retry_of`: un comando nuovo, nato rispondendo al guasto di `failed`, con lo stesso identico comando
/// di uno solo di quei lavori falliti (`command` di /api/scripts) è il suo rilancio. La notifica di Topics non nominava
/// `retry_of` e l'agente rilanciava senza: ogni guasto ripartiva dal primo tentativo e si offriva un altro rilancio a ogni
/// giro (08/11, verifica del sesto giro). Non è un orario: un comando diverso, o uguale a più guasti, resta una catena sua.
pub fn attach_same_command(launches: &mut [Launch], scripts: &Value, failed: &[String]) {
    let rows = scripts["scripts"].as_array().map(Vec::as_slice).unwrap_or_default();
    let command = |id: &str| rows.iter().find(|s| s["processId"].as_str() == Some(id)).and_then(|s| s["command"].as_str()).map(str::trim).filter(|c| !c.is_empty());
    for l in launches.iter_mut().filter(|l| l.kind == "command" && l.retry_of.is_none()) {
        let Some(mine) = command(&l.reference) else { continue };
        let same: Vec<&String> = failed.iter().filter(|f| **f != l.reference && command(f) == Some(mine)).collect();
        if let [only] = same.as_slice() {
            l.retry_of = Some((*only).clone());
        }
    }
}

/// The relaunch of a lost agent. `spawn_agent` takes no `retry_of`, so the agent cannot name the job it relaunches: in the
/// answer to the round on ONE lost agent (`lost_prompt` asks for a single `spawn_agent`), the one new agent with no other
/// link is its relaunch. Two new agents, or none, link nothing: no guess between them.
pub fn attach_lone_agent(launches: &mut [Launch], lost: &str) {
    let mut fresh = launches.iter_mut().filter(|l| l.kind == "agent" && l.retry_of.is_none() && l.reference != lost);
    if let (Some(only), None) = (fresh.next(), fresh.next()) {
        only.retry_of = Some(lost.to_string());
    }
}

/// Come finisce una riga di /api/scripts: `Some(None)` = in corso, `Some(Some(end))` = finita, `None` = stato che qui non
/// si conosce (la riga non è un lavoro da registrare).
fn script_end(s: &Value, started: i64) -> Option<Option<End>> {
    match s["status"].as_str() {
        Some("running") => Some(None),
        Some(st @ ("done" | "error")) => {
            // «stopped» è la persona che ferma: nessun risveglio e niente da dire. Un -1 senza è una morte anomala
            let state = if st == "done" { "ended" } else if s["stopped"] == true { "closed" } else { "failed" };
            Some(Some(End { state, exit_code: s["exitCode"].as_i64(), at: instant(&s["completedAt"]).unwrap_or(started) }))
        }
        _ => None,
    }
}

/// Un comando GIÀ registrato com'è adesso in /api/scripts, trovato per processId e basta.
#[derive(Debug, Clone, PartialEq)]
pub struct ScriptRow {
    /// `None` = ancora in corso (anche con uno stato che qui non si conosce: nel dubbio vive).
    pub end: Option<End>,
    pub pid: Option<u32>,
}

/// Lo stato di un comando già nel registro. Niente dei filtri di `launches_from` (chat, porte aperte, `listen`): quelli
/// decidono cosa registrare, non se un lavoro che già seguiamo è ancora vivo. Un processo che apre una porta o un
/// figlio che ascolta (un `claude -p` con un server MCP) spariva dall'elenco e veniva dato per perso (08/11, lavoro 8).
pub fn script_row(scripts: &Value, process_id: &str) -> Option<ScriptRow> {
    let s = scripts["scripts"].as_array()?.iter().find(|s| s["processId"].as_str() == Some(process_id))?;
    let started = instant(&s["startedAt"]).unwrap_or(0);
    Some(ScriptRow { end: script_end(s, started).flatten(), // 0 e 1 non sono mai il figlio di nessuno: un pid così non dice niente sul processo
    pid: s["pid"].as_u64().and_then(|p| u32::try_from(p).ok()).filter(|p| *p > 1) })
}

/// The end of a command from `GET /api/scripts/<id>/end` (the field names of a list row). `None` = not ended.
pub fn end_of(body: &Value) -> Option<End> {
    script_end(body, instant(&body["startedAt"]).unwrap_or(0)).flatten()
}

/// Il nome con cui un lavoro si presenta in chat quando non ne ha uno leggibile.
pub const GENERIC_LABEL: &str = "il lavoro lanciato";

/// Il nome di un comando o di un agente com'è leggibile da chi ha scritto: niente percorsi, estensioni, hash o id.
/// Vuoto, o fatto solo di id, diventa «il lavoro lanciato».
pub fn clean_label(raw: &str) -> String {
    // only a path loses its folders: in a title with spaces a slash is part of the words («slide 12/12)»)
    let trimmed = raw.trim();
    let spaced = trimmed.contains(char::is_whitespace);
    let base = if spaced { trimmed } else { trimmed.rsplit('/').next().unwrap_or("") };
    let base = ["sh", "py", "js", "mjs", "ts", "rb"].iter().find_map(|e| base.strip_suffix(&format!(".{e}"))).unwrap_or(base);
    // in a title with spaces numbers are words («pagine 11/12», «report 2026»): only a file or slug name drops its number-only pieces;
    // a hex id (digits and letters a-f, like «9f3a21») goes everywhere
    let id_like = |t: &str| (!spaced && !t.chars().any(char::is_alphabetic)) || (t.len() >= 4 && t.chars().all(|c| c.is_ascii_hexdigit()) && t.chars().any(|c| c.is_ascii_digit()) && t.chars().any(|c| c.is_ascii_alphabetic()));
    let words: Vec<&str> = base.split(|c: char| c == '-' || c == '_' || c.is_whitespace()).filter(|t| !t.is_empty() && !id_like(t)).collect();
    let label = words.join(" ");
    // «proc-9f3a21» resta «proc»: una parola sola di quelle che Topics usa per i suoi id non dice cosa si sta facendo
    if label.is_empty() || matches!(label.to_lowercase().as_str(), "proc" | "process" | "script" | "agent" | "task" | "job" | "cmd" | "command") {
        return GENERIC_LABEL.into();
    }
    let cut: String = label.chars().take(60).collect();
    // never end inside an open parenthesis (a job shown as «⏳ Slide (12»)
    let cut = match (cut.rfind('('), cut.rfind(')')) {
        (Some(o), c) if c.is_none_or(|c| c < o) && label.chars().count() > 60 => cut[..o].to_string(),
        _ => cut,
    };
    cut.trim_end().to_string()
}

/// Dove riferisce un lavoro e con quali regole: la destinazione e il Meta di un turno, o quelli di un lavoro già registrato.
#[derive(Debug, Clone)]
pub struct Origin {
    pub turn_id: i64,
    pub key: String,
    pub channel: String,
    pub chat: String,
    pub thread: Option<String>,
    pub chat_type: String,
    /// Il Meta, JSON così com'è.
    pub meta: String,
}

impl Origin {
    /// Eredita da un lavoro (la catena: ciò che un agente risvegliato lancia risponde dove rispondeva il lavoro svegliato).
    pub fn from_job(db: &Db, job: i64) -> Option<Origin> {
        db.lock()
            .unwrap()
            .query_row("SELECT turn_id, key, channel, chat, thread, chat_type, meta FROM bg_jobs WHERE id = ?1", [job], |r| {
                Ok(Origin { turn_id: r.get(0)?, key: r.get(1)?, channel: r.get(2)?, chat: r.get(3)?, thread: r.get(4)?, chat_type: r.get(5)?, meta: r.get(6)? })
            })
            .ok()
    }

    /// The chat of a turn, if what it launches on Topics is followed there.
    pub fn from_turn(db: &Db, turn: i64) -> Option<Origin> {
        let o = db
            .lock()
            .unwrap()
            .query_row("SELECT id, key, channel, chat, thread, chat_type, COALESCE(meta, '{}') FROM turns WHERE id = ?1", [turn], |r| {
                Ok(Origin { turn_id: r.get(0)?, key: r.get(1)?, channel: r.get(2)?, chat: r.get(3)?, thread: r.get(4)?, chat_type: r.get(5)?, meta: r.get(6)? })
            })
            .ok()?;
        let meta: crate::turn::Meta = serde_json::from_str(&o.meta).unwrap_or_default();
        followed(&o.key, &o.channel, &meta).then_some(o)
    }
}

/// The turns whose launches go to the registry: the owner's without walls and the work for a group, where there is a chat.
pub(crate) fn followed(key: &str, channel: &str, meta: &crate::turn::Meta) -> bool {
    channel != "-" && ((meta.owner && !meta.walled) || key.starts_with(crate::turn::JARVIS_WORK_PREFIX))
}

/// The conversations (`engine::conv_key`) of the turns finished since `since`, among those with followed launches.
pub(crate) fn recent_convs(db: &Db, since: i64) -> std::collections::BTreeSet<String> {
    let c = db.lock().unwrap();
    let Ok(mut q) = c.prepare("SELECT key, channel, chat_type, COALESCE(meta, '{}') FROM turns WHERE created > ?1 AND status = 'done'") else { return Default::default() };
    let rows = q.query_map([since], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?)));
    rows.map(|rows| {
        rows.flatten()
            .filter_map(|(key, channel, chat_type, meta)| {
                let meta: crate::turn::Meta = serde_json::from_str(&meta).unwrap_or_default();
                followed(&key, &channel, &meta).then(|| crate::engine::conv_key(&key, meta.owner, &chat_type).to_string())
            })
            .collect()
    })
    .unwrap_or_default()
}

/// Registra i lavori trovati. Torna quanti sono nuovi (un lavoro già registrato resta com'è).
pub fn register(db: &Db, topic: &str, origin: &Origin, launches: &[Launch]) -> usize {
    register_ids(db, topic, origin, launches).len()
}

/// Come `register`, ma torna gli id dei lavori nuovi. Un lavoro che dichiara `retry_of` verso un lavoro del registro è il suo
/// rilancio: entra nella sua catena e risponde dove rispondeva lui; tutti gli altri sono il primo tentativo di una catena
/// nuova e rispondono dove dice `origin`.
pub fn register_ids(db: &Db, topic: &str, origin: &Origin, launches: &[Launch]) -> Vec<i64> {
    let mut fresh = Vec::new();
    for l in launches {
        let retried = l.retry_of.as_deref().and_then(|r| bg::find(db, topic, r));
        let inherited = retried.and_then(|id| Origin::from_job(db, id));
        let origin = inherited.as_ref().unwrap_or(origin);
        let job = NewJob {
            turn_id: origin.turn_id,
            key: &origin.key,
            channel: &origin.channel,
            chat: &origin.chat,
            thread: origin.thread.as_deref(),
            chat_type: &origin.chat_type,
            topic_id: topic,
            kind: l.kind,
            reference: &l.reference,
            label: &l.label,
            eta_min: None,
            meta: &origin.meta,
            wakes: l.wakes,
            started: l.started,
        };
        let Some(id) = bg::register_in_chain(db, &job, retried) else { continue };
        fresh.push(id);
        if let Some(e) = &l.end {
            bg::settle(db, id, e.state, e.exit_code, e.at);
            // fermato da una persona: chi guarda la catena non lo deve scambiare per un lavoro finito bene
            if e.state == "closed" {
                let _ = db.lock().unwrap().execute("INSERT OR IGNORE INTO bg_notes (job_id, mark) VALUES (?1, 'fermato')", [id]);
            }
        }
    }
    fresh
}

/// Legge Topics e registra ciò che la chat ha lanciato dopo `since_ms`. Un GET che non riesce non ferma niente:
/// ciò che si è letto si registra comunque, e l'errore torna a chi chiama perché lo annoti.
pub fn watch(db: &Db, probe: &dyn Probe, conv: &str, origin: &Origin, since_ms: i64, until_ms: Option<i64>) -> Result<usize, String> {
    let topic = probe.topic_for(conv).ok_or_else(|| "la chat non ha una conversazione in Topics".to_string())?;
    let scripts = probe.scripts();
    let live = probe.live_work(&topic);
    let mut errors: Vec<String> = [&scripts, &live].iter().filter_map(|r| r.as_ref().err().cloned()).collect();
    // ciò che si è letto si registra anche se l'altra metà manca: i comandi si riconoscono dalle porte, che stanno in /api/scripts
    let null = Value::Null;
    let live = live.as_ref().unwrap_or(&null);
    let mut launches = launches_from(scripts.as_ref().unwrap_or(&null), live, &topic, since_ms, until_ms);
    // i messaggi (pesanti) si leggono solo se servono: dicono quali lavori rilanciano un guasto e quali incarichi sono
    // andati a un sottoagente già nato
    errors.extend(complete_from_messages(&mut launches, live, since_ms, until_ms, || probe.messages(&topic)));
    let n = register(db, &topic, origin, &launches);
    if errors.is_empty() { Ok(n) } else { Err(errors.join("; ")) }
}

/// A fine turno: i lavori lanciati dal turno `turn` (creato a `created_ms`) entrano nel registro. `said` è il testo con cui
/// il turno si è chiuso: la stima che ci sta dentro diventa quella dei suoi lavori (`eta_from_announcement`).
/// Torna l'errore della lettura, perché chi chiama possa ritentarla (`retry_read`).
pub fn after_turn(db: &Db, probe: &dyn Probe, conv: &str, origin: &Origin, created_ms: i64, said: &str) -> Result<(), String> {
    let read = watch(db, probe, conv, origin, created_ms, None);
    match &read {
        Ok(n) if *n > 0 => store::note(db, "bg_registrati", &format!("turno:{} {n}", origin.turn_id)),
        Ok(_) => {}
        Err(e) => store::note(db, "bg_non_letto", &format!("turno:{} {e}", origin.turn_id)),
    }
    // the estimate said with `invia` mid-turn comes first: from 23/11 every announcement went that way and the final
    // text was NO_REPLY, so the jobs kept «stima non data» (0 of 43 jobs with an estimate on 23-24/11)
    apply_announced_etas(db, origin.turn_id, created_ms);
    eta_from_announcement(db, origin.turn_id, said, store::now_ms());
    read.map(|_| ())
}

/// Un errore che un nuovo tentativo non cambia: la chat non ha una conversazione in Topics.
pub fn is_permanent(error: &str) -> bool {
    error.contains("la chat non ha una conversazione in Topics")
}

/// Il turno (o il giro) ha detto di aver fatto partire un lavoro: «ho fatto partire», «ho lanciato», «lancio», «parto con»,
/// o una promessa (`promises::is_promise`). Serve a dire se un lavoro annunciato è rimasto senza registro.
pub fn announces_work(text: &str) -> bool {
    static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| regex::Regex::new(r"(?i)\b(ho\s+(appena\s+)?(fatto\s+partire|lanciat[oaie]|avviat[oaie])|lancio|faccio\s+partire|parto\s+(con|ora|adesso))\b").unwrap()).is_match(text)
        || crate::promises::is_promise(text)
}

fn has_jobs(db: &Db, turn_id: i64) -> bool {
    db.lock().unwrap().query_row("SELECT COUNT(*) FROM bg_jobs WHERE turn_id = ?1", [turn_id], |r| r.get::<_, i64>(0)).unwrap_or(0) > 0
}

/// I nuovi tentativi di leggere i lanci di un turno dopo un errore, alle pause date. Leggono fino a `until_ms` (l'ora del
/// primo errore): oltre ci sono i lanci dei turni dopo. Tentativi finiti senza lettura: la nota `bg_non_letto_definitivo` e,
/// se il turno o ciò che Jarvis ha detto in quella chat da `since_ms` annunciava un lavoro, `lavoro_annunciato_non_seguito`
/// (the reliability bar counts it as red).
#[allow(clippy::too_many_arguments)]
pub async fn retry_read(db: Db, probe: std::sync::Arc<dyn Probe>, conv: String, origin: Origin, since_ms: i64, until_ms: i64, said: String, pauses: Vec<std::time::Duration>) {
    let mut last = String::new();
    for pause in pauses {
        tokio::time::sleep(pause).await;
        let (d, p, c, o) = (db.clone(), probe.clone(), conv.clone(), origin.clone());
        match tokio::task::spawn_blocking(move || watch(&d, p.as_ref(), &c, &o, since_ms, Some(until_ms))).await {
            Ok(Ok(n)) => {
                store::note(&db, "bg_letto_al_nuovo_tentativo", &format!("turno:{} {n}", origin.turn_id));
                apply_announced_etas(&db, origin.turn_id, since_ms);
                eta_from_announcement(&db, origin.turn_id, &said, store::now_ms());
                return;
            }
            Ok(Err(e)) if is_permanent(&e) => return,
            // una lettura a metà (i messaggi, pesanti, non letti) che ha comunque registrato i lavori del turno basta
            Ok(Err(e)) if has_jobs(&db, origin.turn_id) => {
                store::note(&db, "bg_letto_al_nuovo_tentativo", &format!("turno:{} in parte: {e}", origin.turn_id));
                return;
            }
            Ok(Err(e)) => last = e,
            Err(_) => last = "errore interno".into(),
        }
    }
    store::note(&db, "bg_non_letto_definitivo", &format!("turno:{} {last}", origin.turn_id));
    let told: Vec<String> = {
        let c = db.lock().unwrap();
        c.prepare("SELECT text FROM chat_log WHERE chat = ?1 AND IFNULL(thread, '') = IFNULL(?2, '') AND who = 'Jarvis' AND t >= ?3")
            .and_then(|mut q| q.query_map(rusqlite::params![origin.chat, origin.thread, since_ms], |r| r.get(0)).map(|m| m.flatten().collect()))
            .unwrap_or_default()
    };
    if announces_work(&said) || told.iter().any(|t| announces_work(t)) {
        store::note(&db, "lavoro_annunciato_non_seguito", &format!("turno:{} {}:{} {last}", origin.turn_id, origin.channel, origin.chat));
    }
}

/// A message sent with `invia` (origin `invio:<turn>`) that carries an estimate: it is noted with its time, because the
/// outbox empties the text on delivery and the jobs of the turn are registered only when the turn ends (`after_turn`).
/// Jobs already registered take it at once.
pub fn note_announced_eta(db: &Db, turn_id: i64, text: &str, at: i64) {
    let Some(left) = crate::tick::eta_from_text(text) else { return };
    let _ = db.lock().unwrap().execute("INSERT INTO log (t, what, detail) VALUES (?1, 'eta_annunciata', ?2)", rusqlite::params![at, format!("turno:{turn_id} {left} {at}")]);
    set_eta(db, turn_id, left, at);
}

/// How long a delivery time told to the chat stays on record: the longest work seen ran a couple of days.
const DELIVERY_TIME_KEEP_MS: i64 = 7 * 86_400_000;

/// A message leaving for the chat at `at` with a delivery time («entro le 19:00», «la consegna slitta alle 13:30»): it
/// is kept with the turn that said it, for the ⏳ lines of the work (`delivery_due`). The ⏳ lines the code writes carry
/// the step of a job, not a word given to the person: of the `bg:` origins only the agent's answers and outcomes count.
pub fn note_delivery_time(db: &Db, m: &crate::outbox::Message, at: i64) {
    let mut origin = m.origin.split(':');
    let kind = origin.next().unwrap_or_default();
    let id = origin.next().and_then(|i| i.parse::<i64>().ok());
    let said = match kind {
        "invio" | "turno" | "manda" => true,
        "bg" => matches!(origin.next(), Some("appeso" | "esito")),
        _ => false,
    };
    let Some(due) = said.then(|| crate::promises::delivery_time(m.text, at)).flatten() else { return };
    let c = db.lock().unwrap();
    let turn: Option<i64> = match kind {
        "invio" | "turno" => id,
        "bg" => c.query_row("SELECT turn_id FROM bg_jobs WHERE id = ?1", [id], |r| r.get(0)).ok(),
        _ => None,
    };
    let _ = c.execute("DELETE FROM delivery_times WHERE t < ?1", [at - DELIVERY_TIME_KEEP_MS]);
    let _ = c.execute("INSERT INTO delivery_times (channel, chat, thread, turn_id, t, due) VALUES (?1, ?2, ?3, ?4, ?5, ?6)", rusqlite::params![m.channel, m.chat, m.thread, turn, at, due]);
}

/// The last delivery time told about the work of this chat that started at `started`. A time said by a turn belongs to
/// the works that turn launched; one said by a turn that launched nothing, or by no turn, belongs to the work only if
/// no other was running in the thread then.
pub(crate) fn delivery_due(db: &Db, channel: &str, chat: &str, thread: Option<&str>, started: i64) -> Option<i64> {
    db.lock()
        .unwrap()
        .query_row(
            "SELECT d.due FROM delivery_times d
             WHERE EXISTS (SELECT 1 FROM bg_jobs b WHERE b.turn_id = d.turn_id AND b.channel = ?1 AND b.chat = ?2
                           AND COALESCE(b.thread, '') = COALESCE(?3, '') AND COALESCE(b.work_started, b.started) = ?4)
                OR (d.channel = ?1 AND d.chat = ?2 AND COALESCE(d.thread, '') = COALESCE(?3, '') AND d.t >= ?4
                    AND NOT EXISTS (SELECT 1 FROM bg_jobs b WHERE b.turn_id = d.turn_id)
                    AND NOT EXISTS (SELECT 1 FROM bg_jobs b WHERE b.channel = ?1 AND b.chat = ?2
                                    AND COALESCE(b.thread, '') = COALESCE(?3, '') AND COALESCE(b.work_started, b.started) <> ?4
                                    AND COALESCE(b.work_started, b.started) <= d.t AND (b.state = 'running' OR COALESCE(b.ended, 0) >= d.t)))
             ORDER BY d.t DESC, d.rowid DESC LIMIT 1",
            rusqlite::params![channel, chat, thread, started],
            |r| r.get(0),
        )
        .ok()
}

/// The estimates sent with `invia` since `since` (`note_announced_eta`) go to the turn's jobs that have none, oldest
/// first, each counted from when it was said. Returns how many jobs took one.
pub fn apply_announced_etas(db: &Db, turn_id: i64, since: i64) -> usize {
    announced_etas(db, turn_id, since).into_iter().map(|(left, at)| set_eta(db, turn_id, left, at)).sum()
}

/// The estimates noted by `note_announced_eta` for this turn, oldest first: `(minutes left, said at)`.
fn announced_etas(db: &Db, turn_id: i64, since: i64) -> Vec<(i64, i64)> {
    let c = db.lock().unwrap();
    let Ok(mut q) = c.prepare("SELECT detail FROM log WHERE t >= ?1 AND what = 'eta_annunciata' AND detail LIKE ?2 ORDER BY t") else { return vec![] };
    let rows = q.query_map(rusqlite::params![since, format!("turno:{turn_id} %")], |r| r.get::<_, String>(0));
    rows.map(|it| {
        it.filter_map(Result::ok)
            .filter_map(|d| {
                let mut p = d.split(' ').skip(1).map(str::parse::<i64>);
                Some((p.next()?.ok()?, p.next()?.ok()?))
            })
            .collect()
    })
    .unwrap_or_default()
}

/// La stima detta annunciando il lavoro («ci vogliono circa 40 minuti») è la prima che si ha: vale per i lavori di quel
/// turno che non ne hanno una, contata dal via di ognuno. Senza, la riga ⏳ diceva «stima non data» finché l'agente non ne
/// scriveva una in un passo; quella detta dopo la sostituisce (`tick::learn_eta`). Torna quanti lavori l'hanno presa.
pub fn eta_from_announcement(db: &Db, turn_id: i64, said: &str, now: i64) -> usize {
    let Some(left) = crate::tick::eta_from_text(said) else { return 0 };
    set_eta(db, turn_id, left, now)
}

/// `left` minutes from `at` become the estimate of the turn's jobs that have none of their own, counted from the start of
/// the work each one belongs to (`work_started`). One inherited from the work (`eta_inherited`) gives way: the turn that
/// launched the job has just said a fresher one.
fn set_eta(db: &Db, turn_id: i64, left: i64, now: i64) -> usize {
    db.lock()
        .unwrap()
        .execute(
            "UPDATE bg_jobs SET eta_min = ?1 + MAX(0, (?2 - COALESCE(work_started, started)) / 60000) WHERE turn_id = ?3 AND eta_min IS NULL",
            rusqlite::params![left, now, turn_id],
        )
        .unwrap_or(0)
}
