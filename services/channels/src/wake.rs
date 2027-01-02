//! L'esito di un lavoro in background nella chat d'origine. Quando un comando o un agente finisce, Topics sveglia
//! l'agente con una riga `user` (process-exit o subagent-result) e la sua risposta è l'esito. Il tick la legge e la
//! consegna con le stesse regole del testo finale di un turno di quella chat: dove quel testo non parte (invio
//! esplicito) non parte nemmeno questo, e l'agente ha al massimo un giro in più per mandare l'esito con `jc s`.
use crate::launch::{self, Origin, Probe, instant};
use crate::outbox::Message;
use crate::store::{Db, note};
use crate::tick::{CAP_MS, Job, LATE_MS, Prompt, STALE, add_note, finished_jobs, has_note, may_return, open_jobs};
use crate::turn::{TurnQueue, send_reminder};
use serde_json::Value;
use std::sync::Arc;

/// Senza risveglio entro questo tempo dalla fine, Topics non ne manderà più uno.
const SILENCE_MS: i64 = 10 * 60_000;

/// Com'è andata la risposta al risveglio.
#[derive(Debug, Clone, PartialEq)]
pub enum Reply {
    /// Manca o è in volo (nessun `endReason`): si aspetta.
    Pending,
    /// Chiusa male (errore, stop, riavvio): non c'è un esito da consegnare.
    Failed,
    /// Finita; `until` è l'ora oltre la quale ciò che parte non è più suo. `failure`: Topics ha chiuso la risposta con un
    /// suo blocco d'errore (quota, rifiuto, risposta tagliata): il testo non è un esito.
    /// `ended` è la fine vera della risposta (inizio + `latencyMs`), senza il margine di `until`: chi deve sapere se un invio
    /// è venuto DOPO quella risposta (il giro del guasto di un lavoro fratello) guarda questa.
    Done { text: String, until: i64, ended: i64, failure: bool },
}

/// Ciò che un risveglio dice di un agente: una voce del blocco `subagent-result`.
#[derive(Debug, Clone, PartialEq)]
pub struct AgentResult {
    pub agent: String,
    /// «completed», o ciò che Topics scrive di un turno chiuso male («undelivered», «error», …).
    pub status: String,
    /// Topics ha tagliato il testo del turno.
    pub partial: bool,
    /// Il testo con cui l'agente ha chiuso il turno.
    pub text: String,
}

impl AgentResult {
    /// Il turno dell'agente si è chiuso a lavoro ancora aperto: un avanzamento («⏳ … ancora in corsa»), un turno non
    /// completato o tagliato. Non è un esito. Il 13/11 (lavoro 398) un «⏳ barra visiva ancora in corsa» è diventato
    /// «✅ …: finito» e il lavoro si è chiuso: l'esito vero, arrivato mezz'ora dopo, non l'ha più visto nessuno.
    pub fn progress(&self) -> bool {
        self.status != "completed" || self.partial || says_still_working(&self.text)
    }
}

/// Il testo dice che il lavoro va avanti: una riga che apre con ⏳, non solo la prima, o «lavora ancora». Il 22/11 alle 20:35
/// (lavoro 1179) «L'agente dell'app ha chiuso un turno senza scrivere niente, ma lavora ancora…», con «⏳ Appena consegna…»
/// alla riga dopo, è diventato «✅ …» e il lavoro si è chiuso: niente avvisi né battito per 3 ore e 21, fino a «quanto manca?».
fn says_still_working(text: &str) -> bool {
    text.lines().any(|l| l.trim_start().starts_with('⏳')) || text.to_lowercase().contains("lavora ancora")
}

/// Una riga di risveglio e la risposta del suo figlio.
#[derive(Debug, Clone, PartialEq)]
pub struct Wake {
    pub id: String,
    pub at: i64,
    /// processId dei comandi e agentId degli agenti che questo risveglio chiude: possono essere più d'uno.
    pub refs: Vec<String>,
    pub reply: Reply,
    /// Le voci `subagent-result`, una per agente (vuoto per i comandi).
    pub results: Vec<AgentResult>,
    /// Il risultato è la riga di ripiego di Topics (`role: assistant`, senza risposta del padre): il padre NON è stato svegliato
    /// e non ha letto l'esito. Il 17/11 (lavoro 779) un agente «non partito» è diventato «✅ …: finito» così.
    pub orphan: bool,
    /// La risposta del padre a questo risveglio è finita male: il padre non ha letto l'esito che portava (22/11, vedi
    /// `parent_cut`).
    pub broken: Option<Broken>,
}

/// La risposta del padre a un risveglio finita male, come la scrive Topics.
#[derive(Debug, Clone, PartialEq)]
pub struct Broken {
    /// L'`endReason`: «error», «cut-by-restart», «stopped» (anche il riavvio pulito del server, non solo il Ferma).
    pub end: String,
    /// Il testo della riga più quello dei suoi blocchi `error`: il cartello di Topics («… Riprende da solo appena si
    /// libera.») sta lì, nel `content` c'è l'errore grezzo.
    pub text: String,
    /// La fine della risposta: inizio più `latencyMs`, o senza durata l'ora della riga dopo.
    pub at: i64,
    /// La fine del turno con cui Topics ha ripreso questa risposta (`resumed_by_topics`), chiuso bene. Topics riprende una
    /// risposta già avviata con una riga nuova, non sotto il risveglio: questa è la sola traccia della ripresa.
    pub resumed: Option<i64>,
    /// Topics ha rinunciato a riprenderla: dopo il taglio c'è il suo cartello di resa (`capNotice` in
    /// lib/resume-notices.ts, scritto quando i rimandi sono finiti). La promessa non vale più.
    pub abandoned: bool,
}

/// Topics promette di riprendere da sé il turno tagliato. Scrive la promessa solo quando rimanderà davvero il turno
/// (`riprendeDaSolo` in routes/chat-finalize.ts), in terza persona per i limiti e in prima per i riavvii.
pub(crate) fn promises_resume(text: &str) -> bool {
    let t = text.to_lowercase();
    t.contains("riprende da solo") || t.contains("riprendo da solo")
}

/// Quanto si crede alla promessa di ripresa di Topics: il riavvio, il giro di ripresa al boot e uno della sua spazzata
/// periodica (`RESUME_SWEEP_MS`, 5 minuti, in server/lib/resume-sweep-clock.ts). Quando riprende, Topics lo fa quasi sempre
/// entro due minuti, ma una riga «cut-by-restart» quasi mai: 7 su 43 dal 05/12, nessuna dal 15/12. Il 21/12 un esito già
/// scritto nella risposta tagliata da un cambio di release restava fermo fino a `CAP_MS`. Passata questa finestra il padre
/// ha il giro con l'esito (`hand_over_orphan`).
pub(crate) const RESUME_GRACE_MS: i64 = 6 * 60_000;

/// Il taglio di un riavvio senza il cartello di Topics: la promessa di ripresa la deduce questo servizio, Topics non l'ha
/// scritta. Un cartello («Riprende da solo appena si libera») Topics lo scrive solo quando rimanderà davvero il turno, e
/// per un limite può volerci più di `RESUME_GRACE_MS`: quello si aspetta come prima.
fn bare_restart_cut(b: &Broken) -> bool {
    b.end == "cut-by-restart" && !promises_resume(&b.text)
}

/// Il padre non l'ha letta: Topics promette di riprenderla da sé.
fn resumes_by_itself(b: &Broken) -> bool {
    b.end == "cut-by-restart" || promises_resume(&b.text)
}

/// L'inizio della nota con cui Topics continua un turno tagliato da un riavvio (`CONTINUATION_OPENING` in
/// lib/ripresa-boot.ts).
const CONTINUATION_OPENING: &str = "[Topics] The server restarted";

/// Il cartello di Topics quando smette di riprendere un turno (`capNotice` in lib/resume-notices.ts).
const RESUME_CAP: &str = "Ripresa automatica sospesa";

/// `row` è il messaggio con cui Topics ha ripreso la risposta tagliata al risveglio `wake_text`: la nota di continuazione,
/// o il risveglio stesso rimandato col solo testo (`lastUser.content` in lib/ripresa-boot.ts; il testo porta agente e
/// numero del turno, quindi è unico). Un altro turno chiuso bene dopo il taglio non lo è: un messaggio arrivato in chat
/// (`<chat-recente>`), un «Objective still open». Il 22/11 un turno così ha chiuso il lavoro col `jc s` di un'altra
/// risposta (verifica della cura, 9 casi su 33 nei dati veri dal 21/11).
fn resumed_by_topics(row: &Value, wake_text: &str) -> bool {
    let t = row["content"].as_str().unwrap_or("").trim();
    let is_wake = row["blocks"].as_array().is_some_and(|bs| bs.iter().any(|b| b["kind"] == "subagent-result" || b["kind"] == "process-exit"));
    row["role"] == "user" && (t.starts_with(CONTINUATION_OPENING) || (!is_wake && !wake_text.is_empty() && t == wake_text))
}

fn broken_reply(rows: &[Value], k: usize, end: &str, wake_text: &str) -> Broken {
    let c = &rows[k];
    let mut text = crate::engine::reply_text(c).trim().to_string();
    for t in c["blocks"].as_array().into_iter().flatten().filter(|b| b["kind"] == "error").filter_map(|b| b["text"].as_str()) {
        text.push('\n');
        text.push_str(t.trim());
    }
    let start = instant(&c["timestamp"]).unwrap_or(0);
    let at = match c["latencyMs"].as_i64().filter(|l| *l > 0) {
        Some(l) => start + l,
        None => rows.get(k + 1).and_then(|n| instant(&n["timestamp"])).unwrap_or(start),
    };
    let after = &rows[k + 1..];
    // il cartello del boot dopo un taglio è una riga senza `endReason`: non è un turno ripreso
    let resumed = after
        .iter()
        .filter(|m| m["role"] == "assistant" && m["endReason"] == "done")
        .find(|m| after.iter().any(|p| p["id"] == m["parentId"] && resumed_by_topics(p, wake_text)))
        .map(|m| instant(&m["timestamp"]).unwrap_or(at) + m["latencyMs"].as_i64().unwrap_or(0));
    let abandoned = after.iter().filter(|m| m["role"] == "assistant").any(|m| {
        crate::engine::reply_text(m).contains(RESUME_CAP)
            || m["blocks"].as_array().into_iter().flatten().filter_map(|b| b["text"].as_str()).any(|t| t.contains(RESUME_CAP))
    });
    Broken { end: end.into(), text: text.trim().into(), at, resumed, abandoned }
}

impl Wake {
    fn result_of(&self, agent: &str) -> Option<&AgentResult> {
        self.results.iter().find(|r| r.agent == agent)
    }

    /// Il risveglio porta un avanzamento dell'agente di questo lavoro, non il suo esito.
    pub fn progress(&self, j: &Job) -> bool {
        j.kind == "agent" && self.result_of(&j.reference).is_some_and(AgentResult::progress)
    }

    /// L'esito che l'agente di questo lavoro ha scritto chiudendo il turno, pronto per la chat (`outcome_text`).
    fn outcome_of(&self, j: &Job) -> Option<String> {
        (j.kind == "agent").then(|| self.result_of(&j.reference)).flatten().and_then(|r| outcome_text(&r.text))
    }
}

/// Il testo con cui un sottoagente chiude un turno, com'è leggibile in una riga di chat: il primo paragrafo, senza la
/// narrazione incollata davanti (Topics unisce i blocchi di testo senza spazio: «Applico i punti.Ho messo in pagina…»),
/// senza percorsi locali, grassetto né segreti, al più `OUTCOME_CHARS` caratteri. Vuoto se non resta niente da dire.
pub fn outcome_text(text: &str) -> Option<String> {
    static BACKTICKS: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r"`([^`\n]*)`").unwrap());
    static PATH: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r#"(^|[\s(«"'])(?:~|/(?:Users|private|tmp|var|opt|Volumes|home|etc))/[^\s,;)»"']*"#).unwrap());
    let para = text.split("\n\n").map(str::trim).find(|p| p.chars().any(char::is_alphanumeric))?;
    let para = &para[glued_start(para)..];
    // un percorso dentro i backtick sparisce col suo segno; il resto del codice resta, senza backtick
    let no_code = BACKTICKS.replace_all(para, |c: &regex::Captures| if PATH.is_match(&c[1]) { String::new() } else { c[1].to_string() });
    let no_paths = PATH.replace_all(&no_code, "$1");
    let plain = crate::tick::mask_secrets(&no_paths.replace("**", ""));
    let mut out = plain.split_whitespace().collect::<Vec<_>>().join(" ");
    for (a, b) in [(" ,", ","), (" ;", ";"), (" .", "."), (" :", ":"), ("()", ""), ("( )", "")] {
        out = out.replace(a, b);
    }
    let out = out.trim().trim_end_matches([':', ',', ';']).trim();
    out.chars().any(char::is_alphanumeric).then(|| crate::tick::fit(out, OUTCOME_CHARS))
}

/// L'esito in chat non supera questa lunghezza: è la riga che sostituisce «finito», non il resoconto intero.
const OUTCOME_CHARS: usize = 500;

/// Dove comincia l'ultimo blocco di testo incollato: dopo l'ultima fine di frase seguita subito da una maiuscola, con una
/// minuscola o una cifra prima del segno (così «S.p.A.» e «U.S.A.» non si tagliano). 0 se non ce n'è.
fn glued_start(p: &str) -> usize {
    let chars: Vec<(usize, char)> = p.char_indices().collect();
    let mut start = 0;
    for w in chars.windows(3) {
        let [(_, a), (_, dot), (i, up)] = w else { continue };
        if matches!(dot, '.' | '!' | '?' | '…') && up.is_uppercase() && (a.is_lowercase() || a.is_ascii_digit() || matches!(a, ')' | '»' | '"' | '`')) {
            start = *i;
        }
    }
    start
}

/// I risvegli fra gli ultimi messaggi di una chat di Topics (`{messages: […]}`, dal più vecchio).
pub fn wakes_in(messages: &Value) -> Vec<Wake> {
    let rows = messages["messages"].as_array().map(Vec::as_slice).unwrap_or_default();
    let mut out = Vec::new();
    // le righe `user` sono i risvegli veri; una riga `assistant` col solo blocco `subagent-result` è il ripiego di Topics
    // (`writeResultRow`) quando non può svegliare il padre: porta il risultato, ma nessuno l'ha letto
    for m in rows.iter().filter(|m| m["role"] == "user" || m["role"] == "assistant") {
        let orphan = m["role"] == "assistant";
        let mut refs: Vec<String> = Vec::new();
        let mut results = Vec::new();
        for b in m["blocks"].as_array().into_iter().flatten() {
            match b["kind"].as_str() {
                Some("process-exit") if !orphan => refs.extend(b["processId"].as_str().map(str::to_string)),
                Some("subagent-result") => {
                    for r in b["results"].as_array().into_iter().flatten() {
                        let Some(agent) = r["agentId"].as_str() else { continue };
                        refs.push(agent.to_string());
                        results.push(AgentResult {
                            agent: agent.to_string(),
                            // senza stato (righe vecchie) il turno vale come completato, come prima
                            status: r["status"].as_str().unwrap_or("completed").to_string(),
                            partial: r["partial"] == true,
                            text: r["text"].as_str().unwrap_or("").to_string(),
                        });
                    }
                }
                _ => {}
            }
        }
        let (Some(id), Some(at)) = (m["id"].as_str(), instant(&m["timestamp"])) else { continue };
        if refs.is_empty() {
            continue;
        }
        if orphan {
            // nessuna risposta del padre da aspettare: «Failed» la tiene fuori da `wake_for`, che cerca chi ha letto l'esito
            out.push(Wake { id: id.into(), at, refs, reply: Reply::Failed, results, orphan, broken: None });
            continue;
        }
        let child = rows.iter().rposition(|c| c["role"] == "assistant" && c["parentId"].as_str() == Some(id));
        let mut broken = None;
        let reply = match child {
            None => Reply::Pending,
            Some(k) => match rows[k]["endReason"].as_str().unwrap_or("") {
                "" => Reply::Pending,
                "done" => {
                    let c = &rows[k];
                    let start = instant(&c["timestamp"]).unwrap_or(at);
                    let failure = c["blocks"].as_array().is_some_and(|bs| bs.iter().any(|b| b["kind"] == "error"));
                    let ended = start + c["latencyMs"].as_i64().unwrap_or(0);
                    Reply::Done { text: crate::engine::reply_text(c).trim().to_string(), until: ended + 10_000, ended, failure }
                }
                end => {
                    broken = Some(broken_reply(rows, k, end, m["content"].as_str().unwrap_or("").trim()));
                    Reply::Failed
                }
            },
        };
        out.push(Wake { id: id.into(), at, refs, reply, results, orphan, broken });
    }
    out
}

/// A round Topics opens by itself: a check at the end of a turn sends the agent back to work (`hook-nudge`, `goal-nudge`), or
/// something the chat was waiting for is over (a pull request, a file, a mail, a card: a `dispatched-envelope` with `wake`).
struct Nudge {
    at: i64,
    /// Until when its answer worked, `None` while in flight.
    until: Option<i64>,
    from: Opened,
    /// Set when the round was opened by the end of a wait: the id of its message, and the words of its answer. Those of a check
    /// are not here: they write again a report the chat already has.
    wait: Option<(String, String)>,
}

/// What opened the conversation the nudge goes on with.
enum Opened {
    Turn(i64),
    Work(Vec<String>),
}

/// The nudges among the last messages of a chat. One that goes on with a message a person wrote in Topics is not here: that
/// conversation has no chat to answer to.
fn nudges_in(messages: &Value) -> Vec<Nudge> {
    let rows = messages["messages"].as_array().map(Vec::as_slice).unwrap_or_default();
    let has = |m: &Value, kinds: &[&str]| m["blocks"].as_array().is_some_and(|bs| bs.iter().any(|b| b["kind"].as_str().is_some_and(|k| kinds.contains(&k))));
    let wait_over = |m: &Value| m["blocks"].as_array().is_some_and(|bs| bs.iter().any(|b| b["kind"] == "dispatched-envelope" && b["wake"] == true));
    let nudge = |m: &Value| m["role"] == "user" && (has(m, &["hook-nudge", "goal-nudge"]) || wait_over(m));
    let parent = |m: &Value| m["parentId"].as_str().and_then(|p| rows.iter().find(|r| r["id"] == p));
    let opened = |m: &Value| {
        // each step goes to an older row, so the number of rows is a bound even on a broken chain
        let mut row = parent(m)?;
        for _ in 0..rows.len() {
            if row["role"] != "user" || nudge(row) {
                row = parent(row)?;
                continue;
            }
            if let Some(id) = row["clientMessageId"].as_str().and_then(|c| c.strip_prefix("channels-turn-")).and_then(|c| c.split('-').next()).and_then(|n| n.parse().ok()) {
                return Some(Opened::Turn(id));
            }
            let blocks = row["blocks"].as_array()?;
            let agents = blocks.iter().filter(|b| b["kind"] == "subagent-result").flat_map(|b| b["results"].as_array().into_iter().flatten()).map(|r| &r["agentId"]);
            let refs: Vec<String> = blocks.iter().filter(|b| b["kind"] == "process-exit").map(|b| &b["processId"]).chain(agents).filter_map(Value::as_str).map(str::to_string).collect();
            return (!refs.is_empty()).then_some(Opened::Work(refs));
        }
        None
    };
    rows.iter()
        .filter(|m| nudge(m))
        .filter_map(|m| {
            let (at, from) = (instant(&m["timestamp"])?, opened(m)?);
            let answer = rows.iter().rev().find(|c| c["role"] == "assistant" && c["parentId"] == m["id"]);
            // an answer that ended badly counts too: what it launched is running all the same
            let until = answer.filter(|c| c["endReason"].as_str().is_some_and(|e| !e.is_empty())).map(|c| instant(&c["timestamp"]).unwrap_or(at) + c["latencyMs"].as_i64().unwrap_or(0) + 10_000);
            let words = answer
                .filter(|c| c["endReason"] == "done" && !c["blocks"].as_array().is_some_and(|bs| bs.iter().any(|b| b["kind"] == "error")))
                .map(|c| crate::engine::reply_text(c).trim().to_string())
                .unwrap_or_default();
            let wait = m["id"].as_str().filter(|_| wait_over(m)).map(|id| (id.to_string(), words));
            Some(Nudge { at, until, from, wait })
        })
        .collect()
}

/// I risvegli che possono riguardare questo lavoro: lo citano, arrivano dopo la sua partenza e dopo il risveglio già letto
/// (`wake_msg`). Un agente torna con lo stesso id a ogni incarico in più (`send_to_agent`): senza l'ora, il risveglio
/// dell'incarico di prima, già consegnato, chiudeva subito quello nuovo.
fn wakes_of<'a>(wakes: &'a [Wake], j: &'a Job) -> impl Iterator<Item = (usize, &'a Wake)> + 'a {
    let floor = j.wake_msg.as_deref().and_then(|m| wakes.iter().position(|w| w.id == m));
    wakes.iter().enumerate().filter(move |(i, w)| floor.is_none_or(|f| *i > f) && w.at >= j.started && w.refs.contains(&j.reference))
}

/// Il risveglio che ha chiuso questo lavoro: il più recente che lo cita, se la risposta del padre non è finita male. Uno
/// più vecchio no: porta un turno di prima dell'agente, non il suo esito. Il 22/11 (lavoro 1172, Fiera Demo) l'ultimo
/// risveglio è morto sul credito API e quello di prima, un NO_REPLY a un passo intermedio, è uscito come
/// «✅ …: La UI è fatta, ma non te la consegno ancora». Senza risveglio buono decide `parent_cut`.
/// Un risveglio di prima finito bene vale solo se è arrivato dopo la fine dell'agente (`ended`): allora porta il suo esito,
/// e l'ultimo rotto è il risultato di un incarico in più dato rispondendo a quello, che entra nel registro solo quando
/// quel risveglio si consuma (`consume_wake`, `later`). Quelli di Fiera Demo erano tutti prima della fine: l'agente ha
/// lavorato per turni, uno ogni pochi minuti, e ogni turno svegliava il padre. Senza questo la risposta al primo esito non
/// partiva e l'incarico in più non entrava nel registro (verifica della cura, 22/11).
///
/// `stale` = l'agente è stato chiuso perché fermo (`tick::close_stale`): i risvegli di prima della chiusura sono i suoi turni
/// intermedi, già consegnati, e non il suo esito. Il 23/11 (lavori 1177 e 1237) li prendeva uno di quelli: il fermo si chiudeva
/// con quel risveglio, senza giro né riga ⏸️, oppure un avanzamento «⏳» di prima lo riapriva (`follow_on`) e lo richiudeva
/// mezzo minuto dopo. Conta solo ciò che arriva dopo la chiusura.
fn wake_for(wakes: &[Wake], j: &Job, stale: bool) -> Option<usize> {
    let after = if stale { j.ended.unwrap_or(0) } else { 0 };
    let (i, w) = wakes_of(wakes, j).filter(|(_, w)| w.at >= after).last()?;
    if w.reply != Reply::Failed {
        return Some(i);
    }
    let ended = j.ended?;
    wakes_of(wakes, j).filter(|(_, w)| w.at >= ended && matches!(w.reply, Reply::Done { .. })).last().map(|(i, _)| i)
}

/// The wake `mid_job_words` read while Topics still listed the agent at work, when it turns out to be the one of its end: the
/// answer is already in the chat, and without this the job would wait ten minutes and get a second «finished».
fn read_before_the_end(wakes: &[Wake], j: &Job) -> Option<usize> {
    let (read, ended) = (j.wake_msg.as_deref()?, j.ended?);
    wakes.iter().position(|w| w.id == read && w.at >= ended && matches!(w.reply, Reply::Done { .. }) && !w.progress(j))
}

/// L'esito di questo agente portato dall'ultimo risveglio, a cui il padre non ha risposto (`Wake::broken`). Un lavoro
/// fallito no: il suo guasto ha già il suo giro o la sua riga ❌ (`tick::due`), un secondo giro lo ridirebbe.
fn unread_result<'a>(wakes: &'a [Wake], j: &'a Job) -> Option<(&'a Wake, &'a AgentResult)> {
    if j.kind != "agent" || j.state == "failed" {
        return None;
    }
    let (_, w) = wakes_of(wakes, j).last()?;
    w.broken.as_ref()?;
    w.result_of(&j.reference).map(|r| (w, r))
}

/// Il risultato di questo agente nella riga di ripiego di Topics (`Wake::orphan`), se c'è: il più recente.
fn orphan_result<'a>(wakes: &'a [Wake], j: &'a Job) -> Option<(&'a Wake, &'a AgentResult)> {
    if j.kind != "agent" {
        return None;
    }
    wakes_of(wakes, j).filter(|(_, w)| w.orphan).filter_map(|(_, w)| w.result_of(&j.reference).map(|r| (w, r))).last()
}

/// Un agente che ha chiuso il turno con un avanzamento resta da seguire: il lavoro torna in corso, con il risveglio letto
/// (da lì in poi conta solo il successivo) e il testo dell'avanzamento, che è l'ultima cosa che ha detto.
/// Vale anche per un lavoro già chiuso (`closed`) come fermo o fermato: un avanzamento dopo la chiusura dice che era vivo.
fn follow_on(db: &Db, jobs: &[&Job], w: &Wake) {
    let c = db.lock().unwrap();
    for j in jobs {
        let text = w.result_of(&j.reference).map(|r| r.text.clone());
        let n = c
            .execute(
                "UPDATE bg_jobs SET state = 'running', ended = NULL, exit_code = NULL, notified = 0, wake_msg = ?2, result = ?3 WHERE id = ?1 AND (state IN ('ended', 'failed')
                 OR (state = 'closed' AND EXISTS (SELECT 1 FROM bg_notes WHERE job_id = ?1 AND mark IN (?4, 'fermato'))))",
                rusqlite::params![j.id, w.id, text, STALE],
            )
            .unwrap_or(0);
        if n == 1 {
            // handing progress to the parent is a sign of life: keep its time as the agent activity (never move it back)
            let _ = c.execute("UPDATE bg_jobs SET activity_at = MAX(COALESCE(activity_at, 0), ?2) WHERE id = ?1", rusqlite::params![j.id, w.at]);
            // un agente chiuso per fermo che poi manda un avanzamento è vivo: ha fatto un passo adesso (senza, il fermo lo
            // richiuderebbe al tick dopo), e la nota «fermo» non deve restargli addosso, o la sua fine vera uscirebbe come
            // «fermo da N ore» (`stale_step`)
            let _ = c.execute(
                "UPDATE bg_jobs SET last_step_at = ?2 WHERE id = ?1 AND EXISTS (SELECT 1 FROM bg_notes WHERE job_id = ?1 AND mark = ?3)",
                rusqlite::params![j.id, w.at, STALE],
            );
            let _ = c.execute("DELETE FROM bg_notes WHERE job_id = ?1 AND mark IN ('gone', 'fermato', ?2)", rusqlite::params![j.id, STALE]);
            let _ = c.execute("INSERT OR IGNORE INTO bg_notes (job_id, mark) VALUES (?1, 'avanzamento')", [j.id]);
        }
    }
}

/// Il lavoro è dato per concluso: da qui il tick non lo guarda più. `wake` è il risveglio che l'ha consegnato.
fn close(db: &Db, ids: &[i64], wake: Option<&str>) {
    let c = db.lock().unwrap();
    for id in ids {
        // `closed` non dice com'è andato: chi guarda la catena dei ritentativi deve poter distinguere un guasto consegnato da
        // un lavoro finito bene (il giro del guasto lo chiede), quindi il guasto lascia una nota prima di chiudersi
        let _ = c.execute("INSERT OR IGNORE INTO bg_notes (job_id, mark) SELECT id, 'fallito' FROM bg_jobs WHERE id = ?1 AND state = 'failed'", [id]);
        let _ = c.execute("UPDATE bg_jobs SET state = 'closed', wake_msg = ?2 WHERE id = ?1 AND state IN ('ended', 'failed')", rusqlite::params![id, wake]);
    }
}

/// `close` for a job no wake delivered (its outcome went out by another road, or never came). There is no wake to read on
/// from, so the row keeps the time up to which its wakes are dealt with. On 27/12 (job 3573) the agent of a job closed like
/// this was put back to work, finished, and the answer with its outcome stayed in Topics: `later_owed` skipped the row.
fn close_without_wake(db: &Db, ids: &[i64], read_to: i64) {
    for id in ids {
        add_note(db, *id, &format!("{READ_TO}{read_to}"));
    }
    close(db, ids, None);
}

const READ_TO: &str = "read_to:";

/// The time `close_without_wake` left on this job, the latest one if it was closed more than once.
fn read_to(db: &Db, id: i64) -> Option<i64> {
    let c = db.lock().unwrap();
    c.query_row("SELECT MAX(CAST(substr(mark, length(?2) + 1) AS INTEGER)) FROM bg_notes WHERE job_id = ?1 AND mark LIKE ?2 || '%'", (id, READ_TO), |r| r.get(0)).ok().flatten()
}

/// How long after the last wake read a closed agent is still looked at, and how often its chat is read.
const LATER_FOR_MS: i64 = 24 * 3_600_000;
const LATER_EVERY_MS: i64 = 2 * 60_000;

/// How old the end of a wait can be for its words to still go out: longer than a night, when they are held.
const WAIT_WORDS_MS: i64 = 12 * 3_600_000;

/// A chat looked at by `wake_launches`: when, and the work found there that no wake of ours launched.
#[derive(Default)]
pub(crate) struct Looked {
    at: i64,
    /// When `mid_job_words` last read the chat.
    words_at: i64,
    /// The last message of the chat when `wait_words` last read it with nothing left to wait for.
    waits_to: i64,
    not_ours: std::collections::HashSet<String>,
}

/// The closed jobs whose chat is due for a new look (`TurnQueue::later_turns`), with a wake or a time to read on from. A
/// command has one wake only, so it is here just when it was closed before that wake came: on a full machine Topics holds it
/// for longer than `CAP_MS`, and on 2/1 (jobs 3802 and 3842) the chat got «finished» and never the words that followed.
/// Those closed as stalled or stopped are not here: `stale_back` puts them back to running.
fn later_owed(db: &Db, now: i64) -> Vec<Job> {
    crate::tick::jobs_where(
        db,
        &format!(
            "kind IN ('agent', 'command') AND state = 'closed' AND ((wake_msg IS NOT NULL AND kind = 'agent') OR (wake_msg IS NULL AND id IN (SELECT job_id FROM bg_notes WHERE mark LIKE '{READ_TO}%'))) AND ended > {} AND (step_checked IS NULL OR step_checked <= {})
             AND id NOT IN (SELECT job_id FROM bg_notes WHERE mark IN ('{STALE}', 'fermato'))",
            now - LATER_FOR_MS,
            now - LATER_EVERY_MS
        ),
    )
}

/// The wakes of a closed agent after the one that closed it: the most recent one the parent answered with words (a NO_REPLY
/// after it does not take it back), and the last one read. A wake whose answer is still in flight stops the reading there;
/// one whose answer ended badly was read by nobody and does not move the mark. `after`: see `read_to`.
fn later_wake<'a>(wakes: &'a [Wake], j: &'a Job, after: i64, now: i64) -> Option<(Option<&'a Wake>, &'a Wake)> {
    let settled = wakes_of(wakes, j).map(|(_, w)| w).filter(|w| w.at > after).take_while(|w| w.reply != Reply::Pending || now - w.at >= CAP_MS);
    let read: Vec<&Wake> = settled.filter(|w| matches!(w.reply, Reply::Done { .. })).collect();
    let speaks = |w: &&&Wake| matches!(&w.reply, Reply::Done { text, .. } if !matches!(crate::policy::decide(text), crate::policy::Verdict::Cancel(_)));
    Some((read.iter().rev().find(speaks).copied(), *read.last()?))
}

/// Un risveglio già consegnato (per un altro lavoro): non si rilegge, o lo stesso testo partirebbe due volte.
fn consumed(db: &Db, wake: &str) -> bool {
    db.lock().unwrap().query_row("SELECT 1 FROM bg_jobs WHERE wake_msg = ?1", [wake], |_| Ok(())).is_ok()
}

/// L'agente ha mandato in quella chat (`jc s`) mentre rispondeva al risveglio di questo lavoro: `window` è da quando è partita
/// la risposta a quando è finita, `since` il limite più basso. Conta solo quella risposta: un `jc s` del turno che ha lanciato il
/// lavoro può essere l'esito di un lavoro fratello o la risposta a un ospite, non dice niente di questo guasto e non lo copre
/// (08/11, verifica del quarto giro). Senza risposta finita non c'è finestra e non c'è niente da contare.
pub(crate) fn wrote_about(db: &Db, j: &Job, since: i64, window: Option<(i64, i64)>) -> bool {
    let Some((from, to)) = window else { return false };
    db.lock()
        .unwrap()
        .query_row(
            "SELECT COUNT(*) FROM outbox WHERE channel = ?1 AND chat = ?2 AND COALESCE(thread, '') = COALESCE(?3, '')
             AND created >= ?4 AND status <> 'revocato' AND origin LIKE 'invio:%' AND created BETWEEN ?5 AND ?6",
            rusqlite::params![j.channel, j.chat, j.thread, since, from, to],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(0)
        > 0
}

/// I testi che `wrote_about` conta, dal più vecchio.
fn sent_texts(db: &Db, j: &Job, since: i64, (from, to): (i64, i64)) -> Vec<String> {
    let c = db.lock().unwrap();
    let Ok(mut q) = c.prepare(
        "SELECT text FROM outbox WHERE channel = ?1 AND chat = ?2 AND COALESCE(thread, '') = COALESCE(?3, '')
         AND created >= ?4 AND status <> 'revocato' AND origin LIKE 'invio:%' AND created BETWEEN ?5 AND ?6 ORDER BY id",
    ) else {
        return vec![];
    };
    q.query_map(rusqlite::params![j.channel, j.chat, j.thread, since, from, to], |r| r.get::<_, String>(0)).map(|rows| rows.flatten().collect()).unwrap_or_default()
}

/// L'agente (un turno qualunque) ha mandato in quella chat con `jc s` dopo `since`.
/// Chi aspetta l'esito di questo lavoro nella chat: il proprietario, o chi ha chiesto il lavoro di Jarvis per un gruppo.
pub(crate) fn speaks_for(j: &Job) -> bool {
    j.meta.owner || (j.key.starts_with(crate::turn::JARVIS_WORK_PREFIX) && !j.meta.walled && !j.meta.explicit_send_only)
}

/// Il turno che ha lanciato il lavoro ha già scritto in quella chat, mentre il lavoro girava, un messaggio che chiude il
/// lavoro (la mezza frase sulla chiusura del thread, o un «fatto»), e nel frattempo non è finito nessun lavoro fratello di
/// cui quel messaggio potrebbe parlare. Il 16/11 Marta ha avuto l'esito alle 17:05:11 e, 21 s dopo la fine del comando,
/// anche «✅ il lavoro lanciato: finito». Un «ci lavoro» non conta: lì la riga di ripiego resta l'unico esito.
fn told_while_running(db: &Db, j: &Job) -> bool {
    let c = db.lock().unwrap();
    let Ok(mut q) = c.prepare(
        "SELECT created, text FROM outbox WHERE channel = ?1 AND chat = ?2 AND COALESCE(thread, '') = COALESCE(?3, '')
         AND created >= ?4 AND status <> 'revocato' AND origin = ?5 ORDER BY created",
    ) else {
        return false;
    };
    let said: Vec<(i64, String)> = q
        .query_map(rusqlite::params![j.channel, j.chat, j.thread, j.started, format!("invio:{}", j.turn_id)], |r| Ok((r.get(0)?, r.get(1)?)))
        .map(|m| m.flatten().collect())
        .unwrap_or_default();
    let closes = |t: &str| {
        let l = t.to_lowercase();
        l.contains("per me è chiuso") || l.contains("resta aperto") || crate::promises::is_closure(t)
    };
    let Some(wrote) = said.iter().find(|(_, t)| closes(t)).map(|(at, _)| *at) else { return false };
    let sibling: bool = c
        .query_row(
            "SELECT EXISTS (SELECT 1 FROM bg_jobs WHERE turn_id = ?1 AND id <> ?2 AND ended BETWEEN ?3 AND ?4)",
            rusqlite::params![j.turn_id, j.id, j.started, wrote],
            |r| r.get(0),
        )
        .unwrap_or(true);
    !sibling
}

fn agent_wrote_since(db: &Db, j: &Job, since: i64) -> bool {
    agent_wrote_in(db, &j.channel, &j.chat, j.thread.as_deref(), since)
}

fn agent_wrote_in(db: &Db, channel: &str, chat: &str, thread: Option<&str>, since: i64) -> bool {
    db.lock()
        .unwrap()
        .query_row(
            "SELECT COUNT(*) FROM outbox WHERE channel = ?1 AND chat = ?2 AND COALESCE(thread, '') = COALESCE(?3, '')
             AND created >= ?4 AND status <> 'revocato' AND (origin LIKE 'invio:%' OR origin LIKE 'manda:%')",
            rusqlite::params![channel, chat, thread, since],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(0)
        > 0
}

/// Il turno che ha lanciato il lavoro ha mandato in quella chat (`jc s`) qualcosa dopo `since`. Basta a non dare all'agente un
/// giro in più (ha già parlato, magari proprio del guasto: il giro non gli aggiungerebbe un secondo ordine), ma NON copre il
/// ripiego del codice: quel messaggio può parlare d'altro (l'esito di un lavoro fratello, la risposta a un ospite).
pub(crate) fn turn_wrote_since(db: &Db, j: &Job, since: i64) -> bool {
    db.lock()
        .unwrap()
        .query_row(
            "SELECT COUNT(*) FROM outbox WHERE channel = ?1 AND chat = ?2 AND COALESCE(thread, '') = COALESCE(?3, '')
             AND created >= ?4 AND status <> 'revocato' AND origin = ?5",
            rusqlite::params![j.channel, j.chat, j.thread, since, format!("invio:{}", j.turn_id)],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(0)
        > 0
}

/// Un agente finito per assenza dall'elenco di Topics (nota «gone») che può ancora ricomparire in corso: la stessa regola
/// (`may_return`) con cui il tick lo rilegge. Con il tetto contato dalla partenza, un agente di sette ore sparito
/// dall'elenco per qualche minuto riceveva «✅ finito» dieci minuti dopo e restava chiuso anche quando Topics lo rielencava.
/// Non vale per un agente seguito dopo un avanzamento (nota «avanzamento»): quello si chiude appena sparisce, con l'ultima
/// cosa che ha detto, invece di restare muto fino alla sesta ora.
pub(crate) fn awaiting_return(db: &Db, j: &Job, now: i64) -> bool {
    j.kind == "agent" && j.state == "ended" && may_return(j, now) && has_note(db, j.id, "gone") && !has_note(db, j.id, "avanzamento")
}

/// Un altro lavoro dello stesso turno è ancora in corso: chi aspetta più figli tace finché non tornano tutti.
fn chain_goes_on(db: &Db, j: &Job) -> bool {
    db.lock()
        .unwrap()
        .query_row("SELECT EXISTS (SELECT 1 FROM bg_jobs WHERE turn_id = ?1 AND id <> ?2 AND state = 'running')", [j.turn_id, j.id], |r| r.get(0))
        .unwrap_or(false)
}

/// La riga che dice com'è finito un lavoro quando la chat non l'ha detto: l'esito scritto dall'agente se c'è. «finito» nudo
/// solo per un comando finito bene (ha un codice d'uscita); un agente senza esito letto non ha detto di aver finito, e un
/// esito che dice che il lavoro è fallito, non è partito o è in coda non prende il ✅ (`says_failure`).
fn outcome_line(j: &Job, outcome: Option<String>) -> String {
    match outcome {
        Some(o) if says_failure(&o) => format!("⚠️ {}: {o}", j.label),
        Some(o) => format!("✅ {}: {o}", j.label),
        None if j.kind == "agent" => no_outcome_line(j),
        None => format!("✅ {}: finito", j.label),
    }
}

/// Il passo su cui un agente chiuso perché fermo (`tick::close_stale`) era fermo, e da quante ore senza segni di vita.
fn stale_step(db: &Db, j: &Job) -> Option<(String, i64)> {
    if !has_note(db, j.id, STALE) {
        return None;
    }
    let (step, at): (Option<String>, Option<i64>) = db.lock().unwrap().query_row("SELECT last_step, MAX(COALESCE(last_step_at, 0), COALESCE(activity_at, 0)) FROM bg_jobs WHERE id = ?1", [j.id], |r| Ok((r.get(0)?, r.get(1)?))).ok()?;
    let step = step.filter(|s| !s.trim().is_empty())?;
    Some((step, (j.ended.unwrap_or(0) - at.unwrap_or(0)).max(0) / 3_600_000))
}

/// La riga per un agente chiuso perché fermo (`tick::close_stale`) quando nessuno lo riprende (il giro al padre non può partire
/// o non ha portato niente in chat): era fermo, non finito. Mai ✅: il 23/11 «✅ … (nessun passo nuovo da 9 ore: lo chiudo)»
/// stava sopra due lavori non finiti, e nessuno li ha ripresi.
pub(crate) fn stale_pause_line(db: &Db, j: &Job) -> String {
    match stale_step(db, j) {
        Some((step, hours)) => format!("⏸️ {}: fermo da {hours} ore sullo stesso passo, non so se è finito. Ultimo passo: {}", j.label, outcome_text(&step).unwrap_or(step)),
        None => format!("⏸️ {}: fermo da ore sullo stesso passo, non so se è finito", j.label),
    }
}

/// Un agente il cui esito nessuno ha letto: la riga lo dice, senza «finito».
fn no_outcome_line(j: &Job) -> String {
    format!("⏸️ {}: non ho l'esito dell'agente, non so se il lavoro è stato fatto", j.label)
}

/// L'esito scritto da un agente dice che il lavoro non c'è stato: regola semplice sul testo, non un classificatore. Meglio un
/// ⚠️ di troppo davanti a un esito che parla di un errore risolto che un ✅ davanti a «il compito non è partito».
fn says_failure(outcome: &str) -> bool {
    const MARKS: [&str; 16] = [
        "non è partit", "non e partit", "non è stato fatt", "non è stata fatt", "non ho potuto", "non sono riuscit", "non è riuscit", "non riuscit",
        "fallit", "fallisc", "errore", "in coda", "impossibile", "non completat", "non eseguit", "non è andat",
    ];
    let low = outcome.to_lowercase();
    MARKS.iter().any(|m| low.contains(m))
}

/// Da quanto dopo la fine di un agente fermato può partire il suo sostituto (`superseded`): nei casi del 23/11 23 s e 1 s.
const SUCCESSOR_MS: i64 = 5 * 60_000;

/// The successor of a stopped agent: a relaunch declared with `retry_of` (a later attempt of the same chain), or another agent
/// in the same chat and thread started AFTER this one ended, within `SUCCESSOR_MS`. A sibling of the same fan-out, started
/// while this one was still running, is not a successor: its parent still has to hear that this one failed.
fn superseded(db: &Db, j: &Job) -> bool {
    db.lock()
        .unwrap()
        .query_row(
            "SELECT 1 FROM bg_jobs s, bg_jobs o WHERE o.id = ?1 AND s.id <> o.id AND s.kind = 'agent'
             AND ((COALESCE(s.root_job_id, s.id) = COALESCE(o.root_job_id, o.id) AND s.attempt > o.attempt)
               OR (s.channel = o.channel AND s.chat = o.chat AND COALESCE(s.thread, '') = COALESCE(o.thread, '')
                   AND o.ended IS NOT NULL AND s.started >= o.ended AND s.started <= o.ended + ?2))",
            rusqlite::params![j.id, SUCCESSOR_MS],
            |_| Ok(()),
        )
        .is_ok()
}

fn same_dest(a: &Job, b: &Job) -> bool {
    a.channel == b.channel && a.chat == b.chat && a.thread == b.thread
}

impl TurnQueue {
    /// Esiti dei lavori finiti. Gira dopo gli avvisi del tick; senza lavori finiti e non ancora consegnati non legge niente.
    /// Topics giù (o i messaggi illeggibili) non cambia lo stato di niente.
    pub(crate) async fn bg_wakes(self: &Arc<Self>, probe: &Arc<dyn Probe>, now: i64) {
        self.finished_wakes(probe, now).await;
        // after the finished jobs: a wake that also closes one of them is theirs
        self.mid_job_words(probe, now).await;
        self.later_turns(probe, now).await;
        // last: what the answer to a closing wake launched is registered by that road, which must see it as new
        self.wake_launches(probe, now).await;
    }

    /// The work launched while answering a wake that closed nothing: an agent that comes back in the middle of its job, or
    /// after it was closed. The two roads above read only the wake that closes a job or that is answered with words, so an
    /// agent born in the others (almost always NO_REPLY) was in no registry, and everything it brought stayed in Topics: 18
    /// of the 47 agents born in the answer to a wake between 12/12 and 26/12, against 2 of the 90 born in a message's turn.
    /// The same for the round a check at the end of a turn opens (`Nudge`): the turn has registered its launches by then, so
    /// none of the commands born there was known (9 of 9, 26/12 to 1/1), nor was anything launched while answering them. On
    /// 1/1 that was a whole evening: eight commands, and the last words («it is online») stayed in Topics. That is why the
    /// chats of the recent turns are looked at too, even when they have no job yet. The round opened by the end of a wait is
    /// the same: on 2/1 two commands born there brought «it is online» to nobody.
    /// Messages are heavy: they are read only when Topics lists work of the chat that the registry does not know. Night
    /// included, since only the last messages can be read and in the morning the wake may be out of them.
    async fn wake_launches(self: &Arc<Self>, probe: &Arc<dyn Probe>, now: i64) {
        let mut topics: Vec<String> = crate::tick::jobs_where(
            &self.db,
            &format!("kind IN ('agent', 'command') AND topic_id <> '' AND (state IN ('running', 'ended', 'failed') OR (state = 'closed' AND ended > {}))", now - LATER_FOR_MS),
        )
        .into_iter()
        .map(|j| j.topic_id)
        .collect();
        let (db, p) = (self.db.clone(), Arc::clone(probe));
        topics.extend(tokio::task::spawn_blocking(move || launch::recent_convs(&db, now - CAP_MS).iter().filter_map(|c| p.topic_for(c)).collect::<Vec<_>>()).await.unwrap_or_default());
        topics.sort_unstable();
        topics.dedup();
        {
            let mut looked = self.launches_looked.lock().unwrap();
            looked.retain(|t, _| topics.contains(t));
            topics.retain(|t| looked.get(t).is_none_or(|l| now - l.at >= LATER_EVERY_MS));
            for t in &topics {
                looked.entry(t.clone()).or_default().at = now;
            }
        }
        for topic in &topics {
            self.wait_words(probe, topic, now).await;
        }
        if topics.is_empty() {
            return;
        }
        let p = Arc::clone(probe);
        let Ok(Ok(scripts)) = tokio::task::spawn_blocking(move || p.scripts()).await else { return };
        for topic in topics {
            let (p, t) = (Arc::clone(probe), topic.clone());
            let Ok(Ok(live)) = tokio::task::spawn_blocking(move || p.live_work(&t)).await else { continue };
            let mut unknown = launch::launches_from(&scripts, &live, &topic, now - LATER_FOR_MS, None);
            unknown.retain(|l| crate::bg::find(&self.db, &topic, &l.reference).is_none());
            unknown.retain(|l| !self.launches_looked.lock().unwrap().get(&topic).is_some_and(|k| k.not_ours.contains(&l.reference)));
            if unknown.is_empty() {
                continue;
            }
            let (p, t) = (Arc::clone(probe), topic.clone());
            let Ok(Ok(messages)) = tokio::task::spawn_blocking(move || p.messages(&t)).await else { continue };
            let mut waiting = false;
            // oldest first: work registered here gives its destination to what the answer to its own wake launched
            let (wakes, nudges) = (wakes_in(&messages), nudges_in(&messages));
            let mut steps: Vec<(i64, Result<&Wake, &Nudge>)> = wakes.iter().filter(|w| !w.orphan).map(|w| (w.at, Ok(w))).chain(nudges.iter().map(|n| (n.at, Err(n)))).collect();
            steps.sort_by_key(|(at, _)| *at);
            for (at, step) in steps {
                let until = match step {
                    Ok(Wake { reply: Reply::Done { until, .. }, .. }) => Some(*until),
                    Ok(Wake { reply: Reply::Pending, .. }) => None,
                    Ok(_) => continue,
                    Err(n) => n.until,
                };
                let Some(until) = until else {
                    waiting |= now - at < CAP_MS;
                    continue;
                };
                if !unknown.iter().any(|l| (at..=until).contains(&l.started)) {
                    continue;
                }
                match step {
                    Ok(w) => {
                        let Some(id) = w.refs.iter().find_map(|r| crate::bg::find(&self.db, &topic, r)) else { continue };
                        let Some(from) = crate::tick::jobs_where(&self.db, &format!("id = {id}")).pop() else { continue };
                        // an extra task given to a known agent is not ours to register: it would take the place of the closed
                        // row, and `later_turns` finds there where the words of this very answer must go
                        let (fresh, _) = self.chain_from(probe, &topic, (at, until), &from, &[&from], true).await;
                        if !fresh.is_empty() {
                            note(&self.db, "lanci_da_risveglio", &format!("lavoro:{id} {}", fresh.len()));
                        }
                    }
                    // old ones stay out: after a long stop the chat would get the day's outcomes all at once
                    Err(n) if now - at < CAP_MS => {
                        let Some(origin) = self.opened_by(&topic, &n.from) else { continue };
                        let mut found: Vec<launch::Launch> = unknown.iter().filter(|l| (at..=until).contains(&l.started)).cloned().collect();
                        launch::complete_from_messages(&mut found, &Value::Null, at, Some(until), || Ok(messages.clone()));
                        found.retain(|l| crate::bg::find(&self.db, &topic, &l.reference).is_none());
                        let fresh = launch::register_ids(&self.db, &topic, &origin, &found);
                        if !fresh.is_empty() {
                            note(&self.db, "lanci_da_richiamo", &format!("turno:{} {}", origin.turn_id, fresh.len()));
                        }
                    }
                    Err(_) => {}
                }
            }
            // what is left was born elsewhere (a turn registers its own at its end, a message written in Topics has no chat to
            // answer to): not asked again, unless an answer still in flight may be the one that launched it
            if !waiting {
                unknown.retain(|l| crate::bg::find(&self.db, &topic, &l.reference).is_none());
                self.launches_looked.lock().unwrap().entry(topic).or_default().not_ours.extend(unknown.into_iter().map(|l| l.reference));
            }
        }
    }

    /// The words the agent writes when something the chat was waiting for is over. No turn and no job reads that answer: on 2/1
    /// the owner was told that the calls were not ready yet, and it stayed in Topics. The chat is read only if something was
    /// written there after the last look: a light question first, the heavy read after.
    async fn wait_words(self: &Arc<Self>, probe: &Arc<dyn Probe>, topic: &str, now: i64) {
        let (p, t) = (Arc::clone(probe), topic.to_string());
        let Ok(Ok(Some(last))) = tokio::task::spawn_blocking(move || p.agent_last_activity(&t)).await else { return };
        if self.launches_looked.lock().unwrap().get(topic).is_some_and(|l| last <= l.waits_to) {
            return;
        }
        let (p, t) = (Arc::clone(probe), topic.to_string());
        let Ok(Ok(messages)) = tokio::task::spawn_blocking(move || p.messages(&t)).await else { return };
        let mut waiting = false;
        for n in nudges_in(&messages).iter().filter(|n| now - n.at < WAIT_WORDS_MS) {
            let Some((id, words)) = &n.wait else { continue };
            if n.until.is_none() {
                waiting = true;
                continue;
            }
            let Some(to) = self.opened_by(topic, &n.from) else { continue };
            let meta: crate::turn::Meta = serde_json::from_str(&to.meta).unwrap_or_default();
            if words.is_empty() || meta.explicit_send_only || crate::engine::service_failure(words) || matches!(crate::policy::decide(words), crate::policy::Verdict::Cancel(_)) {
                continue;
            }
            // the same rule of the night as an outcome (`Job::waits_for_day`)
            let urgent = meta.owner && to.chat_type == "dm";
            if !urgent && chrono::DateTime::from_timestamp_millis(now).is_some_and(crate::cron::is_night) && !crate::tick::owner_awake(&self.db, now) {
                waiting = true;
                continue;
            }
            if agent_wrote_in(&self.db, &to.channel, &to.chat, to.thread.as_deref(), n.at) {
                continue;
            }
            self.outbox.enqueue_once(Message { channel: &to.channel, chat: &to.chat, thread: to.thread.as_deref(), text: words, origin: &format!("attesa:{id}"), media: None });
        }
        if !waiting {
            self.launches_looked.lock().unwrap().entry(topic.to_string()).or_default().waits_to = last;
        }
    }

    /// Where the work of a round Topics opened by itself reports.
    fn opened_by(&self, topic: &str, from: &Opened) -> Option<launch::Origin> {
        match from {
            Opened::Turn(id) => launch::Origin::from_turn(&self.db, *id),
            Opened::Work(refs) => refs.iter().find_map(|r| crate::bg::find(&self.db, topic, r)).and_then(|id| launch::Origin::from_job(&self.db, id)),
        }
    }

    async fn finished_wakes(self: &Arc<Self>, probe: &Arc<dyn Probe>, now: i64) {
        // di notte l'esito aspetta le 8 salvo nel privato del proprietario, come il guasto; ciò che l'agente ha lanciato
        // rispondendo alla sveglia invece si registra subito, finché la sveglia è fra gli ultimi messaggi
        self.night_launches(probe, now).await;
        let mut jobs = finished_jobs(&self.db);
        jobs.retain(|j| !j.waits_for_day(&self.db, now));
        if jobs.is_empty() {
            return;
        }
        let since = |j: &Job| j.ended.unwrap_or(0).max(j.registered.unwrap_or(0));
        // Topics non risveglia i comandi a notifica spenta: nessun esito da aspettare, chiusi senza dire niente
        let (done, jobs): (Vec<Job>, Vec<Job>) = jobs.into_iter().partition(|j| !j.wakes);
        close(&self.db, &done.iter().map(|j| j.id).collect::<Vec<_>>(), None);
        let mut topics: Vec<String> = jobs.iter().map(|j| j.topic_id.clone()).collect();
        topics.sort_unstable();
        topics.dedup();
        if topics.is_empty() {
            return;
        }
        let p = Arc::clone(probe);
        let Ok(read) = tokio::task::spawn_blocking(move || topics.into_iter().map(|t| (p.messages(&t), t)).collect::<Vec<_>>()).await else {
            note(&self.db, "bg_tick_errore", "lettura dei messaggi");
            return;
        };
        for (messages, topic) in read {
            let Ok(messages) = messages else { continue };
            let wakes = wakes_in(&messages);
            let mut by_wake: Vec<(usize, Vec<&Job>)> = Vec::new();
            let mut without = Vec::new();
            for j in jobs.iter().filter(|j| j.topic_id == topic) {
                match wake_for(&wakes, j, has_note(&self.db, j.id, STALE)).or_else(|| read_before_the_end(&wakes, j)) {
                    Some(i) => match by_wake.iter_mut().find(|(k, _)| *k == i) {
                        Some((_, v)) => v.push(j),
                        None => by_wake.push((i, vec![j])),
                    },
                    None => without.push(j),
                }
            }
            for (i, js) in by_wake {
                match wakes[i].reply {
                    Reply::Done { .. } => self.consume_wake(probe, &topic, &wakes[i], &js).await,
                    // risposta in volo: si aspetta, ma non per sempre (una chat che non risponde più non va riletta a ogni giro)
                    // (this wake stays unread: an answer that ends later still leaves by `later_turns`)
                    _ if now - wakes[i].at >= CAP_MS => close_without_wake(&self.db, &js.iter().map(|j| j.id).collect::<Vec<_>>(), wakes[i].at - 1),
                    _ => {}
                }
            }
            for j in without {
                // la risposta del padre all'ultimo risveglio è finita male: l'esito che portava non l'ha letto nessuno
                if let Some((w, r)) = unread_result(&wakes, j) {
                    if self.parent_cut(j, w, r, now) {
                        continue;
                    }
                }
                // il ripiego di Topics (riga `assistant`) porta l'esito di un agente che il padre non ha letto: non c'è un
                // risveglio da aspettare, il padre va svegliato adesso da qui. Non oltre `CAP_MS`, come `parent_cut`: con la
                // quota che riapre il lavoro, una riga di ripiego in una chat ferma lo riproporrebbe per sempre
                if let Some((_, r)) = orphan_result(&wakes, j).filter(|(w, _)| now - w.at < CAP_MS) {
                    self.hand_over_orphan(j, r, "Topics non ti ha svegliato con il suo esito", &[], now);
                    continue;
                }
                // il ripiego sta per partire: prima la chat del sottoagente, dove il suo esito c'è anche se il padre non
                // è stato svegliato (cura del lavoro 930, 18/11). Solo se da Topics non arriva niente resta il ripiego
                let reply = if self.fallback_due(j, now, since(j)) && j.kind == "agent" && !has_note(&self.db, j.id, STALE) {
                    let (p, agent) = (Arc::clone(probe), j.reference.clone());
                    tokio::task::spawn_blocking(move || p.agent_reply(&agent)).await.ok().and_then(Result::ok).flatten()
                } else {
                    None
                };
                self.without_wake(j, now, since(j), &wakes, reply);
            }
        }
    }

    /// Di notte, nei gruppi, esito e giro del guasto aspettano le 8; ma ciò che l'agente ha lanciato rispondendo alla sveglia
    /// va nel registro adesso. Topics dà solo gli ultimi 30 messaggi: con una notte di conversazione la sveglia e la sua
    /// chiamata `run_command` (col suo `retry_of`) escono dalla finestra, e alle 8 il rilancio già riuscito non era nella
    /// catena: il giro del guasto offriva un'altra copia (08/11, verifica del quinto giro). Si legge finché la risposta alla
    /// sveglia non è finita (nota «rilanci_letti»), al più per due ore dalla fine del lavoro.
    async fn night_launches(self: &Arc<Self>, probe: &Arc<dyn Probe>, now: i64) {
        let mut jobs: Vec<Job> = open_jobs(&self.db).into_iter().filter(|j| j.state == "failed").chain(finished_jobs(&self.db)).collect();
        jobs.retain(|j| {
            matches!(j.kind.as_str(), "command" | "agent")
                && j.wakes
                && !j.topic_id.is_empty()
                && j.waits_for_day(&self.db, now)
                && now - j.ended.unwrap_or(now) < 4 * LATE_MS
                && !has_note(&self.db, j.id, "rilanci_letti")
        });
        let mut topics: Vec<String> = jobs.iter().map(|j| j.topic_id.clone()).collect();
        topics.sort_unstable();
        topics.dedup();
        for topic in topics {
            let p = Arc::clone(probe);
            let t = topic.clone();
            let Ok(Ok(messages)) = tokio::task::spawn_blocking(move || p.messages(&t)).await else { continue };
            let wakes = wakes_in(&messages);
            for j in jobs.iter().filter(|j| j.topic_id == topic) {
                let Some((_, w)) = wakes_of(&wakes, j).last() else { continue };
                match w.reply {
                    Reply::Pending => continue,
                    Reply::Done { until, .. } => {
                        self.chain(probe, &topic, w.at, until, j).await;
                    }
                    Reply::Failed => {}
                }
                add_note(&self.db, j.id, "rilanci_letti");
            }
        }
    }

    /// Il risveglio ha la sua risposta: si consegna (una volta per chat), si registra ciò che l'agente ha lanciato
    /// rispondendo, e i lavori che chiudeva sono finiti.
    async fn consume_wake(self: &Arc<Self>, probe: &Arc<dyn Probe>, topic: &str, w: &Wake, js: &[&Job]) {
        let Reply::Done { text, until, .. } = &w.reply else { return };
        // un agente che chiude il turno con un avanzamento non ha finito: il suo lavoro resta da seguire
        let (going, done): (Vec<&Job>, Vec<&Job>) = js.iter().copied().partition(|j| w.progress(j));
        let mut later = Vec::new();
        let from = js.iter().find(|j| j.state == "failed").unwrap_or(&js[0]);
        if !consumed(&self.db, &w.id) {
            // a parità di chat parla per prima un lavoro finito davvero
            let mut reps: Vec<&Job> = Vec::new();
            for j in done.iter().chain(going.iter()) {
                if !reps.iter().any(|r| same_dest(r, j)) {
                    reps.push(j);
                }
            }
            // prima si registra ciò che l'agente ha lanciato rispondendo (un nuovo tentativo): chi consegna lo deve sapere
            let (fresh, pending) = self.chain_from(probe, topic, (w.at, *until), from, js, false).await;
            later = pending;
            for rep in &reps {
                if self.silent_success(rep, w, text, !fresh.is_empty() || !later.is_empty()) {
                    continue;
                }
                self.deliver_wake(rep, w, text);
            }
        }
        close(&self.db, &done.iter().map(|j| j.id).collect::<Vec<_>>(), Some(&w.id));
        follow_on(&self.db, &going, w);
        // l'incarico in più dato rispondendo a questo risveglio all'agente stesso entra ora che la sua riga è chiusa
        if !later.is_empty() {
            let (db, t, job) = (self.db.clone(), topic.to_string(), from.id);
            let _ = tokio::task::spawn_blocking(move || Origin::from_job(&db, job).map(|origin| launch::register_ids(&db, &t, &origin, &later))).await;
        }
    }

    /// Un lavoro del proprietario finito bene, e l'agente svegliato da Topics risponde NO_REPLY senza aver scritto niente in
    /// quella chat dalla fine del lavoro e senza lanciare altro: la chat non saprebbe mai che è finito. Parte la riga a
    /// modello «✅ <lavoro>: finito» (11/11: 12 lavori in una settimana chiusi così, fra cui le fatture estere per il
    /// commercialista e il server Hetzner della CI). Non parte se la catena continua: un lavoro lanciato nella risposta, o un
    /// altro dello stesso turno ancora in corso, avrà il suo esito. `true` = gestito qui.
    /// Un avanzamento dell'agente (vedi `AgentResult::progress`) taciuto dalla chat non è un lavoro finito: niente riga, il
    /// lavoro resta aperto e l'esito arriverà dopo. Dove l'agente ha scritto il suo esito, la riga porta quello al posto di
    /// «finito» (`outcome_line`).
    fn silent_success(self: &Arc<Self>, rep: &Job, w: &Wake, text: &str, launched: bool) -> bool {
        let silent = matches!(crate::policy::decide(text), crate::policy::Verdict::Cancel(_));
        if silent && w.progress(rep) {
            note(&self.db, "esito_avanzamento", &format!("lavoro:{} {}", rep.id, rep.label));
            return true;
        }
        // anche il lavoro di Jarvis per un gruppo (`jarvis:`): chi l'ha chiesto è un ospite che aspetta l'esito (16/11, lavori
        // 669 e 692 chiusi con NO_REPLY nei canali di Marta, nessuna riga nel gruppo)
        if !silent || rep.state != "ended" || !speaks_for(rep) || launched {
            return false;
        }
        let since = rep.ended.unwrap_or(w.at).min(w.at);
        if agent_wrote_since(&self.db, rep, since) || chain_goes_on(&self.db, rep) || told_while_running(&self.db, rep) {
            return false;
        }
        self.outbox.enqueue_once(Message { channel: &rep.channel, chat: &rep.chat, thread: rep.thread.as_deref(), text: &outcome_line(rep, w.outcome_of(rep)), origin: &format!("bg:{}:esito", rep.id), media: None });
        note(&self.db, "esito_ripiego", &format!("lavoro:{} {}", rep.id, rep.label));
        true
    }

    /// The turns an agent closes after its job was closed. An agent that waits for its own sub-agents ends a turn at every
    /// return of theirs, and each one wakes the parent chat again; the first one that did not look like progress closed the
    /// job, and nobody read the answers to the later wakes. On 24/12 (job 3528) the job was closed at 13:09, the outcome
    /// came at 21:32 and the answer addressed to the owner stayed in Topics: the agent believed it had told him, so the beat
    /// of its promise was closed too, and he waited 17 hours. The closed row keeps the destination: for `LATER_FOR_MS` after
    /// the last wake read, the answer to a new one goes to the chat by the same road as an outcome.
    async fn later_turns(self: &Arc<Self>, probe: &Arc<dyn Probe>, now: i64) {
        let mut jobs = later_owed(&self.db, now);
        jobs.retain(|j| !j.waits_for_day(&self.db, now));
        let mut topics: Vec<String> = jobs.iter().map(|j| j.topic_id.clone()).collect();
        topics.sort_unstable();
        topics.dedup();
        for topic in topics {
            let (p, t) = (Arc::clone(probe), topic.clone());
            let Ok(Ok(messages)) = tokio::task::spawn_blocking(move || p.messages(&t)).await else { continue };
            let wakes = wakes_in(&messages);
            for j in jobs.iter().filter(|j| j.topic_id == topic) {
                let _ = self.db.lock().unwrap().execute("UPDATE bg_jobs SET step_checked = ?2 WHERE id = ?1", (j.id, now));
                // a wake already read is the floor by itself (`wakes_of`); the time counts only where there is none
                let after = if j.wake_msg.is_some() { 0 } else { read_to(&self.db, j.id).unwrap_or(0) };
                let Some((said, last)) = later_wake(&wakes, j, after, now) else { continue };
                if let Some(w) = said {
                    self.consume_wake(probe, &topic, w, &[j]).await;
                    note(&self.db, "esito_dopo_chiusura", &format!("lavoro:{} {}", j.id, j.label));
                }
                // by id: when the answer gave the agent an extra task, the row was replaced and is followed as a new job
                let _ = self.db.lock().unwrap().execute(
                    "UPDATE bg_jobs SET wake_msg = ?2, ended = MAX(COALESCE(ended, 0), ?3) WHERE id = ?1 AND state = 'closed'",
                    rusqlite::params![j.id, last.id, last.at],
                );
            }
        }
    }

    /// The words answered to an agent that came back and was put back to work before a tick saw it stopped: its job never
    /// left `running`, so neither road above read that wake. On 31/12 (job 3731) the agent died on the network, the parent
    /// sent it back in 23 seconds, and what it wrote to the owner stayed in Topics. The job stays open: only the mark moves.
    /// An agent Topics no longer lists at work is left to the next tick, which closes the job on that same wake.
    async fn mid_job_words(self: &Arc<Self>, probe: &Arc<dyn Probe>, now: i64) {
        let mut jobs = crate::tick::jobs_where(&self.db, "kind = 'agent' AND state = 'running' AND topic_id <> ''");
        // where the final text is private, a step of the work is no reason for a round
        jobs.retain(|j| !j.meta.explicit_send_only && !j.waits_for_day(&self.db, now));
        let mut topics: Vec<String> = jobs.iter().map(|j| j.topic_id.clone()).collect();
        topics.sort_unstable();
        topics.dedup();
        for topic in topics {
            {
                let mut looked = self.launches_looked.lock().unwrap();
                let look = looked.entry(topic.clone()).or_default();
                if now - look.words_at < LATER_EVERY_MS {
                    continue;
                }
                look.words_at = now;
            }
            let (p, t) = (Arc::clone(probe), topic.clone());
            let Ok(Ok(messages)) = tokio::task::spawn_blocking(move || p.messages(&t)).await else { continue };
            let wakes = wakes_in(&messages);
            if !jobs.iter().any(|j| j.topic_id == topic && matches!(later_wake(&wakes, j, 0, now), Some((Some(_), _)))) {
                continue;
            }
            // the list of the agents after the messages: at work now means at work after that answer
            let (p, t) = (Arc::clone(probe), topic.clone());
            let Ok(Ok(live)) = tokio::task::spawn_blocking(move || p.live_work(&t)).await else { continue };
            let at_work = |j: &Job| live["rows"].as_array().is_some_and(|rows| rows.iter().any(|r| r["id"] == j.reference.as_str() && r["state"] == "working"));
            for j in jobs.iter().filter(|j| j.topic_id == topic && at_work(j)) {
                // a silent answer does not move the mark: if it was the last one, the end of the job still has its line to give
                let Some((Some(w), _)) = later_wake(&wakes, j, 0, now) else { continue };
                self.consume_wake(probe, &topic, w, &[j]).await;
                note(&self.db, "risposta_a_lavoro_in_corso", &format!("lavoro:{} {}", j.id, j.label));
                let _ = self.db.lock().unwrap().execute(
                    "UPDATE bg_jobs SET wake_msg = ?2, activity_at = MAX(COALESCE(activity_at, 0), ?3) WHERE id = ?1 AND state = 'running'",
                    rusqlite::params![j.id, w.id, w.at],
                );
            }
        }
    }

    /// Il testo del risveglio nella chat, se è il caso. Un `jc s` dell'agente dopo il risveglio vale più di tutto.
    fn deliver_wake(self: &Arc<Self>, rep: &Job, w: &Wake, text: &str) {
        let Reply::Done { until, .. } = w.reply else { return };
        let window = Some((w.at, until));
        // a job already closed (`later_turns`) has had its outcome line, a job that goes on will have it: this one is a line of
        // its own, or `enqueue_once` would take the outcome that follows for a copy of it
        let mark = if matches!(rep.state.as_str(), "closed" | "running") || w.progress(rep) { format!("esito:{}", w.id) } else { "esito".to_string() };
        if wrote_about(&self.db, rep, w.at, window) {
            return;
        }
        let silent = matches!(crate::policy::decide(text), crate::policy::Verdict::Cancel(_));
        // Un lavoro del proprietario è fallito e l'agente, svegliato da Topics, ha risposto NO_REPLY: nessun nuovo tentativo e
        // nessuna parola su cosa fa (08/11, copia di siti uscita con 255 dopo 2h45). Non è una scelta valida: un giro in più,
        // una volta, che dice di ritentare se il guasto è passeggero o di dire cosa è fallito. Un giro per guasto: dove il tick
        // aveva già dato il giro del guasto (niente riga a template) o l'agente ha già scritto, il giro c'è già stato.
        let tick_asked = !rep.speaks() && has_note(&self.db, rep.id, "fail");
        if silent && speaks_for(rep) && rep.state == "failed" && !tick_asked && !has_note(&self.db, rep.id, "riprova") && !wrote_about(&self.db, rep, rep.ended.unwrap_or(w.at), window) && !turn_wrote_since(&self.db, rep, rep.ended.unwrap_or(w.at)) {
            // il testo lo decide `failure_prompt`: guarda la catena (già rilanciato? che tentativo è?), per ogni chat uguale
            self.ask_with(rep.clone(), "riprova", Prompt::Failure);
            return;
        }
        // L'esito (il testo della risposta) non parte se in quella chat l'agente ha già mandato qualcosa dopo il risveglio, anche in
        // un altro turno: ha già parlato, e il testo uscirebbe due volte (08/11, un ospite chiede alle 7:50 e l'agente manda l'esito
        // con `jc s`; alle 8 partirebbe di nuovo). Vale per il testo, non per il ripiego del guasto: quello guarda solo la risposta
        // alla sveglia (`wrote_about`), perché un invio su altro non dice niente del guasto.
        if agent_wrote_since(&self.db, rep, w.at) {
            return;
        }
        if !rep.meta.explicit_send_only {
            // la coda applica da sé NO_REPLY, vuoto e narrazione: qui parte solo ciò che avrebbe detto il testo finale di un turno.
            // Topics scrive i suoi guasti (quota, API) come testo della risposta: quelli non partono, ma solo quelli
            // (`engine::service_failure`): l'esito dell'agente che apre con ⚠️ o ❌ è un esito e parte
            let failure = matches!(w.reply, Reply::Done { failure: true, .. });
            let t = text.trim();
            if failure || crate::engine::service_failure(t) {
                self.outcome_unreadable(rep, t, w.outcome_of(rep));
            } else if !t.is_empty() {
                // una volta per lavoro: un riavvio fra questa riga e la chiusura del lavoro rilegge il risveglio, e lo stesso esito non riparte
                self.outbox.enqueue_once(Message { channel: &rep.channel, chat: &rep.chat, thread: rep.thread.as_deref(), text: t, origin: &format!("bg:{}:{mark}", rep.id), media: None });
            }
        } else if silent {
            note(&self.db, "testo_finale_privato", &format!("lavoro:{} turno:{}", rep.id, rep.turn_id));
        } else if !has_note(&self.db, rep.id, "fail") && !has_note(&self.db, rep.id, "lost") {
            // il testo è interno e non parte mai; l'agente ha un giro per mandare ciò che serve. Dopo un guasto il giro c'è già stato
            self.ask(rep.clone(), &mark, send_reminder().into());
        }
    }

    /// La risposta al risveglio è un guasto di Topics (quota, API: vedi `engine::finish_text`), non un esito. Mai nel canale come
    /// messaggio: un gruppo con ospiti non deve leggere errori del servizio. Solo nel privato del proprietario, e solo se il lavoro
    /// è finito bene (un guasto ha già avuto la sua riga o il suo giro), una riga neutra che dice che è finito.
    fn outcome_unreadable(&self, rep: &Job, why: &str, outcome: Option<String>) {
        let private_owner = rep.meta.owner && !rep.meta.explicit_send_only && rep.chat_type == "dm";
        if private_owner && rep.state == "ended" {
            self.outbox.enqueue(Message { channel: &rep.channel, chat: &rep.chat, thread: rep.thread.as_deref(), text: &outcome_line(rep, outcome), origin: &format!("bg:{}:esito", rep.id), media: None });
        }
        note(&self.db, "esito_non_leggibile", &format!("lavoro:{} {}", rep.id, why.chars().take(120).collect::<String>()));
    }

    /// Il giro del guasto di `j` ha mandato qualcosa (`jc s` del turno, dopo la riga `before` della coda) che parla di lui. I
    /// `jc s` hanno tutti il numero del turno che ha lanciato il lavoro, anche quelli della risposta alla sveglia di un lavoro
    /// fratello: Topics la serve mentre il giro aspetta il suo turno nella chat (409 «in volo»), e quell'invio parlava d'altro
    /// ma copriva il ripiego (08/11, verifica del quinto giro). Si scartano gli invii che cadono dentro la risposta alla
    /// sveglia di un ALTRO lavoro, fino alla sua fine vera (`ended`, con un secondo di margine): i 10 s di `until` scartavano
    /// anche il `jc s` del giro stesso, partito appena il fratello aveva chiuso (il 409 si riprova ogni 5 s), e il codice
    /// mandava un ripiego falso (08/11, verifica del sesto giro). Messaggi illeggibili: vale ogni invio, come prima.
    pub(crate) async fn round_sent(self: &Arc<Self>, j: &Job, before: i64) -> bool {
        let sends: Vec<i64> = {
            let c = self.db.lock().unwrap();
            let Ok(mut q) = c.prepare("SELECT created FROM outbox WHERE origin = ?1 AND id > ?2") else { return false };
            q.query_map(rusqlite::params![format!("invio:{}", j.turn_id), before], |r| r.get(0)).map(|rows| rows.flatten().collect()).unwrap_or_default()
        };
        if sends.is_empty() {
            return false;
        }
        let Some(probe) = self.probe.lock().unwrap().clone().filter(|_| !j.topic_id.is_empty()) else { return true };
        let topic = j.topic_id.clone();
        let Ok(Ok(messages)) = tokio::task::spawn_blocking(move || probe.messages(&topic)).await else { return true };
        let others: Vec<(i64, i64)> = wakes_in(&messages)
            .into_iter()
            .filter(|w| !w.refs.contains(&j.reference))
            .filter_map(|w| match w.reply {
                Reply::Done { ended, .. } => Some((w.at, ended + 1_000)),
                _ => None,
            })
            .collect();
        sends.iter().any(|t| !others.iter().any(|(from, to)| (*from..=*to).contains(t)))
    }

    /// Il risveglio di questo lavoro, com'è adesso in Topics. Topics giù o messaggi illeggibili: niente.
    async fn wake_of(self: &Arc<Self>, j: &Job) -> Option<(Arc<dyn Probe>, Wake)> {
        let probe = self.probe.lock().unwrap().clone().filter(|_| !j.topic_id.is_empty())?;
        let (p, topic) = (Arc::clone(&probe), j.topic_id.clone());
        let Ok(Ok(messages)) = tokio::task::spawn_blocking(move || p.messages(&topic)).await else { return None };
        let wakes = wakes_in(&messages);
        let w = wake_for(&wakes, j, false).map(|i| wakes[i].clone())?;
        Some((probe, w))
    }

    /// L'agente sta ancora rispondendo al risveglio di questo lavoro (da meno di mezz'ora): è lui che sta decidendo cosa fare
    /// del guasto, magari rilanciarlo. Un giro in più adesso gli darebbe un secondo ordine sullo stesso guasto, e il tick non
    /// può ancora sapere cosa ha lanciato né cosa ha detto: si aspetta la fine della risposta.
    pub(crate) async fn wake_in_flight(self: &Arc<Self>, j: &Job, now: i64) -> bool {
        self.wake_of(j).await.is_some_and(|(_, w)| w.reply == Reply::Pending && now - w.at < LATE_MS)
    }

    /// Prima del giro del guasto: registra ciò che l'agente ha lanciato rispondendo al risveglio (il giro del guasto di un
    /// gruppo parte dal tick, prima che `bg_wakes` legga i messaggi), così che «già rilanciato» lo veda. Ripetuta non
    /// registra niente di nuovo. Torna la finestra di quella risposta (inizio, fine), che serve a sapere cosa l'agente ha già
    /// detto in chat; senza risposta finita, niente. La finestra dice dove cercare i lavori nuovi e cosa ha scritto l'agente,
    /// non a quale catena appartengono: quello lo dice solo `retry_of`.
    pub(crate) async fn register_wake_launches(self: &Arc<Self>, j: &Job) -> Option<(i64, i64)> {
        let (probe, w) = self.wake_of(j).await?;
        let Reply::Done { until, .. } = w.reply else { return None };
        self.chain(&probe, &j.topic_id, w.at, until, j).await;
        Some((w.at, until))
    }

    /// Ciò che l'agente ha lanciato fra `at` e `until` risponde dove rispondeva il lavoro svegliato (`from`), salvo che dichiari
    /// di rilanciare un altro lavoro del registro (`retry_of`): allora entra nella catena di quello e risponde dove rispondeva
    /// lui. Il numero d'ordine e la radice vengono solo da `retry_of`, scritti nel registro insieme alla riga.
    /// Torna i lavori nuovi.
    pub(crate) async fn chain(&self, probe: &Arc<dyn Probe>, topic: &str, at: i64, until: i64, from: &Job) -> Vec<i64> {
        self.chain_from(probe, topic, (at, until), from, &[from], false).await.0
    }

    /// Come `chain`; `answered` sono i lavori a cui la risposta rispondeva (una sveglia può chiuderne più d'uno): un comando
    /// nuovo uguale a uno solo dei falliti fra loro, senza `retry_of`, è il suo rilancio (`launch::attach_same_command`).
    /// An answer to one lost agent that spawns exactly one new agent relaunched it (`launch::attach_lone_agent`).
    /// Torna anche gli incarichi in più dati a uno degli agenti a cui la risposta rispondeva: la sua riga non è ancora chiusa
    /// e lo blocca, quindi entrano solo dopo la chiusura (`consume_wake`).
    /// `new_only`: an extra task given to any agent the registry already has is held back too, closed row included.
    async fn chain_from(&self, probe: &Arc<dyn Probe>, topic: &str, (at, until): (i64, i64), from: &Job, answered: &[&Job], new_only: bool) -> (Vec<i64>, Vec<launch::Launch>) {
        let failed: Vec<String> = answered.iter().filter(|j| matches!(j.state.as_str(), "failed" | "lost") && j.kind == "command").map(|j| j.reference.clone()).collect();
        // `spawn_agent` has no `retry_of`: the only agent born in the answer to a single lost agent is its relaunch
        let lost_agent: Option<String> = match answered {
            [only] if only.kind == "agent" && only.state == "lost" => Some(only.reference.clone()),
            _ => None,
        };
        let waiting: Vec<String> = answered.iter().filter(|j| j.kind == "agent" && j.state != "closed").map(|j| j.reference.clone()).collect();
        let (p, db, t, job) = (Arc::clone(probe), self.db.clone(), topic.to_string(), from.id);
        let done = tokio::task::spawn_blocking(move || {
            let (scripts, live) = (p.scripts(), p.live_work(&t));
            let mut errors: Vec<String> = [&scripts, &live].iter().filter_map(|r| r.as_ref().err().cloned()).collect();
            let null = Value::Null;
            let live = live.as_ref().unwrap_or(&null);
            let mut found = launch::launches_from(scripts.as_ref().unwrap_or(&null), live, &t, at, Some(until));
            // i messaggi dicono quali fra i lavori trovati rilanciano un guasto e quali incarichi sono andati a un agente già
            // nato; si leggono solo se servono
            errors.extend(launch::complete_from_messages(&mut found, live, at, Some(until), || p.messages(&t)));
            launch::attach_same_command(&mut found, scripts.as_ref().unwrap_or(&null), &failed);
            if let Some(lost) = &lost_agent {
                launch::attach_lone_agent(&mut found, lost);
            }
            let held = |l: &launch::Launch| l.kind == "agent" && (waiting.contains(&l.reference) || (new_only && crate::bg::find(&db, &t, &l.reference).is_some()));
            let (later, found): (Vec<launch::Launch>, Vec<launch::Launch>) = found.into_iter().partition(held);
            let fresh = Origin::from_job(&db, job).map(|origin| launch::register_ids(&db, &t, &origin, &found)).unwrap_or_default();
            (errors, fresh, later)
        })
        .await;
        match done {
            Ok((errors, fresh, later)) => {
                if !errors.is_empty() {
                    note(&self.db, "bg_non_letto", &format!("lavoro:{} {}", from.id, errors.join("; ")));
                }
                (fresh, later)
            }
            Err(_) => {
                note(&self.db, "bg_non_letto", &format!("lavoro:{} errore interno", from.id));
                (vec![], vec![])
            }
        }
    }

    /// L'esito di un agente è arrivato come riga di ripiego: il padre non è stato svegliato e non l'ha letto. Gli si dà un giro
    /// col testo dell'agente, che decide: rifare il lavoro, dire cosa è andato storto, mandare l'esito. L'esito si annota sul
    /// lavoro: se il giro non porta niente in chat, la riga di ripiego lo dice (`orphan_fallback`), mai «finito».
    /// `why` dice al padre perché non ha letto l'esito. Con la quota ferma il giro non parte e il lavoro resta da consegnare:
    /// chiuso qui, il tick non lo riproponeva più e la conversazione restava ferma (22/11).
    /// `said`: ciò che il padre ha già mandato in quella chat rispondendo a un risveglio che portava anche altri agenti
    /// (`parent_cut`): non si sa di quale parlava, quindi lo decide lui, e il suo NO_REPLY vale (niente riga di ripiego).
    fn hand_over_orphan(self: &Arc<Self>, j: &Job, r: &AgentResult, why: &str, said: &[String], now: i64) {
        // fermato a metà e già sostituito: un secondo messaggio ha fatto fermare e rilanciare l'agente, il padre lo sa e l'esito
        // arriverà dal successore. Il 23/11 (lavori 1287→1288, 1295→1296) il giro qui finiva in «non ho l'esito dell'agente» e
        // in un «ospite_senza_risposta» per la salute, su un lavoro che nessuno aspettava più
        if r.status != "completed" && superseded(&self.db, j) {
            close_without_wake(&self.db, &[j.id], now);
            note(&self.db, "esito_sostituito", &format!("lavoro:{} {}", j.id, j.label));
            return;
        }
        let told = outcome_text(&r.text).unwrap_or_default();
        {
            let c = self.db.lock().unwrap();
            let _ = c.execute("UPDATE bg_jobs SET result = ?2 WHERE id = ?1", rusqlite::params![j.id, told]);
        }
        // prima del giro: la sua fine (`orphan_fallback`) la legge. Un turno dell'agente non completato (morto sull'API, come
        // il 22/11) non è un esito: se il giro tace, la riga dice che si è fermato, mai un ✅ sul suo ultimo testo
        add_note(&self.db, j.id, "esito_orfano");
        if r.status != "completed" {
            add_note(&self.db, j.id, "esito_incompleto");
        }
        if !said.is_empty() {
            add_note(&self.db, j.id, "esito_forse_detto");
        }
        let body = if r.text.trim().is_empty() { "(nessun testo)".to_string() } else { crate::tick::fit(&crate::tick::mask_secrets(r.text.trim()), 1500) };
        let tail = if said.is_empty() {
            if speaks_for(j) { " L'ha chiesto il proprietario: NO_REPLY qui non è ammesso, chi ha chiesto aspetta una parola.".to_string() } else { String::new() }
        } else {
            let sent: Vec<String> = said.iter().map(|s| format!("«{}»", crate::tick::fit(&crate::tick::mask_secrets(s.trim()), 300))).collect();
            format!(
                " Prima di interrompersi quella risposta, che portava anche l'esito di altri agenti, ha già mandato in chat: {}. Se lì c'era già l'esito di questo lavoro, rispondi esattamente NO_REPLY.",
                sent.join(" e ")
            )
        };
        let text = format!(
            "L'agente del lavoro «{}» è tornato (stato: {}), ma {why}. Ha scritto:\n\n{body}\n\nLeggi se il lavoro è stato fatto davvero. Se non è partito o è fallito, rifallo oppure di' a chi l'ha chiesto cosa è andato storto; se è riuscito, mandagli l'esito ora con `jc s`.{tail}",
            j.label, r.status
        );
        if !self.ask(j.clone(), "esito", text) {
            let _ = self.db.lock().unwrap().execute("DELETE FROM bg_notes WHERE job_id = ?1 AND mark IN ('esito_orfano', 'esito_forse_detto')", [j.id]);
            return;
        }
        close_without_wake(&self.db, &[j.id], now);
        note(&self.db, "esito_orfano", &format!("lavoro:{} {}", j.id, j.label));
    }

    /// Il padre non ha letto l'esito dell'agente: la sua risposta all'ultimo risveglio è finita male (`unread_result`). Il
    /// 21-22/11 sono morte così 192 risposte, su «API 400: credit balance is too low» (abbonamenti esauriti dietro
    /// Switchboard): il codice prendeva il risveglio di prima, o dopo dieci minuti chiudeva il lavoro con una riga fatta
    /// dall'ultimo testo dell'agente («✅ …» sopra un passo intermedio, «⏸️ … non risulta più al lavoro»), e nessuno ridava
    /// l'esito al padre. Sei conversazioni Discord sono rimaste ferme. Ora, in quest'ordine:
    /// - fermata da una persona (uno «stopped» senza la promessa di ripresa) o più vecchia di `CAP_MS`: il ripiego di sempre;
    /// - il padre ha scritto in chat mentre rispondeva, o nel turno ripreso da Topics: l'esito è arrivato, si chiude;
    /// - un avanzamento vero dell'agente (turno completato con «⏳»): si segue, come con una risposta letta;
    /// - Topics promette di riprenderla (riavvio, limite che si libera): si aspetta finché il padre non chiude bene un turno;
    /// - quota ferma: si aspetta, il giro morirebbe nello stesso muro;
    /// - altrimenti il padre ha un giro col testo dell'agente (`hand_over_orphan`).
    ///
    /// `true` = gestito qui.
    fn parent_cut(self: &Arc<Self>, j: &Job, w: &Wake, r: &AgentResult, now: i64) -> bool {
        let Some(b) = &w.broken else { return false };
        let promised = resumes_by_itself(b);
        if (b.end == "stopped" && !promised) || now - w.at >= CAP_MS {
            return false;
        }
        let window = (w.at, b.resumed.unwrap_or(b.at).max(b.at) + 10_000);
        // Con più agenti nello stesso risveglio un invio può parlare di uno solo: chiude il lavoro solo se il padre ha poi
        // chiuso bene la risposta ripresa, che li aveva tutti davanti. Altrimenti il giro gli dice cosa ha già mandato
        // (verifica della cura, 22/11: il `jc s` su A chiudeva anche B, che restava senza esito)
        let said = sent_texts(&self.db, j, w.at, window);
        if !said.is_empty() && (w.refs.len() == 1 || b.resumed.is_some()) {
            close(&self.db, &[j.id], Some(&w.id));
            note(&self.db, "esito_detto_dal_padre", &format!("lavoro:{} {}", j.id, j.label));
            return true;
        }
        if r.status == "completed" && r.text.trim_start().starts_with('⏳') {
            follow_on(&self.db, &[j], w);
            return true;
        }
        let waits = |mark: &str| {
            if !has_note(&self.db, j.id, mark) {
                add_note(&self.db, j.id, mark);
                note(&self.db, mark, &format!("lavoro:{} {}", j.id, j.label));
            }
            true
        };
        // una promessa ritirata (cartello di resa) non si aspetta più: senza, l'esito restava fermo fino a `CAP_MS`.
        // Né il solo «cut-by-restart» passato `RESUME_GRACE_MS`: senza cartello Topics non lo riprende quasi mai
        if promised && b.resumed.is_none() && !b.abandoned {
            if !bare_restart_cut(b) || now - b.at.max(w.at) < RESUME_GRACE_MS {
                return waits("esito_attende_topics");
            }
            if !has_note(&self.db, j.id, "esito_ripresa_mancata") {
                add_note(&self.db, j.id, "esito_ripresa_mancata");
                note(&self.db, "esito_ripresa_mancata", &format!("lavoro:{} {}", j.id, j.label));
            }
        }
        if crate::quota::active(&self.db, crate::quota::path_of(j.meta.walled), now).is_some() {
            return waits("esito_attende_quota");
        }
        let why = format!("la tua risposta al suo esito si è interrotta ({}), quindi non l'hai letto", crate::tick::fit(&b.text, 200));
        self.hand_over_orphan(j, r, &why, &said, now);
        true
    }

    /// Dopo il giro dell'esito orfano: se in chat non è arrivato niente (l'agente ha risposto NO_REPLY, o il giro è caduto),
    /// la riga porta l'esito dell'agente (`outcome_line`): ✅ se dice che il lavoro è riuscito, ⚠️ se dice che non è partito o
    /// è fallito. Mai «finito» nudo, e mai un ⚠️ «nessuno ha ripreso il lavoro» sopra un esito buono: il 16/11 (lavoro 742,
    /// thread di Acme) il proprietario ha aspettato tre ore e ha dovuto scrivere «?» per avere una ricerca già pronta.
    /// Solo dove chi ha chiesto aspetta (`speaks_for`).
    pub(crate) fn orphan_fallback(&self, j: &Job) {
        if !has_note(&self.db, j.id, "esito_orfano") || !speaks_for(j) || has_note(&self.db, j.id, "esito_orfano_detto") {
            return;
        }
        add_note(&self.db, j.id, "esito_orfano_detto");
        let told: Option<String> = self.db.lock().unwrap().query_row("SELECT result FROM bg_jobs WHERE id = ?1", [j.id], |r| r.get::<_, Option<String>>(0)).ok().flatten();
        let text = match told.filter(|t| !t.is_empty()) {
            Some(t) if has_note(&self.db, j.id, "esito_incompleto") => format!("⚠️ {}: l'agente si è fermato prima di finire. L'ultima cosa che ha detto: {t}", j.label),
            Some(t) => outcome_line(j, Some(t)),
            None => no_outcome_line(j),
        };
        self.outbox.enqueue_once(Message { channel: &j.channel, chat: &j.chat, thread: j.thread.as_deref(), text: &text, origin: &format!("bg:{}:esito", j.id), media: None });
    }

    /// La riga per un lavoro finito senza un risveglio consegnabile. Di un agente si dice l'ultima cosa che ha scritto: l'esito
    /// di un risveglio la cui risposta è andata male, se c'è; sennò, per quello seguito dopo un avanzamento, che non risulta
    /// più al lavoro e l'avanzamento stesso. Mai «finito» nudo per lui: non ha detto di aver finito.
    /// `reply` = l'ultima risposta del sottoagente letta dalla sua chat di Topics (`Probe::agent_reply`).
    fn last_word(&self, j: &Job, wakes: &[Wake], reply: Option<&str>) -> String {
        let told = wakes_of(wakes, j).filter_map(|(_, w)| w.result_of(&j.reference)).filter(|r| !r.progress()).filter_map(|r| outcome_text(&r.text)).last();
        if told.is_some() {
            return outcome_line(j, told);
        }
        // un agente chiuso perché fermo (`tick::close_stale`) non ha finito: mai un ✅ sul suo ultimo passo
        if stale_step(&self.db, j).is_some() {
            return stale_pause_line(&self.db, j);
        }
        if let Some(r) = reply.and_then(outcome_text) {
            return outcome_line(j, Some(r));
        }
        if j.kind != "agent" {
            return outcome_line(j, None);
        }
        if !has_note(&self.db, j.id, "avanzamento") {
            return no_outcome_line(j);
        }
        let progress: Option<String> = self.db.lock().unwrap().query_row("SELECT result FROM bg_jobs WHERE id = ?1", [j.id], |r| r.get::<_, Option<String>>(0)).ok().flatten();
        let head = format!("⏸️ {}: l'agente non risulta più al lavoro e non ha mandato l'esito", j.label);
        // un turno chiuso male (stato «failed», 13/11 lavoro 383) può non avere testo: si dice lo stesso, senza «finito»
        match progress.as_deref().map(|p| p.trim_start().trim_start_matches(['⏳', '\u{fe0f}', ' '])).and_then(outcome_text) {
            Some(p) => format!("{head}. L'ultima cosa che ha detto: {p}"),
            None => format!("{head}."),
        }
    }

    /// Nessun risveglio: dopo dieci minuti Topics non ne manderà. Se il lavoro è finito mentre il turno era ancora in corso,
    /// il turno l'ha visto; se è finito dopo, chi ha scritto non sa che è finito e glielo si dice.
    /// Il ripiego di `without_wake` partirebbe adesso: passato il silenzio (subito per un agente chiuso perché fermo, che
    /// un risveglio non l'avrà mai) e senza un agente che può ancora ricomparire.
    fn fallback_due(&self, j: &Job, now: i64, since: i64) -> bool {
        (now - since >= SILENCE_MS || has_note(&self.db, j.id, STALE)) && !awaiting_return(&self.db, j, now)
    }

    /// An owner's agent finished with a readable outcome but its parent was never woken (Topics down, job lost and found
    /// again: 05/12, job 2258). The parent gets a round with the agent's text, like `hand_over_orphan`, and the job is
    /// marked `esito_orfano` so a silent round still ends with the outcome line. `false` = no round (not an agent, no
    /// outcome, closed as stale, or quota down): the caller keeps the old line.
    fn hand_over_unwoken(self: &Arc<Self>, j: &Job, wakes: &[Wake], reply: Option<&str>) -> bool {
        if j.kind != "agent" || stale_step(&self.db, j).is_some() {
            return false;
        }
        // a wake that carried this job did reach the parent: its reply went wrong or a person stopped it on purpose
        // (`a_parent_reply_that_topics_promises_to_resume_is_waited_for_without_a_round`), and a round would override that
        if wakes_of(wakes, j).any(|(_, w)| w.result_of(&j.reference).is_some()) {
            return false;
        }
        let Some(told) = reply.and_then(outcome_text) else { return false };
        {
            let c = self.db.lock().unwrap();
            let _ = c.execute("UPDATE bg_jobs SET result = ?2 WHERE id = ?1", rusqlite::params![j.id, told]);
        }
        add_note(&self.db, j.id, "esito_orfano");
        let body = crate::tick::fit(&crate::tick::mask_secrets(told.trim()), 1500);
        let text = format!(
            "Il lavoro «{}» che avevi lanciato si è chiuso senza che tu venissi svegliato, e l'agente ha scritto:\n\n{body}\n\nDai l'esito a chi l'ha chiesto in questa chat, ora, con `jc s`. Se resta un passo che puoi fare tu (lanciare un revisore, consegnare un file), fallo ora invece di chiederlo a lui. L'ha chiesto il proprietario: NO_REPLY qui non è ammesso, chi ha chiesto aspetta una parola.",
            j.label
        );
        if !self.ask(j.clone(), "esito", text) {
            let _ = self.db.lock().unwrap().execute("DELETE FROM bg_notes WHERE job_id = ?1 AND mark = 'esito_orfano'", [j.id]);
            return false;
        }
        true
    }

    /// `reply` = l'ultima risposta del sottoagente letta dalla sua chat (vedi `bg_wakes`), se c'è.
    fn without_wake(self: &Arc<Self>, j: &Job, now: i64, since: i64, wakes: &[Wake], reply: Option<String>) {
        // un agente dato per finito solo perché mancava dall'elenco non ha detto di aver finito: finché può ricomparire
        // (`lost_recent`) non gli si dà un «finito» e non si chiude. Se finisce davvero arriva il suo risveglio; se non
        // ricompare più, passato il tetto vale la regola di sempre
        if !self.fallback_due(j, now, since) {
            return;
        }
        let before_turn_end = matches!((j.ended, j.registered), (Some(e), Some(r)) if e <= r);
        // un agente chiuso perché fermo non ha finito: se l'ha chiesto il proprietario, il giro va a chi l'aveva lanciato,
        // che lo riprende (send_to_agent o spawn_agent con `retry_of`) o dice cosa è successo. Il lavoro si chiude qui, subito:
        // un `send_to_agent` sullo stesso agente lo registra come lavoro nuovo solo se la riga vecchia è chiusa. Se il giro non
        // può partire (quota) resta la riga ⏸️ sotto, mai un ✅; di notte nei gruppi non si arriva qui (`waits_for_day`)
        if !before_turn_end && j.state == "ended" && j.meta.owner && let Some((step, hours)) = stale_step(&self.db, j) {
            let prompt = crate::tick::stale_prompt(&self.db, j, &step, hours);
            // il giro lavora su una copia già «closed» (com'è subito dopo): `chain` tiene da parte gli incarichi in più dati a
            // un agente la cui riga non è chiusa, ed è proprio il `send_to_agent` del padre che qui va registrato
            let closed = Job { state: "closed".into(), ..j.clone() };
            if self.ask(closed, crate::tick::STALE_ROUND, prompt) {
                crate::tick::set_stale_asked(&self.db, j);
                close_without_wake(&self.db, &[j.id], now);
                return;
            }
        }
        // un lavoro fallito ha già avuto il suo ❌ (o il giro in più): un «finito» accanto direbbe il contrario
        if !before_turn_end && j.state == "ended" {
            if j.speaks() {
                // Card 5e7af567: the agent's last text was written for the parent («I did not launch the reviewer: you launch
                // it»), not for the person. Pasted in chat it hands them a step meant for the agent and nobody takes it. The
                // parent gets a round with that text instead; if it says nothing in chat, `orphan_fallback` sends the outcome
                // line, so the chat never stays mute. Quota down: the old line below.
                if self.hand_over_unwoken(j, wakes, reply.as_deref()) {
                    close_without_wake(&self.db, &[j.id], now);
                    return;
                }
                self.outbox.enqueue(Message { channel: &j.channel, chat: &j.chat, thread: j.thread.as_deref(), text: &self.last_word(j, wakes, reply.as_deref()), origin: &format!("bg:{}:esito", j.id), media: None });
                add_note(&self.db, j.id, "esito");
            } else {
                let done = match (stale_step(&self.db, j), reply.as_deref().and_then(outcome_text)) {
                    (Some((step, hours)), _) => format!("non fa un passo nuovo da {hours} ore e l'ho chiuso; il suo ultimo passo: «{step}»"),
                    (None, Some(r)) => format!("si è chiuso e ha scritto: «{r}»"),
                    (None, None) if j.kind == "agent" => "si è chiuso senza che io ne legga l'esito".into(),
                    (None, None) => "è finito".into(),
                };
                let text = format!("Il lavoro «{}» che avevi lanciato {done}. Se chi ha scritto deve saperlo, mandagli l'esito ora con `jc s`; altrimenti rispondi esattamente NO_REPLY.", j.label);
                // quota ferma: il giro non parte e il lavoro resta da consegnare, il tick lo ripropone a blocco finito.
                // Chiuso qui, nessuno lo riproponeva (oltre `CAP_MS` con la riserva ferma fino al mattino)
                if !self.ask(j.clone(), "esito", text) {
                    return;
                }
            }
        }
        close_without_wake(&self.db, &[j.id], now);
    }
}
