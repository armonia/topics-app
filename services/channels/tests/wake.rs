// T7: l'esito del risveglio nel canale d'origine. Tutto passa da TurnQueue::bg_tick, la stessa funzione che il servizio
// chiama ogni 30 secondi; Topics è un Probe finto che risponde con righe di messaggi dai nomi di campo veri (process-exit,
// subagent-result, parentId, endReason). I giri in più girano per il motore vero della coda (un `sh -c`) che può chiamare
// il binario (`s`) contro lo stesso channels.sqlite. Mai testi veri né nomi di persone.
mod common;
use common::device_in_rome;
use chrono::{TimeZone, Utc};
use jarvis_channels::bg::{self, NewJob};
use jarvis_channels::cron::Deliver;
use jarvis_channels::launch::Probe;
use jarvis_channels::outbox::Outbox;
use jarvis_channels::rules::Rules;
use jarvis_channels::store::{self, Db};
use jarvis_channels::turn::{Meta, TurnConfig, TurnQueue};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

const BIN: &str = env!("CARGO_BIN_EXE_jarvis-channels");
const MIN: i64 = 60_000;
const DAY: i64 = 86_400_000;

/// Le 11:00 di Roma, di giorno.
fn day() -> i64 {
    device_in_rome(); // gli orari di questo file sono scritti a Roma
    Utc.with_ymd_and_hms(2026, 11, 4, 10, 0, 0).unwrap().timestamp_millis()
}

fn utc(h: u32, m: u32) -> i64 {
    Utc.with_ymd_and_hms(2026, 11, 4, h, m, 0).unwrap().timestamp_millis()
}

fn iso(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms).unwrap().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

struct FakeProbe {
    scripts: Mutex<Value>,
    live: Mutex<Value>,
    messages: Mutex<Result<Value, String>>,
    /// Ciò che un comando ha stampato (`/api/scripts/<id>/output`), uguale per tutti.
    output: Mutex<Result<String, String>>,
    /// L'ultima risposta di un sottoagente dalla sua chat (`Probe::agent_reply`), uguale per tutti.
    reply: Mutex<Result<Option<String>, String>>,
    /// L'ora dell'ultimo messaggio di un sottoagente (`Probe::agent_last_activity`), uguale per tutti.
    activity: Mutex<Result<Option<i64>, String>>,
    calls: Mutex<Vec<String>>,
}

impl FakeProbe {
    fn new() -> Arc<FakeProbe> {
        Arc::new(FakeProbe {
            scripts: Mutex::new(json!({"scripts": []})),
            live: Mutex::new(json!({"rows": []})),
            messages: Mutex::new(Ok(json!({"messages": []}))),
            output: Mutex::new(Err("output non leggibile".into())),
            reply: Mutex::new(Err("risposta non leggibile".into())),
            activity: Mutex::new(Err("attività non leggibile".into())),
            calls: Mutex::default(),
        })
    }
    fn calls(&self, what: &str) -> usize {
        self.calls.lock().unwrap().iter().filter(|c| c.starts_with(what)).count()
    }
}

impl Probe for FakeProbe {
    fn topic_for(&self, _: &str) -> Option<String> {
        Some("T1".into())
    }
    fn scripts(&self) -> Result<Value, String> {
        self.calls.lock().unwrap().push("scripts".into());
        Ok(self.scripts.lock().unwrap().clone())
    }
    fn live_work(&self, topic: &str) -> Result<Value, String> {
        self.calls.lock().unwrap().push(format!("live-work {topic}"));
        Ok(self.live.lock().unwrap().clone())
    }
    fn messages(&self, topic: &str) -> Result<Value, String> {
        self.calls.lock().unwrap().push(format!("messages {topic}"));
        // come il server: solo gli ultimi `MESSAGES_LIMIT` messaggi, dal più vecchio
        self.messages.lock().unwrap().clone().map(|mut v| {
            if let Some(rows) = v["messages"].as_array_mut() {
                let extra = rows.len().saturating_sub(jarvis_channels::launch::MESSAGES_LIMIT);
                rows.drain(..extra);
            }
            v
        })
    }
    fn script_output(&self, _: &str) -> Result<String, String> {
        self.output.lock().unwrap().clone()
    }
    fn agent_reply(&self, agent: &str) -> Result<Option<String>, String> {
        self.calls.lock().unwrap().push(format!("agent-reply {agent}"));
        self.reply.lock().unwrap().clone()
    }
    fn agent_last_activity(&self, agent: &str) -> Result<Option<i64>, String> {
        self.calls.lock().unwrap().push(format!("activity {agent}"));
        self.activity.lock().unwrap().clone()
    }
}

/// Una riga di /api/scripts coi nomi di campo veri.
fn script(id: &str, status: &str, exit: Option<i64>, started: i64) -> Value {
    json!({"processId": id, "scriptName": "x", "command": "comando interno", "projectPath": "/x", "status": status, "pid": 1,
        "startedAt": iso(started), "completedAt": if status == "running" { Value::Null } else { json!(iso(started + 5 * MIN)) },
        "exitCode": exit, "source": "agent", "topicId": "T1", "ports": []})
}

/// La riga `user` con cui Topics sveglia l'agente per un comando finito.
fn wake_exit(id: &str, process: &str, at: i64) -> Value {
    json!({"id": id, "role": "user", "content": "(testo interno del risveglio)", "timestamp": iso(at),
        "blocks": [{"kind": "process-exit", "processId": process, "exitCode": 0, "label": "x"}]})
}

/// Il risveglio per uno o più agenti finiti.
fn wake_agents(id: &str, agents: &[&str], at: i64) -> Value {
    let results: Vec<Value> = agents.iter().map(|a| json!({"agentId": a, "status": "completed"})).collect();
    json!({"id": id, "role": "user", "content": "(testo interno del risveglio)", "timestamp": iso(at), "blocks": [{"kind": "subagent-result", "results": results}]})
}

/// La risposta al risveglio: `end` None = ancora in volo (nessun endReason).
fn answer(id: &str, parent: &str, end: Option<&str>, text: &str, at: i64) -> Value {
    let mut m = json!({"id": id, "role": "assistant", "parentId": parent, "content": text, "timestamp": iso(at), "latencyMs": 20_000});
    if let Some(e) = end {
        m["endReason"] = json!(e);
    }
    m
}

/// A `run_command` call as Topics serves it in `GET /api/topics/<id>/messages` (shape read from a live topic): name
/// `run_command`, a shell detail with the text in `detail.output` (shared/tool-detail.ts), and no `toolCall.result`,
/// because `leanToolCall` (shared/lean-tool-call.ts) drops it when `detail` carries the same string. `retry_of` is in the
/// args only.
fn run_command_block(process: &str, retry_of: Option<&str>) -> Value {
    let mut args = json!({"command": "rsync -a dir/ host:dir/", "description": "copy"});
    if let Some(r) = retry_of {
        args["retry_of"] = json!(r);
    }
    let result = format!("started · processId={process} · pid=4242 · this topic gets a message with the outcome when it ends, so you can end your turn");
    json!({"kind": "tool", "toolCall": {"id": format!("tc-{process}"), "name": "run_command", "args": args, "status": "success", "contentOffset": 0,
        "startedAt": 1, "endedAt": 2, "inputStreaming": false,
        "detail": {"type": "shell", "command": "rsync -a dir/ host:dir/", "description": "copy", "output": result}}})
}

/// La chiamata di `run_command` con cui l'agente rilancia il lavoro `retry_of`: una riga dell'assistente col blocco dello
/// strumento come lo serve Topics. Non risponde a nessun risveglio. È l'unico legame fra un rilancio e il guasto che
/// rimedia (08/11, quarto giro): senza `retry_of` un lavoro è il primo tentativo di una catena sua.
fn relaunch_call(process: &str, retry_of: &str, at: i64) -> Value {
    json!({"id": format!("call-{process}"), "role": "assistant", "parentId": format!("call-of-{process}"), "content": "", "timestamp": iso(at),
        "blocks": [run_command_block(process, Some(retry_of))]})
}

/// La risposta a un risveglio con le chiamate fatte rispondendo (blocchi `tool`) e poi il testo finale.
fn answer_with_calls(id: &str, parent: &str, calls: Vec<Value>, text: &str, at: i64) -> Value {
    let mut a = answer(id, parent, Some("done"), text, at);
    let mut blocks = calls;
    blocks.push(json!({"kind": "text", "text": text}));
    a["blocks"] = json!(blocks);
    a
}

fn owner_dm() -> Meta {
    Meta { agent: "main".into(), owner: true, ..Default::default() }
}

/// Il gruppo di un ospite: murato, a invio esplicito, non del proprietario.
fn guest_group() -> Meta {
    Meta { agent: "main".into(), owner: false, walled: true, explicit_send_only: true, ..Default::default() }
}

struct Harness {
    db: Db,
    queue: Arc<TurnQueue>,
    probe: Arc<FakeProbe>,
    dir: PathBuf,
}

impl Harness {
    fn new(name: &str, engine: &str) -> Harness {
    device_in_rome(); // gli orari di questo file sono scritti a Roma
        let dir = std::env::temp_dir().join(format!("jc-wake-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
        let script = format!(
            "export JARVIS_CHANNELS_HOME='{d}' BIN='{b}'; f=$(mktemp '{d}'/in.XXXXXX); cat > \"$f\"; n=0; while ! (set -C; cat \"$f\" > '{d}'/call.$n) 2>/dev/null; do n=$((n+1)); done; {engine}",
            d = dir.display(),
            b = BIN
        );
        let outbox = Arc::new(Outbox::new(db.clone(), HashMap::new(), None));
        let queue = TurnQueue::new(db.clone(), outbox, TurnConfig { cmd: vec!["/bin/sh".into(), "-c".into(), script], max_seconds: 20 }, Rules::default());
        let probe = FakeProbe::new();
        queue.set_probe(probe.clone());
        Harness { db, queue, probe, dir }
    }

    /// Un lavoro del turno 1 di quella chat, partito a `day()` e registrato (fine turno) un minuto dopo: ciò che finisce
    /// più tardi è finito dopo il turno che l'ha lanciato.
    fn job(&self, chat: &str, chat_type: &str, meta: &Meta, kind: &str, reference: &str, label: &str) -> i64 {
        let turn_id = {
            let c = self.db.lock().unwrap();
            c.execute(
                "INSERT INTO turns (key, channel, chat, thread, chat_type, text, status, created, meta) VALUES (?1, 'whatsapp', ?2, NULL, ?3, '', 'done', ?4, ?5)",
                (format!("whatsapp:{chat}"), chat, chat_type, store::now_ms(), serde_json::to_string(meta).unwrap()),
            )
            .unwrap();
            c.last_insert_rowid()
        };
        let id = bg::register(
            &self.db,
            &NewJob {
                turn_id,
                key: &format!("whatsapp:{chat}"),
                channel: "whatsapp",
                chat,
                thread: Some("th1"),
                chat_type,
                topic_id: "T1",
                kind,
                reference,
                label,
                eta_min: None,
                meta: &serde_json::to_string(meta).unwrap(),
                wakes: true,
                started: day(),
            },
        )
        .unwrap();
        self.db.lock().unwrap().execute("UPDATE bg_jobs SET registered = ?2 WHERE id = ?1", (id, day() + MIN)).unwrap();
        id
    }

    fn owner_job(&self, reference: &str, label: &str) -> i64 {
        self.job("1", "dm", &owner_dm(), "command", reference, label)
    }

    fn set_messages(&self, rows: Vec<Value>) {
        *self.probe.messages.lock().unwrap() = Ok(json!({ "messages": rows }));
    }

    async fn tick(&self, now: i64) {
        self.queue.bg_tick(now).await;
        self.queue.idle().await;
    }

    /// Le righe del tick in coda: (origine, chat, thread, testo).
    fn lines(&self) -> Vec<(String, String, Option<String>, String)> {
        let c = self.db.lock().unwrap();
        let mut q = c.prepare("SELECT origin, chat, thread, text FROM outbox WHERE origin LIKE 'bg:%' ORDER BY id").unwrap();
        q.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).unwrap().map(Result::unwrap).collect()
    }

    fn texts(&self) -> Vec<String> {
        self.lines().into_iter().map(|l| l.3).collect()
    }

    fn all_outbox_text(&self) -> String {
        let c = self.db.lock().unwrap();
        let mut q = c.prepare("SELECT origin || ' ' || text FROM outbox").unwrap();
        q.query_map([], |r| r.get::<_, String>(0)).unwrap().map(Result::unwrap).collect::<Vec<_>>().join("\n")
    }

    fn state(&self, id: i64) -> (String, Option<String>) {
        self.db.lock().unwrap().query_row("SELECT state, wake_msg FROM bg_jobs WHERE id = ?1", [id], |r| Ok((r.get(0)?, r.get(1)?))).unwrap()
    }

    /// L'agente ha scritto con `jc s` (da un turno qualunque) alle `at`.
    fn agent_sent(&self, turn: i64, chat: &str, thread: &str, at: i64) {
        self.db
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO outbox (channel, chat, thread, text, origin, status, next_at, created) VALUES ('whatsapp', ?1, ?2, 'testo dell agente', ?3, 'sent', ?4, ?4)",
                (chat, thread, format!("invio:{turn}"), at),
            )
            .unwrap();
    }

    fn calls(&self) -> Vec<String> {
        let mut n = 0;
        let mut out = vec![];
        while let Ok(s) = std::fs::read_to_string(self.dir.join(format!("call.{n}"))) {
            out.push(s);
            n += 1;
        }
        out
    }

    fn logged(&self, what: &str) -> i64 {
        self.db.lock().unwrap().query_row("SELECT COUNT(*) FROM log WHERE what = ?1", [what], |r| r.get(0)).unwrap()
    }

    fn done(self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// Un comando finito (fine alle day()+5) e il suo risveglio alle day()+6, con la risposta `text`.
fn finished_with_wake(h: &Harness, process: &str, text: &str) {
    h.probe.scripts.lock().unwrap().as_object_mut().unwrap().insert("scripts".into(), json!([script(process, "done", Some(0), day())]));
    h.set_messages(vec![wake_exit("w1", process, day() + 6 * MIN), answer("a1", "w1", Some("done"), text, day() + 6 * MIN)]);
}

#[tokio::test]
async fn a_wake_in_the_owner_chat_sends_the_reply_text_once_with_the_right_thread() {
    let h = Harness::new("dm", "printf mai");
    let id = h.owner_job("p1", "build sito");
    finished_with_wake(&h, "p1", "Il sito è online, controlli verdi.");
    h.tick(day() + 7 * MIN).await;
    assert_eq!(h.lines(), [(format!("bg:{id}:esito"), "1".to_string(), Some("th1".to_string()), "Il sito è online, controlli verdi.".to_string())]);
    assert_eq!(h.state(id), ("closed".into(), Some("w1".into())));
    // tick doppio: niente doppione, e il risveglio consumato non si rilegge
    let reads = h.probe.calls("messages");
    h.tick(day() + 7 * MIN).await;
    h.tick(day() + 8 * MIN).await;
    assert_eq!(h.lines().len(), 1);
    assert_eq!(h.probe.calls("messages"), reads, "un lavoro chiuso non fa leggere i messaggi");
    assert!(h.calls().is_empty(), "nessun giro in più nel privato del proprietario");
    h.done();
}

#[tokio::test]
async fn the_reply_text_is_what_follows_the_last_tool_not_the_narration_before_it() {
    let h = Harness::new("blocks", "printf mai");
    let id = h.owner_job("p1", "build sito");
    h.probe.scripts.lock().unwrap().as_object_mut().unwrap().insert("scripts".into(), json!([script("p1", "done", Some(0), day())]));
    let mut a = answer("a1", "w1", Some("done"), "", day() + 6 * MIN);
    a["blocks"] = json!([{"kind": "text", "text": "Controllo i risultati. "}, {"kind": "tool", "toolCall": {"name": "x"}}, {"kind": "text", "text": "Tutto passato."}]);
    h.set_messages(vec![wake_exit("w1", "p1", day() + 6 * MIN), a]);
    h.tick(day() + 7 * MIN).await;
    assert_eq!(h.texts(), ["Tutto passato."]);
    assert_eq!(h.state(id).0, "closed");
    h.done();
}

#[tokio::test]
async fn nothing_goes_out_when_the_agent_already_wrote_after_the_wake_even_from_another_turn() {
    let h = Harness::new("wrote", "printf mai");
    let id = h.owner_job("p1", "build sito");
    finished_with_wake(&h, "p1", "Resoconto che ripeterebbe quanto già detto.");
    // un jc s del turno di risveglio (numero diverso da quello che ha lanciato il lavoro), subito dopo il risveglio
    h.agent_sent(9999, "1", "th1", day() + 6 * MIN + 5_000);
    h.tick(day() + 7 * MIN).await;
    assert!(h.lines().is_empty(), "{:?}", h.lines());
    assert_eq!(h.state(id).0, "closed", "il lavoro è chiuso comunque");
    h.done();
}

#[tokio::test]
async fn a_send_before_the_wake_or_in_another_chat_does_not_count_as_the_outcome() {
    let h = Harness::new("wrote-else", "printf mai");
    h.owner_job("p1", "build sito");
    finished_with_wake(&h, "p1", "Esito vero.");
    h.agent_sent(1, "1", "th1", day() + 2 * MIN); // prima del risveglio
    h.agent_sent(2, "2", "th1", day() + 7 * MIN); // altra chat
    h.agent_sent(3, "1", "th2", day() + 7 * MIN); // altro thread
    h.tick(day() + 8 * MIN).await;
    assert_eq!(h.texts(), ["Esito vero."]);
    h.done();
}

#[tokio::test]
async fn an_explicit_send_chat_never_gets_the_reply_text_and_the_agent_gets_one_round() {
    let h = Harness::new("explicit", "\"$BIN\" s 'esito per chi ha scritto'");
    let id = h.job("g", "group", &guest_group(), "command", "p1", "Segreto interno");
    finished_with_wake(&h, "p1", "Testo interno che non deve uscire mai.");
    h.tick(day() + 7 * MIN).await;
    h.tick(day() + 8 * MIN).await;
    let all = h.all_outbox_text();
    assert!(!all.contains("Testo interno") && !all.contains("Segreto interno"), "{all}");
    assert!(all.contains("esito per chi ha scritto"), "l'agente manda lui l'esito: {all}");
    let calls = h.calls();
    assert_eq!(calls.len(), 1, "un giro solo");
    assert!(calls[0].contains("jc s") && calls[0].contains("NO_REPLY"), "{}", calls[0]);
    assert_eq!(h.state(id).0, "closed");
    assert_eq!(h.logged("ospite_senza_risposta"), 0);
    h.done();
}

#[tokio::test]
async fn an_explicit_send_chat_where_the_agent_stays_silent_is_counted_and_no_reply_is_a_choice() {
    let h = Harness::new("explicit-silent", "printf '%s' 'resoconto interno'");
    h.job("g", "group", &guest_group(), "command", "p1", "Segreto interno");
    finished_with_wake(&h, "p1", "Testo interno che non deve uscire mai.");
    h.tick(day() + 7 * MIN).await;
    assert_eq!(h.all_outbox_text(), "");
    assert_eq!((h.calls().len(), h.logged("ospite_senza_risposta")), (1, 1));
    h.done();
    // l'agente che ha risposto NO_REPLY al risveglio ha già scelto: nessun secondo giro
    let h = Harness::new("explicit-noreply", "printf mai");
    h.job("g", "group", &guest_group(), "command", "p1", "Segreto interno");
    finished_with_wake(&h, "p1", "NO_REPLY");
    h.tick(day() + 7 * MIN).await;
    assert_eq!((h.calls().len(), h.logged("ospite_senza_risposta"), h.logged("testo_finale_privato")), (0, 0, 1));
    assert_eq!(h.all_outbox_text(), "");
    h.done();
}

#[tokio::test]
async fn the_owner_in_a_group_with_explicit_send_gets_no_text_either() {
    let h = Harness::new("owner-explicit", "printf NO_REPLY");
    let meta = Meta { agent: "main".into(), owner: true, explicit_send_only: true, ..Default::default() };
    h.job("77", "group", &meta, "command", "p1", "Segreto interno");
    finished_with_wake(&h, "p1", "Testo interno che non deve uscire mai.");
    h.tick(day() + 7 * MIN).await;
    assert_eq!(h.all_outbox_text(), "");
    assert_eq!(h.calls().len(), 1);
    h.done();
}

/// 16/11, thread di Marta: il turno ha scritto l'esito («Per me è chiuso…») mentre il comando finiva, e 21 s dopo partiva
/// anche «✅ il lavoro lanciato: finito». Un «ci lavoro» invece non è un esito: lì la riga resta.
#[tokio::test]
async fn an_outcome_written_while_the_job_ran_needs_no_template_line() {
    for (name, said, line) in [("chiuso", "Fatto: inviti partiti. Per me è chiuso: se ti va bene, chiudo il thread.", 0), ("ci-lavoro", "Ci lavoro, ti scrivo qui l'esito.", 1)] {
        let h = Harness::new(name, "printf mai");
        let id = h.owner_job("p1", "build sito");
        h.db.lock().unwrap().execute(
            "INSERT INTO outbox (channel, chat, thread, text, origin, status, next_at, created) VALUES ('whatsapp', '1', 'th1', ?1, 'invio:1', 'sent', ?2, ?2)",
            (said, day() + 4 * MIN),
        ).unwrap();
        finished_with_wake(&h, "p1", "NO_REPLY");
        h.tick(day() + 7 * MIN).await;
        assert_eq!(h.texts().len(), line, "{name}");
        assert_eq!(h.state(id).0, "closed", "{name}");
        h.done();
    }
}

/// 11/11: un lavoro del proprietario finito bene, e l'agente svegliato risponde NO_REPLY (o niente, o narra) senza aver
/// scritto altro: prima si chiudeva in silenzio e il proprietario non sapeva mai che era finito (12 lavori in una settimana).
/// Ora parte la riga a modello, una volta sola.
#[tokio::test]
async fn silent_or_narrated_replies_to_a_finished_owner_job_send_the_template_line_once() {
    for (name, text) in [("noreply", "NO_REPLY"), ("empty", ""), ("narration", "Now let me check this")] {
        let h = Harness::new(name, "printf mai");
        let id = h.owner_job("p1", "build sito");
        finished_with_wake(&h, "p1", text);
        h.tick(day() + 7 * MIN).await;
        assert_eq!(h.texts(), ["✅ build sito: finito"], "{name}");
        assert_eq!(h.state(id).0, "closed", "{name}");
        h.tick(day() + 9 * MIN).await;
        assert_eq!(h.texts().len(), 1, "{name}: una volta sola");
        assert_eq!(h.logged("esito_ripiego"), 1, "{name}");
        h.done();
    }
}

/// Il ripiego non parte quando la catena continua o l'agente ha già parlato: un altro lavoro dello stesso turno ancora in
/// corso (avrà il suo esito), un `jc s` nella stessa chat dopo la fine, un lavoro dell'ospite (NO_REPLY resta una scelta).
#[tokio::test]
async fn the_template_line_waits_for_the_rest_of_the_chain_and_stays_out_when_the_agent_already_spoke() {
    // un fratello dello stesso turno ancora in corso
    let h = Harness::new("sibling", "printf mai");
    let id = h.owner_job("p1", "build sito");
    let turn: i64 = h.db.lock().unwrap().query_row("SELECT turn_id FROM bg_jobs WHERE id = ?1", [id], |r| r.get(0)).unwrap();
    h.db.lock().unwrap().execute(
        "INSERT INTO bg_jobs (turn_id, key, channel, chat, thread, chat_type, topic_id, kind, ref, label, meta, started, registered) SELECT turn_id, key, channel, chat, thread, chat_type, topic_id, 'agent', 'ag9', 'fratello', meta, started, registered FROM bg_jobs WHERE id = ?1",
        [id],
    ).unwrap();
    assert!(turn > 0);
    *h.probe.live.lock().unwrap() = json!({"rows": [{"kind": "agent", "id": "ag9", "name": "fratello", "state": "running", "startedAt": day()}]});
    finished_with_wake(&h, "p1", "NO_REPLY");
    h.tick(day() + 7 * MIN).await;
    // il fratello ha la sua riga di partenza; del lavoro finito niente, finché il fratello corre
    assert!(h.texts().iter().all(|t| !t.contains("build sito")), "{:?}", h.texts());
    h.done();
    // l'agente ha già scritto l'esito con jc s dopo la fine del lavoro
    let h = Harness::new("spoke", "printf mai");
    h.owner_job("p1", "build sito");
    h.agent_sent(1, "1", "th1", day() + 5 * MIN + 30_000);
    finished_with_wake(&h, "p1", "NO_REPLY");
    h.tick(day() + 7 * MIN).await;
    assert!(h.texts().is_empty(), "{:?}", h.texts());
    h.done();
    // il lavoro di un ospite
    let h = Harness::new("guest-silent", "printf mai");
    let meta = Meta { agent: "main".into(), owner: false, ..Default::default() };
    h.job("g", "group", &meta, "command", "p1", "lavoro dell'ospite");
    finished_with_wake(&h, "p1", "NO_REPLY");
    h.tick(day() + 7 * MIN).await;
    assert!(h.texts().is_empty(), "{:?}", h.texts());
    h.done();
}

#[tokio::test]
async fn one_wake_closing_two_agents_delivers_once_and_closes_both_jobs() {
    let h = Harness::new("two", "printf mai");
    let a = h.job("1", "dm", &owner_dm(), "agent", "ag1", "ricerca uno");
    let b = h.job("1", "dm", &owner_dm(), "agent", "ag2", "ricerca due");
    *h.probe.live.lock().unwrap() = json!({"rows": [
        {"kind": "agent", "id": "ag1", "name": "ricerca uno", "state": "ended", "startedAt": day(), "endedAt": day() + 4 * MIN},
        {"kind": "agent", "id": "ag2", "name": "ricerca due", "state": "ended", "startedAt": day(), "endedAt": day() + 5 * MIN},
    ]});
    h.set_messages(vec![wake_agents("w1", &["ag1", "ag2"], day() + 6 * MIN), answer("a1", "w1", Some("done"), "Trovato tutto, in due.", day() + 6 * MIN)]);
    h.tick(day() + 7 * MIN).await;
    assert_eq!(h.texts(), ["Trovato tutto, in due."]);
    assert_eq!((h.state(a).0, h.state(b).0), ("closed".to_string(), "closed".to_string()));
    h.done();
}

#[tokio::test]
async fn a_wake_already_delivered_for_one_job_is_not_delivered_again_for_the_second() {
    // il risveglio cita due agenti; il secondo risulta finito solo al giro dopo: il testo è già partito
    let h = Harness::new("watermark", "printf mai");
    let a = h.job("1", "dm", &owner_dm(), "agent", "ag1", "ricerca uno");
    let b = h.job("1", "dm", &owner_dm(), "agent", "ag2", "ricerca due");
    let row = |id: &str, state: &str| json!({"kind": "agent", "id": id, "name": id, "state": state, "startedAt": day(), "endedAt": day() + 4 * MIN});
    *h.probe.live.lock().unwrap() = json!({"rows": [row("ag1", "ended"), row("ag2", "working")]});
    h.set_messages(vec![wake_agents("w1", &["ag1", "ag2"], day() + 6 * MIN), answer("a1", "w1", Some("done"), "Trovato tutto, in due.", day() + 6 * MIN)]);
    h.tick(day() + 7 * MIN).await;
    assert_eq!((h.state(a).0, h.state(b).0), ("closed".to_string(), "running".to_string()));
    *h.probe.live.lock().unwrap() = json!({"rows": [row("ag1", "ended"), row("ag2", "ended")]});
    h.tick(day() + 8 * MIN).await;
    let outcomes = h.lines().into_iter().filter(|l| l.0.ends_with(":esito")).count();
    assert_eq!(outcomes, 1, "la stessa risposta non parte due volte: {:?}", h.texts());
    assert_eq!(h.state(b), ("closed".into(), Some("w1".into())));
    h.done();
}

#[tokio::test]
async fn a_reply_still_in_flight_waits_and_is_delivered_when_it_ends() {
    let h = Harness::new("inflight", "printf mai");
    let id = h.owner_job("p1", "build sito");
    h.probe.scripts.lock().unwrap().as_object_mut().unwrap().insert("scripts".into(), json!([script("p1", "done", Some(0), day())]));
    h.set_messages(vec![wake_exit("w1", "p1", day() + 6 * MIN), answer("a1", "w1", None, "a metà", day() + 6 * MIN)]);
    h.tick(day() + 7 * MIN).await;
    h.tick(day() + 30 * MIN).await;
    assert!(h.lines().is_empty(), "{:?}", h.lines());
    assert_eq!(h.state(id).0, "ended", "né chiuso né dato per perso mentre il figlio lavora");
    h.set_messages(vec![wake_exit("w1", "p1", day() + 6 * MIN), answer("a1", "w1", Some("done"), "Finito davvero.", day() + 6 * MIN)]);
    h.tick(day() + 31 * MIN).await;
    assert_eq!(h.texts(), ["Finito davvero."]);
    h.done();
}

#[tokio::test]
async fn after_a_failure_line_the_agent_reply_still_goes_out() {
    let h = Harness::new("fail-then-reply", "printf mai");
    let id = h.owner_job("p1", "build sito");
    h.probe.scripts.lock().unwrap().as_object_mut().unwrap().insert("scripts".into(), json!([script("p1", "error", Some(3), day())]));
    h.set_messages(vec![]);
    h.tick(day() + 7 * MIN).await;
    assert_eq!(h.texts(), ["❌ build sito: fallito (codice 3)"]);
    h.set_messages(vec![wake_exit("w1", "p1", day() + 6 * MIN), answer("a1", "w1", Some("done"), "Manca un file di configurazione.", day() + 6 * MIN)]);
    h.tick(day() + 8 * MIN).await;
    assert_eq!(h.texts(), ["❌ build sito: fallito (codice 3)", "Manca un file di configurazione."]);
    assert_eq!(h.state(id).0, "closed");
    h.done();
}

#[tokio::test]
async fn a_failure_in_an_explicit_chat_already_asked_does_not_ask_a_second_time_at_the_wake() {
    let h = Harness::new("fail-explicit", "printf mai");
    h.job("g", "group", &guest_group(), "command", "p1", "Segreto interno");
    h.probe.scripts.lock().unwrap().as_object_mut().unwrap().insert("scripts".into(), json!([script("p1", "error", Some(3), day())]));
    h.tick(day() + 7 * MIN).await;
    assert_eq!(h.calls().len(), 1, "il giro del guasto");
    h.set_messages(vec![wake_exit("w1", "p1", day() + 6 * MIN), answer("a1", "w1", Some("done"), "Testo interno.", day() + 6 * MIN)]);
    h.tick(day() + 8 * MIN).await;
    assert_eq!(h.calls().len(), 1, "un solo giro per lavoro");
    assert_eq!(h.all_outbox_text(), "");
    h.done();
}

#[tokio::test]
async fn without_a_wake_after_ten_minutes_a_job_that_ended_after_the_turn_gets_a_neutral_line() {
    let h = Harness::new("nowake", "printf mai");
    let id = h.owner_job("p1", "build sito");
    h.probe.scripts.lock().unwrap().as_object_mut().unwrap().insert("scripts".into(), json!([script("p1", "done", Some(0), day())]));
    h.tick(day() + 9 * MIN).await; // fine alle +5 min: ne passano 4
    assert!(h.lines().is_empty());
    assert_eq!(h.state(id).0, "ended");
    h.tick(day() + 16 * MIN).await;
    assert_eq!(h.texts(), ["✅ build sito: finito"]);
    assert_eq!(h.state(id), ("closed".into(), None));
    h.tick(day() + 20 * MIN).await;
    assert_eq!(h.lines().len(), 1);
    h.done();
}

#[tokio::test]
async fn without_a_wake_a_job_that_ended_before_the_turn_did_closes_in_silence() {
    let h = Harness::new("nowake-before", "printf mai");
    let id = h.owner_job("p1", "build sito");
    // il turno è finito alle +10 min, il comando alle +5: il turno l'ha visto
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET registered = ?2 WHERE id = ?1", (id, day() + 10 * MIN)).unwrap();
    h.probe.scripts.lock().unwrap().as_object_mut().unwrap().insert("scripts".into(), json!([script("p1", "done", Some(0), day())]));
    h.tick(day() + 30 * MIN).await;
    assert!(h.lines().is_empty(), "{:?}", h.lines());
    assert_eq!(h.state(id).0, "closed");
    h.done();
}

#[tokio::test]
async fn a_job_with_wakes_off_closes_without_any_line_and_without_reading_messages() {
    let h = Harness::new("wakes-off", "printf mai");
    let id = h.owner_job("p1", "build sito");
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET wakes = 0 WHERE id = ?1", [id]).unwrap();
    h.probe.scripts.lock().unwrap().as_object_mut().unwrap().insert("scripts".into(), json!([script("p1", "done", Some(0), day())]));
    h.tick(day() + 30 * MIN).await;
    assert!(h.lines().is_empty());
    assert_eq!(h.state(id).0, "closed");
    assert_eq!(h.probe.calls("messages"), 0);
    h.done();
}

#[tokio::test]
async fn without_a_wake_in_an_explicit_chat_the_agent_gets_one_round_and_no_line() {
    let h = Harness::new("nowake-explicit", "printf NO_REPLY");
    h.job("g", "group", &guest_group(), "command", "p1", "Segreto interno");
    h.probe.scripts.lock().unwrap().as_object_mut().unwrap().insert("scripts".into(), json!([script("p1", "done", Some(0), day())]));
    h.tick(day() + 16 * MIN).await;
    assert!(h.lines().is_empty());
    assert_eq!(h.calls().len(), 1);
    assert!(!h.all_outbox_text().contains("Segreto interno"));
    h.done();
}

#[tokio::test]
async fn a_wake_whose_reply_failed_counts_as_no_wake() {
    let h = Harness::new("wake-failed", "printf mai");
    let id = h.owner_job("p1", "build sito");
    h.probe.scripts.lock().unwrap().as_object_mut().unwrap().insert("scripts".into(), json!([script("p1", "done", Some(0), day())]));
    h.set_messages(vec![wake_exit("w1", "p1", day() + 6 * MIN), answer("a1", "w1", Some("error"), "⚠️ guasto", day() + 6 * MIN)]);
    h.tick(day() + 16 * MIN).await;
    assert_eq!(h.texts(), ["✅ build sito: finito"]);
    assert_eq!(h.state(id).0, "closed");
    h.done();
}

#[tokio::test]
async fn unreadable_messages_change_nothing() {
    let h = Harness::new("down", "printf mai");
    let id = h.owner_job("p1", "build sito");
    h.probe.scripts.lock().unwrap().as_object_mut().unwrap().insert("scripts".into(), json!([script("p1", "done", Some(0), day())]));
    *h.probe.messages.lock().unwrap() = Err("Topics non risponde".into());
    h.tick(day() + 40 * MIN).await;
    assert!(h.lines().is_empty());
    assert_eq!(h.state(id).0, "ended");
    h.done();
}

#[tokio::test]
async fn at_night_the_outcome_waits_in_a_group_but_not_in_the_owner_private_chat() {
    let h = Harness::new("night", "printf mai");
    let dm = h.job("1", "dm", &owner_dm(), "command", "p-dm", "deploy");
    let gr = h.job("77", "group", &Meta { agent: "main".into(), owner: true, ..Default::default() }, "command", "p-gr", "migrazione");
    {
        let mut s = h.probe.scripts.lock().unwrap();
        *s = json!({"scripts": [script("p-dm", "done", Some(0), day()), script("p-gr", "done", Some(0), day())]});
    }
    h.set_messages(vec![
        wake_exit("w-dm", "p-dm", day() + 6 * MIN),
        answer("a-dm", "w-dm", Some("done"), "Deploy fatto.", day() + 6 * MIN),
        wake_exit("w-gr", "p-gr", day() + 6 * MIN),
        answer("a-gr", "w-gr", Some("done"), "Migrazione fatta.", day() + 6 * MIN),
    ]);
    h.tick(utc(22, 30)).await; // 23:30 di Roma
    assert_eq!(h.texts(), ["Deploy fatto."], "nel privato subito, nel gruppo no");
    assert_eq!((h.state(dm).0, h.state(gr).0), ("closed".to_string(), "ended".to_string()));
    h.tick(utc(7, 1) + DAY).await; // 08:01
    let mut texts = h.texts();
    texts.sort();
    assert_eq!(texts, ["Deploy fatto.", "Migrazione fatta."]);
    assert_eq!(h.state(gr).0, "closed");
    h.done();
}

#[tokio::test]
async fn what_the_agent_launches_while_answering_the_wake_answers_in_the_same_chat() {
    let h = Harness::new("chain", "printf mai");
    h.owner_job("p1", "build sito");
    let mut inside = script("p2", "running", None, day() + 6 * MIN + 10_000);
    inside["scriptName"] = json!("controllo finale");
    let later = script("p3", "running", None, day() + 30 * MIN);
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [script("p1", "done", Some(0), day()), inside, later]});
    h.set_messages(vec![wake_exit("w1", "p1", day() + 6 * MIN), answer("a1", "w1", Some("done"), "Lancio il controllo finale.", day() + 6 * MIN)]);
    h.tick(day() + 7 * MIN).await;
    let rows: Vec<(String, String, String, Option<String>, String)> = {
        let c = h.db.lock().unwrap();
        let mut q = c.prepare("SELECT ref, chat, channel, thread, state FROM bg_jobs ORDER BY id").unwrap();
        q.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))).unwrap().map(Result::unwrap).collect()
    };
    assert_eq!(rows.iter().map(|r| r.0.as_str()).collect::<Vec<_>>(), ["p1", "p2"], "solo ciò che è partito durante la risposta: {rows:?}");
    assert_eq!((rows[1].1.as_str(), rows[1].2.as_str(), rows[1].3.as_deref(), rows[1].4.as_str()), ("1", "whatsapp", Some("th1"), "running"));
    h.done();
}

/// 08/11, lavoro 26: una copia di siti uscita con 255 «Connection reset by peer» dopo 2h45. Il ❌ è partito, ma l'agente
/// svegliato da Topics ha risposto NO_REPLY e non ha ritentato: l'utente ha dovuto chiedere «come va?» due ore dopo.
#[tokio::test]
async fn a_failed_owner_job_whose_wake_reply_is_no_reply_gets_one_round_to_retry_or_to_say_what_failed() {
    let h = Harness::new("fail-no-reply", "printf mai");
    let id = h.owner_job("p1", "copia dei siti");
    h.probe.scripts.lock().unwrap().as_object_mut().unwrap().insert("scripts".into(), json!([script("p1", "error", Some(255), day())]));
    h.set_messages(vec![]);
    h.tick(day() + 7 * MIN).await;
    assert_eq!(h.texts(), ["❌ copia dei siti: fallito (codice 255)"]);
    assert!(h.calls().is_empty());
    h.set_messages(vec![wake_exit("w1", "p1", day() + 6 * MIN), answer("a1", "w1", Some("done"), "NO_REPLY", day() + 6 * MIN)]);
    h.tick(day() + 8 * MIN).await;
    let calls = h.calls();
    assert_eq!(calls.len(), 1, "un giro in più per chiedere cosa fa: {calls:?}");
    assert!(calls[0].contains("copia dei siti") && calls[0].contains("codice 255"), "{}", calls[0]);
    assert!(calls[0].contains("rilancialo") && calls[0].contains("NO_REPLY qui non è ammesso"), "{}", calls[0]);
    assert!(!calls[0].contains("rispondi esattamente NO_REPLY"), "{}", calls[0]);
    assert_eq!(h.state(id).0, "closed");
    // una volta sola, anche ai tick dopo
    h.tick(day() + 9 * MIN).await;
    h.tick(day() + 40 * MIN).await;
    assert_eq!(h.calls().len(), 1);
    // e se l'agente di nuovo non manda niente, la salute lo conta
    assert_eq!(h.logged("ospite_senza_risposta"), 1);
    h.done();
}

#[tokio::test]
async fn a_failed_owner_job_the_agent_already_wrote_about_gets_no_extra_round_and_a_guest_job_keeps_its_silence() {
    let h = Harness::new("fail-wrote", "printf mai");
    h.owner_job("p1", "copia dei siti");
    h.probe.scripts.lock().unwrap().as_object_mut().unwrap().insert("scripts".into(), json!([script("p1", "error", Some(255), day())]));
    h.set_messages(vec![]);
    h.tick(day() + 7 * MIN).await;
    // l'agente ha già scritto «ritento» con jc s dopo il guasto (alle day()+5,5 min), prima del risveglio
    h.agent_sent(1, "1", "th1", day() + 5 * MIN + 30_000);
    h.set_messages(vec![wake_exit("w1", "p1", day() + 6 * MIN), answer("a1", "w1", Some("done"), "NO_REPLY", day() + 6 * MIN)]);
    h.tick(day() + 8 * MIN).await;
    assert!(h.calls().is_empty(), "{:?}", h.calls());
    h.done();
    // l'ospite: NO_REPLY resta una scelta valida
    let h = Harness::new("fail-guest", "printf mai");
    let meta = Meta { agent: "main".into(), owner: false, ..Default::default() };
    h.job("g", "group", &meta, "command", "p1", "lavoro dell'ospite");
    h.probe.scripts.lock().unwrap().as_object_mut().unwrap().insert("scripts".into(), json!([script("p1", "error", Some(1), day())]));
    h.set_messages(vec![wake_exit("w1", "p1", day() + 6 * MIN), answer("a1", "w1", Some("done"), "NO_REPLY", day() + 6 * MIN)]);
    h.tick(day() + 8 * MIN).await;
    assert!(h.calls().iter().all(|c| !c.contains("NO_REPLY qui non è ammesso")), "{:?}", h.calls());
    h.done();
}

// ---- 08/11, seconda passata: un solo giro per guasto, un solo ritentativo per catena, il proprietario sente sempre ----

/// Il proprietario in un gruppo a invio esplicito: il testo finale lì non parte, e nel gruppo ci sono anche gli ospiti.
fn owner_group() -> Meta {
    Meta { agent: "main".into(), owner: true, explicit_send_only: true, chat_title: "Famiglia".into(), ..Default::default() }
}

fn marks(h: &Harness, id: i64) -> Vec<String> {
    let c = h.db.lock().unwrap();
    let mut q = c.prepare("SELECT mark FROM bg_notes WHERE job_id = ?1 ORDER BY mark").unwrap();
    q.query_map([id], |r| r.get(0)).unwrap().map(Result::unwrap).collect()
}

fn outbox_rows(h: &Harness) -> Vec<(String, String, String)> {
    let c = h.db.lock().unwrap();
    let mut q = c.prepare("SELECT chat, origin, text FROM outbox ORDER BY id").unwrap();
    q.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap().map(Result::unwrap).collect()
}

/// Difetto 1: in un gruppo del proprietario a invio esplicito, con NO_REPLY alla sveglia, partivano due giri «rilancialo ora»
/// nello stesso tick: quello del guasto e quello del «riprova». Il giro del guasto c'è già stato: ne basta uno.
#[tokio::test]
async fn an_owner_failure_in_an_explicit_group_gets_one_round_even_when_the_wake_is_no_reply() {
    let h = Harness::new("one-round", "printf NO_REPLY");
    let id = h.job("77", "group", &owner_group(), "command", "p1", "copia dei siti");
    h.probe.scripts.lock().unwrap().as_object_mut().unwrap().insert("scripts".into(), json!([script("p1", "error", Some(255), day())]));
    h.set_messages(vec![wake_exit("w1", "p1", day() + 6 * MIN), answer("a1", "w1", Some("done"), "NO_REPLY", day() + 6 * MIN)]);
    h.tick(day() + 8 * MIN).await;
    assert_eq!(h.calls().len(), 1, "un giro per guasto: {:?}", h.calls());
    let m = marks(&h, id);
    assert!(m.contains(&"fail".to_string()) && !m.contains(&"riprova".to_string()), "{m:?}");
    h.tick(day() + 9 * MIN).await;
    h.tick(day() + 40 * MIN).await;
    assert_eq!(h.calls().len(), 1);
    h.done();
}

/// Difetto 2: l'agente che rispondendo alla sveglia ha già rilanciato il lavoro non si sente dire «rilancialo ora».
#[tokio::test]
async fn the_extra_round_knows_the_agent_already_relaunched_while_answering_the_wake() {
    let h = Harness::new("relaunched", "printf mai");
    h.owner_job("p1", "copia dei siti");
    h.probe.scripts.lock().unwrap().as_object_mut().unwrap().insert("scripts".into(), json!([script("p1", "error", Some(255), day())]));
    h.tick(day() + 7 * MIN).await;
    assert_eq!(h.texts(), ["❌ copia dei siti: fallito (codice 255)"]);
    // rispondendo alla sveglia l'agente ha rilanciato la copia (p2) e poi ha detto NO_REPLY
    let retry = script("p2", "running", None, day() + 6 * MIN + 10_000);
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [script("p1", "error", Some(255), day()), retry]});
    h.set_messages(vec![
        wake_exit("w1", "p1", day() + 6 * MIN),
        relaunch_call("p2", "p1", day() + 6 * MIN + 5_000),
        answer("a1", "w1", Some("done"), "NO_REPLY", day() + 6 * MIN),
    ]);
    h.tick(day() + 8 * MIN).await;
    let jobs: Vec<(String, String)> = {
        let c = h.db.lock().unwrap();
        let mut q = c.prepare("SELECT ref, state FROM bg_jobs ORDER BY id").unwrap();
        q.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().map(Result::unwrap).collect()
    };
    assert_eq!(jobs, [("p1".to_string(), "closed".to_string()), ("p2".to_string(), "running".to_string())]);
    let calls = h.calls();
    assert_eq!(calls.len(), 1, "{calls:?}");
    assert!(!calls[0].contains("rilancialo ora"), "l'ha già rilanciato: {}", calls[0]);
    assert!(calls[0].contains("già rilanciato") && calls[0].contains("NO_REPLY qui non è ammesso"), "{}", calls[0]);
    h.done();
}

/// Difetto 3: il rilancio che rifallisce non riceve un secondo «rilancialo ora»: il ritentativo automatico è uno per catena,
/// e il testo dice che è già il secondo tentativo.
#[tokio::test]
async fn a_relaunch_that_fails_again_is_told_it_is_the_second_attempt_and_is_not_offered_another_one() {
    let h = Harness::new("second-attempt", "printf mai");
    h.owner_job("p1", "copia dei siti");
    h.probe.scripts.lock().unwrap().as_object_mut().unwrap().insert("scripts".into(), json!([script("p1", "error", Some(255), day())]));
    h.tick(day() + 7 * MIN).await;
    let retry = |status: &str, exit: Option<i64>| script("p2", status, exit, day() + 6 * MIN + 10_000);
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [script("p1", "error", Some(255), day()), retry("running", None)]});
    h.set_messages(vec![
        wake_exit("w1", "p1", day() + 6 * MIN),
        relaunch_call("p2", "p1", day() + 6 * MIN + 5_000),
        answer("a1", "w1", Some("done"), "NO_REPLY", day() + 6 * MIN),
    ]);
    h.tick(day() + 8 * MIN).await;
    assert_eq!(h.calls().len(), 1);
    // il rilancio fallisce a sua volta; l'agente risponde ancora NO_REPLY alla sveglia
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [script("p1", "error", Some(255), day()), retry("error", Some(255))]});
    h.set_messages(vec![
        wake_exit("w1", "p1", day() + 6 * MIN),
        relaunch_call("p2", "p1", day() + 6 * MIN + 5_000),
        answer("a1", "w1", Some("done"), "NO_REPLY", day() + 6 * MIN),
        wake_exit("w2", "p2", day() + 20 * MIN),
        answer("a2", "w2", Some("done"), "NO_REPLY", day() + 20 * MIN),
    ]);
    h.tick(day() + 25 * MIN).await;
    let calls = h.calls();
    assert_eq!(calls.len(), 2, "un giro per il secondo guasto, non di più: {calls:?}");
    assert!(calls[1].contains("secondo tentativo"), "{}", calls[1]);
    assert!(!calls[1].contains("rilancialo ora"), "{}", calls[1]);
    assert!(calls[1].contains("NO_REPLY qui non è ammesso"), "{}", calls[1]);
    h.tick(day() + 40 * MIN).await;
    assert_eq!(h.calls().len(), 2);
    h.done();
}

/// Difetto 5: l'agente risponde NO_REPLY alla sveglia e al giro in più, e la chat del proprietario non sentiva niente.
/// Una riga fatta dal codice: cosa è fallito, il codice, le ultime righe. In un gruppo a invio esplicito le parole del
/// sistema non entrano (ci sono gli ospiti): la riga con i dettagli va nella chat principale del proprietario.
#[tokio::test]
async fn an_owner_failure_the_agent_stays_silent_about_gets_a_line_made_by_the_code() {
    let h = Harness::new("fallback-main", "printf NO_REPLY");
    h.queue.set_main_chat(Some(Deliver { channel: "whatsapp".into(), chat: "principale".into(), thread: None }));
    *h.probe.output.lock().unwrap() = Ok("sending incremental file list\nrsync: connection unexpectedly closed\nrsync error: unexplained error (code 255)\n".into());
    h.job("77", "group", &owner_group(), "command", "p1", "copia dei siti");
    h.probe.scripts.lock().unwrap().as_object_mut().unwrap().insert("scripts".into(), json!([script("p1", "error", Some(255), day())]));
    h.set_messages(vec![wake_exit("w1", "p1", day() + 6 * MIN), answer("a1", "w1", Some("done"), "NO_REPLY", day() + 6 * MIN)]);
    h.tick(day() + 8 * MIN).await;
    let rows = outbox_rows(&h);
    let to_owner: Vec<_> = rows.iter().filter(|r| r.0 == "principale").collect();
    assert_eq!(to_owner.len(), 1, "{rows:?}");
    for want in ["copia dei siti", "255", "unexplained error", "Famiglia"] {
        assert!(to_owner[0].2.contains(want), "manca «{want}»: {}", to_owner[0].2);
    }
    assert!(rows.iter().filter(|r| r.0 == "77").all(|r| !r.2.contains("copia dei siti") && !r.2.contains("unexplained")), "nel gruppo niente testo interno: {rows:?}");
    // una volta sola, anche ai tick dopo
    h.tick(day() + 9 * MIN).await;
    h.tick(day() + 40 * MIN).await;
    assert_eq!(outbox_rows(&h).iter().filter(|r| r.0 == "principale").count(), 1);
    h.done();
    // senza una chat principale la riga resta nel gruppo, senza etichetta né righe del log
    let h = Harness::new("fallback-group", "printf NO_REPLY");
    *h.probe.output.lock().unwrap() = Ok("rsync error: unexplained error (code 255)\n".into());
    h.job("77", "group", &owner_group(), "command", "p1", "copia dei siti");
    h.probe.scripts.lock().unwrap().as_object_mut().unwrap().insert("scripts".into(), json!([script("p1", "error", Some(255), day())]));
    h.set_messages(vec![wake_exit("w1", "p1", day() + 6 * MIN), answer("a1", "w1", Some("done"), "NO_REPLY", day() + 6 * MIN)]);
    h.tick(day() + 8 * MIN).await;
    let rows = outbox_rows(&h);
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert!(rows[0].0 == "77" && rows[0].2.contains("255") && !rows[0].2.contains("copia dei siti") && !rows[0].2.contains("unexplained"), "{rows:?}");
    h.done();
    // un agente che ha scritto lui non ha una riga in più; un ospite può tacere
    let h = Harness::new("fallback-spoke", "\"$BIN\" s 'ritento la copia'");
    h.queue.set_main_chat(Some(Deliver { channel: "whatsapp".into(), chat: "principale".into(), thread: None }));
    h.job("77", "group", &owner_group(), "command", "p1", "copia dei siti");
    h.probe.scripts.lock().unwrap().as_object_mut().unwrap().insert("scripts".into(), json!([script("p1", "error", Some(255), day())]));
    h.set_messages(vec![wake_exit("w1", "p1", day() + 6 * MIN), answer("a1", "w1", Some("done"), "NO_REPLY", day() + 6 * MIN)]);
    h.tick(day() + 8 * MIN).await;
    let rows = outbox_rows(&h);
    assert!(rows.iter().all(|r| r.0 != "principale") && rows.iter().any(|r| r.2.contains("ritento la copia")), "{rows:?}");
    h.done();
    let h = Harness::new("fallback-guest", "printf NO_REPLY");
    h.queue.set_main_chat(Some(Deliver { channel: "whatsapp".into(), chat: "principale".into(), thread: None }));
    h.job("g", "group", &guest_group(), "command", "p1", "lavoro dell'ospite");
    h.probe.scripts.lock().unwrap().as_object_mut().unwrap().insert("scripts".into(), json!([script("p1", "error", Some(1), day())]));
    h.set_messages(vec![wake_exit("w1", "p1", day() + 6 * MIN), answer("a1", "w1", Some("done"), "NO_REPLY", day() + 6 * MIN)]);
    h.tick(day() + 8 * MIN).await;
    assert_eq!(h.all_outbox_text(), "", "per un ospite NO_REPLY resta lecito");
    h.done();
}

// ---- 08/11, terza passata: una catena sola per guasto, il testo del giro si decide in un posto, il ripiego vale anche nei gruppi con storia ----

/// I lavori col loro stato e la catena: (riferimento, stato, radice, tentativo).
fn chain_of(h: &Harness) -> Vec<(String, String, i64, i64)> {
    let c = h.db.lock().unwrap();
    let mut q = c.prepare("SELECT ref, state, root_job_id, attempt FROM bg_jobs ORDER BY id").unwrap();
    q.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).unwrap().map(Result::unwrap).collect()
}

/// Difetto 5: nel gruppo del proprietario a invio esplicito l'agente ha scritto (jc s) un giorno prima del guasto. Quel
/// messaggio non è una parola sul guasto: con NO_REPLY alla sveglia e al giro, il ripiego deve arrivare lo stesso.
#[tokio::test]
async fn the_fallback_line_is_not_hidden_by_what_the_agent_wrote_in_that_chat_before_the_failure() {
    let h = Harness::new("history", "printf NO_REPLY");
    h.queue.set_main_chat(Some(Deliver { channel: "whatsapp".into(), chat: "principale".into(), thread: None }));
    *h.probe.output.lock().unwrap() = Ok("rsync error: unexplained error (code 255)\n".into());
    h.job("77", "group", &owner_group(), "command", "p1", "copia dei siti");
    h.agent_sent(999, "77", "th1", day() - DAY);
    h.probe.scripts.lock().unwrap().as_object_mut().unwrap().insert("scripts".into(), json!([script("p1", "error", Some(255), day())]));
    h.set_messages(vec![wake_exit("w1", "p1", day() + 6 * MIN), answer("a1", "w1", Some("done"), "NO_REPLY", day() + 6 * MIN)]);
    h.tick(day() + 8 * MIN).await;
    h.tick(day() + 9 * MIN).await;
    let rows = outbox_rows(&h);
    assert_eq!(rows.iter().filter(|r| r.0 == "principale").count(), 1, "il proprietario non ha saputo niente del guasto: {rows:?}");
    h.done();
}

/// Controllo dello stesso scenario: il messaggio vecchio è in un'altra chat, il ripiego parte.
#[tokio::test]
async fn the_fallback_line_goes_out_when_the_old_message_was_in_another_chat() {
    let h = Harness::new("history-elsewhere", "printf NO_REPLY");
    h.queue.set_main_chat(Some(Deliver { channel: "whatsapp".into(), chat: "principale".into(), thread: None }));
    h.job("77", "group", &owner_group(), "command", "p1", "copia dei siti");
    h.agent_sent(999, "88", "th1", day() - DAY);
    h.probe.scripts.lock().unwrap().as_object_mut().unwrap().insert("scripts".into(), json!([script("p1", "error", Some(255), day())]));
    h.set_messages(vec![wake_exit("w1", "p1", day() + 6 * MIN), answer("a1", "w1", Some("done"), "NO_REPLY", day() + 6 * MIN)]);
    h.tick(day() + 8 * MIN).await;
    assert_eq!(outbox_rows(&h).iter().filter(|r| r.0 == "principale").count(), 1);
    h.done();
}

/// Difetti 2/3: gruppo del proprietario a invio esplicito. Rispondendo alla sveglia l'agente ha già rilanciato (p2, in corso)
/// e ha detto NO_REPLY; il giro del guasto parte dal tick, prima che il tick legga i messaggi, e non deve dire «rilancialo
/// ora». Il rilancio ha la stessa radice di p1 e il tentativo 2; ciò che parte dopo, nel giro, il 3.
#[tokio::test]
async fn the_round_of_an_explicit_group_knows_the_relaunch_made_while_answering_the_wake() {
    let h = Harness::new("group-relaunched", "printf NO_REPLY");
    let id = h.job("77", "group", &owner_group(), "command", "p1", "copia dei siti");
    // p3: ciò che l'agente rilancia DURANTE il giro del guasto (parte fra 3 s, ora vera)
    let p3_start = store::now_ms() + 3_000;
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [
        script("p1", "error", Some(255), day()),
        script("p2", "running", None, day() + 6 * MIN + 10_000),
        script("p3", "running", None, p3_start),
    ]});
    h.set_messages(vec![
        wake_exit("w1", "p1", day() + 6 * MIN),
        relaunch_call("p2", "p1", day() + 6 * MIN + 5_000),
        // p3 lo dichiara chi lo rilancia dopo, nel giro: è il rilancio del rilancio (l'ora della chiamata non conta)
        relaunch_call("p3", "p2", p3_start - 1_000),
        answer("a1", "w1", Some("done"), "NO_REPLY", day() + 6 * MIN),
    ]);
    h.tick(day() + 8 * MIN).await;
    let calls = h.calls();
    assert_eq!(calls.len(), 1, "{calls:?}");
    assert!(!calls[0].contains("rilancialo ora"), "p2 è già in corso ma il giro dice: {}", calls[0]);
    assert!(calls[0].contains("già rilanciato") && calls[0].contains("NO_REPLY qui non è ammesso"), "{}", calls[0]);
    let chain = chain_of(&h);
    assert_eq!(chain[1], ("p2".to_string(), "running".to_string(), id, 2), "{chain:?}");
    // p3 nasce durante il giro, dopo p2: è il tentativo che segue (3), mai un secondo «secondo tentativo» per lo stesso lavoro
    assert_eq!(chain[2], ("p3".to_string(), "running".to_string(), id, 3), "{chain:?}");
    h.done();
}

/// Difetto 3: la catena p1 -> p2 -> p3 dice sempre a che punto è. Al primo guasto (p3 già lanciato dall'agente) «hai già
/// rilanciato»; al secondo «hai già rilanciato» e «secondo tentativo»; al terzo, senza altri rilanci, «terzo tentativo».
#[tokio::test]
async fn every_failure_in_a_chain_says_which_attempt_it_is_and_whether_it_was_already_relaunched() {
    let h = Harness::new("chain-counts", "printf NO_REPLY");
    let id = h.owner_job("p1", "copia dei siti");
    let s = |name: &str, st: &str, ex: Option<i64>, at: i64| script(name, st, ex, at);
    let (t2, t3) = (day() + 6 * MIN + 10_000, day() + 20 * MIN + 10_000);
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [s("p1", "error", Some(255), day())]});
    h.tick(day() + 7 * MIN).await;
    // p1 è fallito; rispondendo alla sveglia l'agente rilancia p2 e dice NO_REPLY
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [s("p1", "error", Some(255), day()), s("p2", "running", None, t2)]});
    let mut msgs = vec![wake_exit("w1", "p1", day() + 6 * MIN), relaunch_call("p2", "p1", t2), answer("a1", "w1", Some("done"), "NO_REPLY", day() + 6 * MIN)];
    h.set_messages(msgs.clone());
    h.tick(day() + 8 * MIN).await;
    // p2 fallisce; rispondendo alla sveglia l'agente rilancia p3 e dice NO_REPLY
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [s("p1", "error", Some(255), day()), s("p2", "error", Some(255), t2), s("p3", "running", None, t3)]});
    h.tick(day() + 19 * MIN).await;
    msgs.extend([wake_exit("w2", "p2", day() + 20 * MIN), relaunch_call("p3", "p2", t3), answer("a2", "w2", Some("done"), "NO_REPLY", day() + 20 * MIN)]);
    h.set_messages(msgs.clone());
    h.tick(day() + 21 * MIN).await;
    // p3 fallisce, NO_REPLY alla sveglia e niente altro rilancio
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [s("p1", "error", Some(255), day()), s("p2", "error", Some(255), t2), s("p3", "error", Some(255), t3)]});
    h.tick(day() + 34 * MIN).await;
    msgs.extend([wake_exit("w3", "p3", day() + 35 * MIN), answer("a3", "w3", Some("done"), "NO_REPLY", day() + 35 * MIN)]);
    h.set_messages(msgs);
    h.tick(day() + 36 * MIN).await;
    let chain = chain_of(&h);
    assert_eq!(chain.iter().map(|j| (j.2, j.3)).collect::<Vec<_>>(), [(id, 1), (id, 2), (id, 3)], "{chain:?}");
    let calls = h.calls();
    assert_eq!(calls.len(), 3, "un giro per guasto: {calls:?}");
    assert!(calls[0].contains("già rilanciato") && !calls[0].contains("tentativo"), "{}", calls[0]);
    assert!(calls[1].contains("già rilanciato") && calls[1].contains("secondo tentativo"), "{}", calls[1]);
    assert!(calls[2].contains("terzo tentativo") && !calls[2].contains("già rilanciato"), "{}", calls[2]);
    assert!(calls.iter().all(|c| !c.contains("rilancialo ora") && c.contains("NO_REPLY qui non è ammesso")), "{calls:?}");
    h.done();
}

fn agent_row(state: &str) -> Value {
    json!({"kind": "agent", "id": "a1", "name": "ricerca", "state": state, "startedAt": iso(day())})
}

/// Difetto 6: un agente assente da live-work per tredici minuti, poi di nuovo in corso. Non si dice «finito» (lo avrebbe
/// detto il silenzio dei dieci minuti e chiuso il lavoro) e l'esito vero, quando arriva, viene consegnato.
#[tokio::test]
async fn an_agent_absent_for_a_while_and_back_running_is_not_called_finished_and_its_real_outcome_arrives() {
    let h = Harness::new("agent-back", "printf mai");
    let id = h.job("1", "dm", &owner_dm(), "agent", "a1", "ricerca");
    *h.probe.live.lock().unwrap() = json!({"rows": [agent_row("working")]});
    h.tick(day() + 16 * MIN).await;
    *h.probe.live.lock().unwrap() = json!({"rows": []});
    for m in 17..=30 {
        h.tick(day() + m * MIN).await;
    }
    assert_eq!(h.state(id).0, "ended", "dopo tre letture e tre minuti senza l'agente");
    assert!(!h.texts().iter().any(|t| t.contains("finito")), "«finito» detto di un agente che può ricomparire: {:?}", h.texts());
    // ricompare in corso
    *h.probe.live.lock().unwrap() = json!({"rows": [agent_row("working")]});
    h.tick(day() + 31 * MIN).await;
    assert_eq!(h.state(id).0, "running");
    // finisce davvero, con il suo esito
    *h.probe.live.lock().unwrap() = json!({"rows": [{"kind": "agent", "id": "a1", "name": "ricerca", "state": "ended", "startedAt": iso(day()), "endedAt": iso(day() + 40 * MIN)}]});
    h.set_messages(vec![wake_agents("w9", &["a1"], day() + 40 * MIN), answer("b9", "w9", Some("done"), "Esito vero della ricerca", day() + 40 * MIN)]);
    h.tick(day() + 41 * MIN).await;
    h.tick(day() + 42 * MIN).await;
    assert!(!h.texts().iter().any(|t| t.contains("finito")), "{:?}", h.texts());
    assert!(h.texts().iter().any(|t| t.contains("Esito vero")), "l'esito vero non arriva: {:?}", h.texts());
    assert_eq!(h.state(id).0, "closed");
    h.done();
}

// ======================= catene di ritentativi, ripiego nei gruppi con ospiti, agente che sparisce e torna =======================

/// I testi dei giri e la catena, per la diagnosi.
fn dump_round(h: &Harness, tag: &str) {
    for (i, c) in h.calls().iter().enumerate() {
        eprintln!("[{tag}] giro {i}: {c}");
    }
    eprintln!("[{tag}] catena: {:?}", chain_of(h));
    eprintln!("[{tag}] outbox: {:?}", outbox_rows(h));
}

/// Catena lunga nel privato: p1 -> p2 -> p3 -> p4, ogni rilancio fatto dall'agente rispondendo alla sveglia (NO_REPLY).
#[tokio::test]
async fn chain_of_four_in_the_private_chat() {
    let h = Harness::new("g3-a", "printf NO_REPLY");
    let id = h.owner_job("p1", "copia dei siti");
    let s = |name: &str, st: &str, ex: Option<i64>, at: i64| script(name, st, ex, at);
    let (t2, t3, t4) = (day() + 6 * MIN + 10_000, day() + 20 * MIN + 10_000, day() + 35 * MIN + 10_000);
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [s("p1", "error", Some(255), day())]});
    h.tick(day() + 7 * MIN).await;
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [s("p1", "error", Some(255), day()), s("p2", "running", None, t2)]});
    let mut msgs = vec![wake_exit("w1", "p1", day() + 6 * MIN), relaunch_call("p2", "p1", t2), answer("a1", "w1", Some("done"), "NO_REPLY", day() + 6 * MIN)];
    h.set_messages(msgs.clone());
    h.tick(day() + 8 * MIN).await;
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [s("p1", "error", Some(255), day()), s("p2", "error", Some(255), t2), s("p3", "running", None, t3)]});
    h.tick(day() + 19 * MIN).await;
    msgs.extend([wake_exit("w2", "p2", day() + 20 * MIN), relaunch_call("p3", "p2", t3), answer("a2", "w2", Some("done"), "NO_REPLY", day() + 20 * MIN)]);
    h.set_messages(msgs.clone());
    h.tick(day() + 21 * MIN).await;
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [s("p1", "error", Some(255), day()), s("p2", "error", Some(255), t2), s("p3", "error", Some(255), t3), s("p4", "running", None, t4)]});
    h.tick(day() + 34 * MIN).await;
    msgs.extend([wake_exit("w3", "p3", day() + 35 * MIN), relaunch_call("p4", "p3", t4), answer("a3", "w3", Some("done"), "NO_REPLY", day() + 35 * MIN)]);
    h.set_messages(msgs.clone());
    h.tick(day() + 36 * MIN).await;
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [s("p1", "error", Some(255), day()), s("p2", "error", Some(255), t2), s("p3", "error", Some(255), t3), s("p4", "error", Some(255), t4)]});
    h.tick(day() + 49 * MIN).await;
    msgs.extend([wake_exit("w4", "p4", day() + 50 * MIN), answer("a4", "w4", Some("done"), "NO_REPLY", day() + 50 * MIN)]);
    h.set_messages(msgs);
    h.tick(day() + 51 * MIN).await;
    dump_round(&h, "a");
    let chain = chain_of(&h);
    assert_eq!(chain.iter().map(|j| (j.2, j.3)).collect::<Vec<_>>(), [(id, 1), (id, 2), (id, 3), (id, 4)], "{chain:?}");
    let calls = h.calls();
    assert_eq!(calls.len(), 4, "un giro per guasto: {calls:?}");
    assert!(calls[0].contains("già rilanciato") && !calls[0].contains("tentativo"), "{}", calls[0]);
    assert!(calls[1].contains("già rilanciato") && calls[1].contains("secondo tentativo"), "{}", calls[1]);
    assert!(calls[2].contains("già rilanciato") && calls[2].contains("terzo tentativo"), "{}", calls[2]);
    assert!(calls[3].contains("4° tentativo") && !calls[3].contains("già rilanciato"), "{}", calls[3]);
    assert!(calls.iter().all(|c| !c.contains("rilancialo ora")), "{calls:?}");
    h.done();
}

/// La stessa catena lunga nel gruppo del proprietario a invio esplicito (giro dal tick), con la risposta alla sveglia già
/// finita quando il tick vede il guasto.
#[tokio::test]
async fn chain_of_four_in_an_explicit_group() {
    let h = Harness::new("g3-b", "printf NO_REPLY");
    let id = h.job("77", "group", &owner_group(), "command", "p1", "copia dei siti");
    let s = |name: &str, st: &str, ex: Option<i64>, at: i64| script(name, st, ex, at);
    let (t2, t3, t4) = (day() + 6 * MIN + 10_000, day() + 20 * MIN + 10_000, day() + 35 * MIN + 10_000);
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [s("p1", "error", Some(255), day()), s("p2", "running", None, t2)]});
    let mut msgs = vec![wake_exit("w1", "p1", day() + 6 * MIN), relaunch_call("p2", "p1", t2), answer("a1", "w1", Some("done"), "NO_REPLY", day() + 6 * MIN)];
    h.set_messages(msgs.clone());
    h.tick(day() + 8 * MIN).await;
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [s("p1", "error", Some(255), day()), s("p2", "error", Some(255), t2), s("p3", "running", None, t3)]});
    msgs.extend([wake_exit("w2", "p2", day() + 20 * MIN), relaunch_call("p3", "p2", t3), answer("a2", "w2", Some("done"), "NO_REPLY", day() + 20 * MIN)]);
    h.set_messages(msgs.clone());
    h.tick(day() + 21 * MIN).await;
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [s("p1", "error", Some(255), day()), s("p2", "error", Some(255), t2), s("p3", "error", Some(255), t3), s("p4", "running", None, t4)]});
    msgs.extend([wake_exit("w3", "p3", day() + 35 * MIN), relaunch_call("p4", "p3", t4), answer("a3", "w3", Some("done"), "NO_REPLY", day() + 35 * MIN)]);
    h.set_messages(msgs.clone());
    h.tick(day() + 36 * MIN).await;
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [s("p1", "error", Some(255), day()), s("p2", "error", Some(255), t2), s("p3", "error", Some(255), t3), s("p4", "error", Some(255), t4)]});
    msgs.extend([wake_exit("w4", "p4", day() + 50 * MIN), answer("a4", "w4", Some("done"), "NO_REPLY", day() + 50 * MIN)]);
    h.set_messages(msgs);
    h.tick(day() + 51 * MIN).await;
    dump_round(&h, "b");
    let chain = chain_of(&h);
    assert_eq!(chain.iter().map(|j| (j.2, j.3)).collect::<Vec<_>>(), [(id, 1), (id, 2), (id, 3), (id, 4)], "{chain:?}");
    let calls = h.calls();
    assert_eq!(calls.len(), 4, "un giro per guasto: {calls:?}");
    assert!(calls[0].contains("già rilanciato") && !calls[0].contains("tentativo"), "{}", calls[0]);
    assert!(calls[1].contains("già rilanciato") && calls[1].contains("secondo tentativo"), "{}", calls[1]);
    assert!(calls[2].contains("già rilanciato") && calls[2].contains("terzo tentativo"), "{}", calls[2]);
    assert!(calls[3].contains("4° tentativo") && !calls[3].contains("già rilanciato"), "{}", calls[3]);
    assert!(calls.iter().all(|c| !c.contains("rilancialo ora")), "{calls:?}");
    h.done();
}

/// Gruppo del proprietario a invio esplicito. p1 fallisce; Topics sveglia l'agente, che rilancia p2 (in /api/scripts è già in
/// corso) ma la sua risposta è ancora in volo quando il tick vede il guasto (il tick gira ogni 30 s). Il giro non deve dire
/// «rilancialo ora»: p2 c'è già.
#[tokio::test]
async fn relaunch_while_the_wake_reply_is_still_in_flight() {
    let h = Harness::new("g3-c", "printf NO_REPLY");
    let id = h.job("77", "group", &owner_group(), "command", "p1", "copia dei siti");
    // p3: ciò che l'agente rilancia durante il giro, se il giro gli dice di farlo
    let p3_start = store::now_ms() + 3_000;
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [
        script("p1", "error", Some(255), day()),
        script("p2", "running", None, day() + 5 * MIN + 20_000),
        script("p3", "running", None, p3_start),
    ]});
    let relaunches = [relaunch_call("p2", "p1", day() + 5 * MIN + 20_000), relaunch_call("p3", "p2", p3_start - 1_000)];
    let mut msgs = vec![wake_exit("w1", "p1", day() + 5 * MIN + 5_000)];
    msgs.extend(relaunches.clone());
    msgs.push(answer("a1", "w1", None, "", day() + 5 * MIN + 5_000));
    h.set_messages(msgs);
    h.tick(day() + 5 * MIN + 30_000).await;
    // la risposta alla sveglia finisce (NO_REPLY): il tick la legge
    let mut msgs = vec![wake_exit("w1", "p1", day() + 5 * MIN + 5_000)];
    msgs.extend(relaunches);
    msgs.push(answer("a1", "w1", Some("done"), "NO_REPLY", day() + 5 * MIN + 5_000));
    h.set_messages(msgs);
    h.tick(day() + 7 * MIN).await;
    dump_round(&h, "c");
    let calls = h.calls();
    let chain = chain_of(&h);
    let second: Vec<_> = chain.iter().filter(|j| j.2 == id && j.3 == 2).collect();
    eprintln!("[c] tentativi 2 per la radice {id}: {second:?}");
    assert_eq!(calls.len(), 1, "{calls:?}");
    assert!(!calls[0].contains("rilancialo ora"), "p2 è già in corso su Topics ma il giro dice: {}", calls[0]);
    assert!(second.len() <= 1, "due ritentativi per lo stesso lavoro d'origine: {second:?}");
    h.done();
}

/// Gruppo del proprietario con ospiti, a invio esplicito. p1 fallisce; un minuto dopo l'agente risponde con `jc s` a un ospite
/// che chiedeva altro (turno 500, non c'entra col lavoro). Alla sveglia e al giro l'agente dice NO_REPLY: del guasto non ha
/// detto niente a nessuno. Il ripiego deve arrivare alla chat principale.
#[tokio::test]
async fn guest_conversation_after_the_failure_does_not_hide_the_fallback() {
    let h = Harness::new("g3-d", "printf NO_REPLY");
    h.queue.set_main_chat(Some(Deliver { channel: "whatsapp".into(), chat: "principale".into(), thread: None }));
    h.job("77", "group", &owner_group(), "command", "p1", "copia dei siti");
    // p1 finisce alle day()+5 (completedAt); la risposta all'ospite è delle day()+5:30
    h.agent_sent(500, "77", "th1", day() + 5 * MIN + 30_000);
    h.probe.scripts.lock().unwrap().as_object_mut().unwrap().insert("scripts".into(), json!([script("p1", "error", Some(255), day())]));
    h.set_messages(vec![wake_exit("w1", "p1", day() + 6 * MIN), answer("a1", "w1", Some("done"), "NO_REPLY", day() + 6 * MIN)]);
    h.tick(day() + 8 * MIN).await;
    h.tick(day() + 9 * MIN).await;
    dump_round(&h, "d");
    let rows = outbox_rows(&h);
    assert_eq!(rows.iter().filter(|r| r.0 == "principale").count(), 1, "l'agente ha taciuto sul guasto ma il ripiego non parte: {rows:?}");
    h.done();
}

/// Controllo di zz_g3_d: la risposta all'ospite è di prima del guasto, il ripiego parte.
#[tokio::test]
async fn control_guest_conversation_before_the_failure() {
    let h = Harness::new("g3-d-ctl", "printf NO_REPLY");
    h.queue.set_main_chat(Some(Deliver { channel: "whatsapp".into(), chat: "principale".into(), thread: None }));
    h.job("77", "group", &owner_group(), "command", "p1", "copia dei siti");
    h.agent_sent(500, "77", "th1", day() + 4 * MIN);
    h.probe.scripts.lock().unwrap().as_object_mut().unwrap().insert("scripts".into(), json!([script("p1", "error", Some(255), day())]));
    h.set_messages(vec![wake_exit("w1", "p1", day() + 6 * MIN), answer("a1", "w1", Some("done"), "NO_REPLY", day() + 6 * MIN)]);
    h.tick(day() + 8 * MIN).await;
    h.tick(day() + 9 * MIN).await;
    dump_round(&h, "d-ctl");
    let rows = outbox_rows(&h);
    assert_eq!(rows.iter().filter(|r| r.0 == "principale").count(), 1, "{rows:?}");
    h.done();
}

/// Gruppo con ospiti di notte: il guasto delle 22:05 aspetta le 8 per il giro; alle 7:50 l'agente risponde a un ospite su
/// altro. Al giro delle 8 l'agente tace sul guasto: il ripiego deve partire.
#[tokio::test]
async fn night_a_guest_reply_before_the_morning_round_does_not_hide_the_fallback() {
    let h = Harness::new("g3-d-night", "printf NO_REPLY");
    h.queue.set_main_chat(Some(Deliver { channel: "whatsapp".into(), chat: "principale".into(), thread: None }));
    let id = h.job("77", "group", &owner_group(), "command", "p1", "copia dei siti");
    // parte alle 21:00 di Roma (20:00 UTC), finisce male alle 22:05 di Roma
    let start = utc(20, 0); // 21:00 di Roma
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET started = ?2, registered = ?3 WHERE id = ?1", (id, start, start + MIN)).unwrap();
    h.probe.scripts.lock().unwrap().as_object_mut().unwrap().insert("scripts".into(), json!([script("p1", "error", Some(255), start + 60 * MIN)]));
    h.set_messages(vec![wake_exit("w1", "p1", start + 66 * MIN), answer("a1", "w1", Some("done"), "NO_REPLY", start + 66 * MIN)]);
    // tick di notte: niente giro
    h.tick(start + 66 * MIN).await;
    assert!(h.calls().is_empty(), "di notte nei gruppi il giro aspetta: {:?}", h.calls());
    // 7:50 di Roma del giorno dopo = 6:50 UTC
    let morning = Utc.with_ymd_and_hms(2026, 11, 5, 7, 1, 0).unwrap().timestamp_millis();
    h.agent_sent(600, "77", "th1", morning - 11 * MIN);
    h.tick(morning).await;
    h.tick(morning + MIN).await;
    dump_round(&h, "d-night");
    let rows = outbox_rows(&h);
    assert!(!h.calls().is_empty(), "il giro del mattino non è partito");
    assert_eq!(rows.iter().filter(|r| r.0 == "principale").count(), 1, "l'agente ha taciuto sul guasto ma il ripiego non parte: {rows:?}");
    h.done();
}

/// Un agente nel gruppo del proprietario a invio esplicito: sparisce dall'elenco, torna in corso, sparisce di nuovo, torna, e
/// poi finisce davvero col suo risveglio. Nessun giro «esito» né riga mentre manca; alla fine un giro solo, per l'esito vero.
#[tokio::test]
async fn an_agent_that_flaps_in_an_explicit_group() {
    let h = Harness::new("g3-e", "printf NO_REPLY");
    let id = h.job("77", "group", &owner_group(), "agent", "a1", "ricerca");
    *h.probe.live.lock().unwrap() = json!({"rows": [agent_row("working")]});
    h.tick(day() + 16 * MIN).await;
    for round in 0..2 {
        let base = day() + (17 + round * 20) * MIN;
        *h.probe.live.lock().unwrap() = json!({"rows": []});
        for m in 0..=14 {
            h.tick(base + m * MIN).await;
        }
        assert_eq!(h.state(id).0, "ended", "giro {round}");
        assert!(h.calls().is_empty(), "un giro per un agente che può ricomparire: {:?}", h.calls());
        *h.probe.live.lock().unwrap() = json!({"rows": [agent_row("working")]});
        h.tick(base + 15 * MIN).await;
        assert_eq!(h.state(id).0, "running", "giro {round}");
    }
    let end = day() + 70 * MIN;
    *h.probe.live.lock().unwrap() = json!({"rows": [{"kind": "agent", "id": "a1", "name": "ricerca", "state": "ended", "startedAt": iso(day()), "endedAt": iso(end)}]});
    h.set_messages(vec![wake_agents("w9", &["a1"], end), answer("b9", "w9", Some("done"), "Esito vero della ricerca", end)]);
    h.tick(end + MIN).await;
    h.tick(end + 2 * MIN).await;
    dump_round(&h, "e");
    let calls = h.calls();
    assert_eq!(calls.len(), 1, "{calls:?}");
    assert!(calls[0].contains("Non hai mandato niente"), "{}", calls[0]);
    assert_eq!(h.state(id).0, "closed");
    assert!(outbox_rows(&h).is_empty(), "nel gruppo a invio esplicito il sistema non scrive: {:?}", outbox_rows(&h));
    h.done();
}

/// Un agente nel privato che sparisce e torna dopo più di un'ora (Topics lo rielenca in corso), poi finisce col risveglio.
#[tokio::test]
async fn an_agent_back_after_an_hour_in_the_private_chat() {
    let h = Harness::new("g3-e2", "printf mai");
    let id = h.job("1", "dm", &owner_dm(), "agent", "a1", "ricerca");
    *h.probe.live.lock().unwrap() = json!({"rows": [agent_row("working")]});
    h.tick(day() + 16 * MIN).await;
    *h.probe.live.lock().unwrap() = json!({"rows": []});
    for m in (17..=90).step_by(1) {
        h.tick(day() + m * MIN).await;
    }
    assert_eq!(h.state(id).0, "ended");
    assert!(!h.texts().iter().any(|t| t.contains("finito")), "{:?}", h.texts());
    // la salute non lo conta senza esito mentre può ricomparire
    let late = jarvis_channels::tick::late_jobs(&h.db.lock().unwrap(), day() + 90 * MIN);
    assert!(late.iter().all(|j| j.id != id), "contato senza esito: {late:?}");
    *h.probe.live.lock().unwrap() = json!({"rows": [agent_row("working")]});
    h.tick(day() + 91 * MIN).await;
    assert_eq!(h.state(id).0, "running");
    let end = day() + 100 * MIN;
    *h.probe.live.lock().unwrap() = json!({"rows": [{"kind": "agent", "id": "a1", "name": "ricerca", "state": "ended", "startedAt": iso(day()), "endedAt": iso(end)}]});
    h.set_messages(vec![wake_agents("w9", &["a1"], end), answer("b9", "w9", Some("done"), "Esito vero della ricerca", end)]);
    h.tick(end + MIN).await;
    dump_round(&h, "e2");
    assert!(!h.texts().iter().any(|t| t.contains("finito")), "{:?}", h.texts());
    assert_eq!(h.texts().iter().filter(|t| t.contains("Esito vero")).count(), 1, "{:?}", h.texts());
    assert_eq!(h.state(id).0, "closed");
    h.done();
}

/// Un comando del proprietario (gruppo a invio esplicito) dato per perso; nel giro l'agente lo rilancia (p2). p2 fallisce:
/// è il secondo tentativo dello stesso lavoro, il giro non deve offrirne un altro come fosse il primo.
#[tokio::test]
async fn relaunch_after_a_lost_job_is_counted_in_the_chain() {
    let h = Harness::new("g3-f", "printf NO_REPLY");
    let id = h.job("77", "group", &owner_group(), "command", "p1", "copia dei siti");
    let p2_start = store::now_ms() + 3_000;
    // p1 non è più nell'elenco (pid mai letto); p2 è ciò che l'agente rilancia nel giro del perso
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [script("p2", "running", None, p2_start)]});
    h.set_messages(vec![relaunch_call("p2", "p1", p2_start - 1_000)]);
    for m in 3..=7 {
        h.tick(day() + m * MIN).await;
    }
    assert_eq!(h.state(id).0, "lost");
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [script("p2", "error", Some(255), p2_start)]});
    h.tick(day() + 20 * MIN).await;
    dump_round(&h, "f");
    let chain = chain_of(&h);
    let calls = h.calls();
    assert_eq!(calls.len(), 2, "{calls:?}");
    assert!(!calls[1].contains("rilancialo ora"), "il rilancio del perso è fallito e il giro ne offre un altro: {}", calls[1]);
    assert_eq!((chain[1].2, chain[1].3), (id, 2), "{chain:?}");
    h.done();
}

// ======================= il guasto, la catena e il ripiego (giro 4 della verifica) =======================

/// Un secondo lavoro dello stesso turno (stessa conversazione, stesso turn_id).
fn job_on_turn(h: &Harness, turn_id: i64, chat: &str, chat_type: &str, meta: &Meta, reference: &str, label: &str, started: i64) -> i64 {
    let id = bg::register(
        &h.db,
        &NewJob {
            turn_id,
            key: &format!("whatsapp:{chat}"),
            channel: "whatsapp",
            chat,
            thread: Some("th1"),
            chat_type,
            topic_id: "T1",
            kind: "command",
            reference,
            label,
            eta_min: None,
            meta: &serde_json::to_string(meta).unwrap(),
            wakes: true,
            started,
        },
    )
    .unwrap();
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET registered = ?2 WHERE id = ?1", (id, day() + MIN)).unwrap();
    id
}

fn turn_of(h: &Harness, id: i64) -> i64 {
    h.db.lock().unwrap().query_row("SELECT turn_id FROM bg_jobs WHERE id = ?1", [id], |r| r.get(0)).unwrap()
}

/// Una riga di /api/scripts con fine scelta (lo `script` del crate mette la fine a 5 minuti dalla partenza).
fn script_ended(id: &str, status: &str, exit: Option<i64>, started: i64, completed: Option<i64>) -> Value {
    let mut s = script(id, status, exit, started);
    s["completedAt"] = completed.map_or(Value::Null, |c| json!(iso(c)));
    s
}

/// Un risveglio che chiude più comandi insieme (un blocco process-exit per comando).
fn wake_exits(id: &str, processes: &[&str], at: i64) -> Value {
    let blocks: Vec<Value> = processes.iter().map(|p| json!({"kind": "process-exit", "processId": p, "exitCode": 255, "label": "x"})).collect();
    json!({"id": id, "role": "user", "content": "(testo interno del risveglio)", "timestamp": iso(at), "blocks": blocks})
}


/// Come `Harness::new`, ma l'ingresso del motore resta anche in un file suo (`$f`): due giri in parallelo non si pestano.
fn harness_parallel(name: &str, engine: &str) -> Harness {
    device_in_rome(); // gli orari di questo file sono scritti a Roma
    let dir = std::env::temp_dir().join(format!("jc-wake-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let db = store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
    let script = format!(
        "export JARVIS_CHANNELS_HOME='{d}' BIN='{b}'; f=$(mktemp '{d}'/in.XXXXXX); cat > \"$f\"; n=0; while ! (set -C; cat \"$f\" > '{d}'/call.$n) 2>/dev/null; do n=$((n+1)); done; {engine}",
        d = dir.display(),
        b = BIN
    );
    let outbox = Arc::new(Outbox::new(db.clone(), HashMap::new(), None));
    let queue = TurnQueue::new(db.clone(), outbox, TurnConfig { cmd: vec!["/bin/sh".into(), "-c".into(), script], max_seconds: 20 }, Rules::default());
    let probe = FakeProbe::new();
    queue.set_probe(probe.clone());
    Harness { db, queue, probe, dir }
}


/// Tutti i testi dati al motore (i file `in.*` di `harness_parallel`, uno per giro, anche in parallelo).
fn engine_inputs(h: &Harness) -> Vec<String> {
    let mut out: Vec<String> = std::fs::read_dir(&h.dir).unwrap().flatten()
        .filter(|e| e.file_name().to_string_lossy().starts_with("in."))
        .map(|e| std::fs::read_to_string(e.path()).unwrap()).collect();
    out.sort();
    out
}

fn round_notes(h: &Harness) -> Vec<(String, String)> {
    let c = h.db.lock().unwrap();
    let mut q = c.prepare("SELECT what, detail FROM log WHERE what IN ('testo_finale_privato', 'ospite_senza_risposta') ORDER BY rowid").unwrap();
    q.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().map(Result::unwrap).collect()
}

fn main_chat(h: &Harness) {
    h.queue.set_main_chat(Some(Deliver { channel: "whatsapp".into(), chat: "principale".into(), thread: None }));
}

// ---------- (c) il ripiego: un `jc s` dello stesso turno su un ALTRO lavoro copre il guasto ----------

/// Gruppo del proprietario a invio esplicito, chat principale altrove. Lo stesso turno ha lanciato p1 (copia) e q1 (build).
/// p1 fallisce alle +5; alle +5:30 l'agente manda con `jc s` (turno dello stesso lavoro) l'esito di q1, che non dice niente
/// di p1. Alla sveglia di p1 e al giro l'agente dice NO_REPLY: del guasto di p1 nessuno ha detto niente.
#[tokio::test]
async fn a_send_of_the_same_turn_about_another_job_hides_the_fallback() {
    let h = Harness::new("g4-a", "printf NO_REPLY");
    main_chat(&h);
    let p1 = h.job("77", "group", &owner_group(), "command", "p1", "copia dei siti");
    let turn = turn_of(&h, p1);
    h.agent_sent(turn, "77", "th1", day() + 5 * MIN + 30_000);
    h.probe.scripts.lock().unwrap().as_object_mut().unwrap().insert("scripts".into(), json!([script("p1", "error", Some(255), day())]));
    h.set_messages(vec![wake_exit("w1", "p1", day() + 6 * MIN), answer("a1", "w1", Some("done"), "NO_REPLY", day() + 6 * MIN)]);
    h.tick(day() + 8 * MIN).await;
    h.tick(day() + 9 * MIN).await;
    dump_round(&h, "g4-a");
    let rows = outbox_rows(&h);
    assert_eq!(h.calls().len(), 1, "{:?}", h.calls());
    assert_eq!(rows.iter().filter(|r| r.0 == "principale").count(), 1, "il proprietario non sa del guasto di p1: {rows:?}");
    h.done();
}

/// Lo stesso con il flusso vero: q1 (stesso turno) finisce bene, l'agente nel giro «esito» manda l'esito di q1 con `jc s`;
/// nello stesso tick il giro del guasto di p1 (l'agente ci pensa due secondi) risponde NO_REPLY.
#[tokio::test]
async fn the_outcome_round_of_a_sibling_job_hides_the_fallback() {
    let engine = "if grep -q 'Non hai mandato niente' \"$f\"; then \"$BIN\" s 'la build è pronta'; else sleep 2; printf NO_REPLY; fi";
    let h = harness_parallel("g4-a2", engine);
    main_chat(&h);
    let p1 = h.job("77", "group", &owner_group(), "command", "p1", "copia dei siti");
    let turn = turn_of(&h, p1);
    job_on_turn(&h, turn, "77", "group", &owner_group(), "q1", "build del sito", day());
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [script("p1", "error", Some(255), day()), script("q1", "done", Some(0), day())]});
    h.set_messages(vec![
        wake_exit("w1", "p1", day() + 5 * MIN + 10_000),
        answer("a1", "w1", Some("done"), "NO_REPLY", day() + 5 * MIN + 10_000),
        wake_exit("wq", "q1", day() + 5 * MIN + 50_000),
        answer("aq", "wq", Some("done"), "Build pronta.", day() + 5 * MIN + 50_000),
    ]);
    h.tick(day() + 7 * MIN).await;
    h.tick(day() + 8 * MIN).await;
    dump_round(&h, "g4-a2");
    let inputs = engine_inputs(&h);
    for (i, c) in inputs.iter().enumerate() {
        eprintln!("[g4-a2] ingresso {i}: {}", c.chars().take(160).collect::<String>());
    }
    eprintln!("[g4-a2] note: {:?} segni p1: {:?}", round_notes(&h), marks(&h, p1));
    assert_eq!(inputs.len(), 2, "due giri: quello del guasto di p1 e quello dell'esito di q1");
    assert!(inputs.iter().any(|c| c.contains("NO_REPLY qui non è ammesso") && c.contains("copia dei siti")), "il giro del guasto di p1 non c'è stato");
    let rows = outbox_rows(&h);
    assert!(rows.iter().any(|r| r.2.contains("build è pronta")), "l'esito di q1 non è partito: {rows:?}");
    assert_eq!(rows.iter().filter(|r| r.0 == "principale").count(), 1, "il proprietario non sa del guasto di p1: {rows:?}");
    h.done();
}

/// Controllo di zz_g4_a: lo stesso `jc s` ma di un altro turno: il ripiego parte (il test guarda la cosa giusta).
#[tokio::test]
async fn a_send_of_another_turn_does_not_hide_the_fallback() {
    let h = Harness::new("g4-a-ctl", "printf NO_REPLY");
    main_chat(&h);
    h.job("77", "group", &owner_group(), "command", "p1", "copia dei siti");
    h.agent_sent(4242, "77", "th1", day() + 5 * MIN + 30_000);
    h.probe.scripts.lock().unwrap().as_object_mut().unwrap().insert("scripts".into(), json!([script("p1", "error", Some(255), day())]));
    h.set_messages(vec![wake_exit("w1", "p1", day() + 6 * MIN), answer("a1", "w1", Some("done"), "NO_REPLY", day() + 6 * MIN)]);
    h.tick(day() + 8 * MIN).await;
    h.tick(day() + 9 * MIN).await;
    assert_eq!(outbox_rows(&h).iter().filter(|r| r.0 == "principale").count(), 1, "{:?}", outbox_rows(&h));
    h.done();
}

// ---------- (a) catene: un risveglio che chiude due guasti, ciascuno rilanciato ----------

/// Privato del proprietario. p1 e q1 (lavori diversi) falliscono insieme; Topics li sveglia con un solo risveglio e l'agente
/// rilancia entrambi (p2 per p1, q2 per q1) e dice NO_REPLY. Ogni rilancio è il tentativo 2 della SUA catena. Poi q2
/// fallisce: è il secondo tentativo di q1, non il terzo di p1.
#[tokio::test]
async fn one_wake_two_failures_each_relaunched_private() {
    let h = Harness::new("g4-b", "printf NO_REPLY");
    let p1 = h.owner_job("p1", "copia dei siti");
    let q1 = h.owner_job("q1", "copia del database");
    let s = |n: &str, st: &str, ex: Option<i64>, at: i64| script(n, st, ex, at);
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [s("p1", "error", Some(255), day()), s("q1", "error", Some(255), day())]});
    h.tick(day() + 5 * MIN + 30_000).await;
    let (t2, u2) = (day() + 6 * MIN + 5_000, day() + 6 * MIN + 8_000);
    *h.probe.scripts.lock().unwrap() =
        json!({"scripts": [s("p1", "error", Some(255), day()), s("q1", "error", Some(255), day()), s("p2", "running", None, t2), s("q2", "running", None, u2)]});
    let mut msgs = vec![wake_exits("w1", &["p1", "q1"], day() + 6 * MIN), relaunch_call("p2", "p1", t2), relaunch_call("q2", "q1", u2), answer("a1", "w1", Some("done"), "NO_REPLY", day() + 6 * MIN)];
    h.set_messages(msgs.clone());
    h.tick(day() + 7 * MIN).await;
    dump_round(&h, "g4-b/1");
    let chain = chain_of(&h);
    eprintln!("[g4-b] p1={p1} q1={q1} catena={chain:?}");
    // q2 fallisce; sveglia, NO_REPLY
    *h.probe.scripts.lock().unwrap() =
        json!({"scripts": [s("p1", "error", Some(255), day()), s("q1", "error", Some(255), day()), s("p2", "running", None, t2), s("q2", "error", Some(255), u2)]});
    h.tick(day() + 14 * MIN).await;
    msgs.extend([wake_exit("w2", "q2", day() + 15 * MIN), answer("a2", "w2", Some("done"), "NO_REPLY", day() + 15 * MIN)]);
    h.set_messages(msgs);
    h.tick(day() + 16 * MIN).await;
    dump_round(&h, "g4-b/2");
    let chain = chain_of(&h);
    let q2 = chain.iter().find(|j| j.0 == "q2").unwrap();
    let p2 = chain.iter().find(|j| j.0 == "p2").unwrap();
    assert_eq!((p2.2, p2.3), (p1, 2), "p2 è il secondo tentativo di p1: {chain:?}");
    assert_eq!((q2.2, q2.3), (q1, 2), "q2 è il secondo tentativo di q1, non di p1: {chain:?}");
    let last = h.calls().last().cloned().unwrap_or_default();
    assert!(last.contains("secondo tentativo"), "il guasto di q2 è il secondo tentativo di q1, il giro dice: {last}");
    h.done();
}

/// Lo stesso nel gruppo del proprietario a invio esplicito: i due giri del guasto partono dal tick. Nessuno dei due deve
/// dire «rilancialo ora»: entrambi i lavori sono già stati rilanciati.
#[tokio::test]
async fn one_wake_two_failures_each_relaunched_explicit_group() {
    let h = harness_parallel("g4-b2", "printf NO_REPLY");
    let p1 = h.job("77", "group", &owner_group(), "command", "p1", "copia dei siti");
    let q1 = h.job("77", "group", &owner_group(), "command", "q1", "copia del database");
    let s = |n: &str, st: &str, ex: Option<i64>, at: i64| script(n, st, ex, at);
    let (t2, u2) = (day() + 6 * MIN + 5_000, day() + 6 * MIN + 8_000);
    *h.probe.scripts.lock().unwrap() =
        json!({"scripts": [s("p1", "error", Some(255), day()), s("q1", "error", Some(255), day()), s("p2", "running", None, t2), s("q2", "running", None, u2)]});
    h.set_messages(vec![wake_exits("w1", &["p1", "q1"], day() + 6 * MIN), relaunch_call("p2", "p1", t2), relaunch_call("q2", "q1", u2), answer("a1", "w1", Some("done"), "NO_REPLY", day() + 6 * MIN)]);
    h.tick(day() + 7 * MIN).await;
    dump_round(&h, "g4-b2");
    let chain = chain_of(&h);
    let calls = engine_inputs(&h);
    for (i, c) in calls.iter().enumerate() {
        eprintln!("[g4-b2] ingresso {i}: {c}");
    }
    assert_eq!(calls.len(), 2, "{calls:?}");
    assert!(calls.iter().all(|c| !c.contains("rilancialo ora")), "un lavoro già rilanciato si sente dire «rilancialo ora»: {calls:?}");
    let q2 = chain.iter().find(|j| j.0 == "q2").unwrap();
    let p2 = chain.iter().find(|j| j.0 == "p2").unwrap();
    assert!(p2.2 != q2.2, "i rilanci di due lavori diversi nella stessa catena: p1={p1} q1={q1} {chain:?}");
    h.done();
}

// ---------- (b) il testo: «hai già rilanciato, aspetta che finisca» quando il rilancio è già fallito ----------

/// Privato. p1 fallisce (❌). Rispondendo alla sveglia l'agente rilancia p2, che fallisce subito (rete ancora giù), e dice
/// NO_REPLY. Il tick registra p2 già fallito e dà il giro del guasto di p1: non può dirgli «aspetta che finisca».
#[tokio::test]
async fn relaunch_already_failed_when_the_round_is_given_private() {
    let h = Harness::new("g4-c", "printf NO_REPLY");
    let id = h.owner_job("p1", "copia dei siti");
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [script("p1", "error", Some(255), day())]});
    h.tick(day() + 5 * MIN + 30_000).await;
    let t2 = day() + 6 * MIN + 5_000;
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [script("p1", "error", Some(255), day()), script_ended("p2", "error", Some(255), t2, Some(t2 + 3_000))]});
    h.set_messages(vec![wake_exit("w1", "p1", day() + 6 * MIN), relaunch_call("p2", "p1", t2), answer("a1", "w1", Some("done"), "NO_REPLY", day() + 6 * MIN)]);
    h.tick(day() + 7 * MIN).await;
    dump_round(&h, "g4-c");
    let chain = chain_of(&h);
    assert_eq!(chain.iter().find(|j| j.0 == "p2").map(|j| (j.1.clone(), j.2, j.3)), Some(("failed".to_string(), id, 2)), "{chain:?}");
    // il seguito, per la diagnosi: cosa sa il proprietario del guasto di p2 senza un risveglio suo
    for m in [8, 9, 20, 40] {
        h.tick(day() + m * MIN).await;
    }
    dump_round(&h, "g4-c/dopo");
    let calls = h.calls();
    assert!(!calls[0].contains("aspetta che finisca"), "p2 è già fallito ma il giro dice: {}", calls[0]);
    h.done();
}

/// Gruppo del proprietario a invio esplicito, di notte. p1 fallisce alle 22:05; rispondendo alla sveglia l'agente rilancia p2,
/// che fallisce alle 22:30 (sveglia, NO_REPLY). Alle 8 il giro del guasto di p1 non può dire «aspetta che finisca».
#[tokio::test]
async fn night_relaunch_already_failed_by_the_morning_round() {
    let h = Harness::new("g4-c2", "printf NO_REPLY");
    let id = h.job("77", "group", &owner_group(), "command", "p1", "copia dei siti");
    let start = utc(20, 0); // 21:00 di Roma
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET started = ?2, registered = ?3 WHERE id = ?1", (id, start, start + MIN)).unwrap();
    let (f1, t2, f2) = (start + 65 * MIN, start + 66 * MIN + 10_000, start + 90 * MIN);
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [script_ended("p1", "error", Some(255), start, Some(f1)), script_ended("p2", "error", Some(255), t2, Some(f2))]});
    h.set_messages(vec![
        wake_exit("w1", "p1", start + 66 * MIN),
        relaunch_call("p2", "p1", t2),
        answer("a1", "w1", Some("done"), "NO_REPLY", start + 66 * MIN),
        wake_exit("w2", "p2", f2 + 30_000),
        answer("a2", "w2", Some("done"), "NO_REPLY", f2 + 30_000),
    ]);
    h.tick(start + 66 * MIN).await;
    h.tick(f2 + MIN).await;
    assert!(h.calls().is_empty(), "di notte niente giri: {:?}", h.calls());
    let morning = Utc.with_ymd_and_hms(2026, 11, 5, 7, 1, 0).unwrap().timestamp_millis();
    for m in 0..4 {
        h.tick(morning + m * MIN).await;
    }
    dump_round(&h, "g4-c2");
    let calls = h.calls();
    assert!(!calls.is_empty());
    assert!(calls.iter().all(|c| !c.contains("aspetta che finisca")), "p2 è fallito alle 22:30, il giro del mattino dice: {calls:?}");
    h.done();
}

// ---------- (a)+(b) catena di quattro con i rilanci fatti dentro i giri del tick (gruppo a invio esplicito) ----------

/// p1 fallisce: il giro offre il rilancio e l'agente rilancia p2 nel giro. p2 fallisce: il giro dice «secondo tentativo,
/// non rilanciarlo»; l'agente rilancia lo stesso (p3). p3 fallisce, rilancia ancora (p4); p4 fallisce. La catena conta
/// 1, 2, 3, 4 e ogni giro dice il suo tentativo.
#[tokio::test]
async fn chain_of_four_relaunched_inside_the_rounds_explicit_group() {
    let h = Harness::new("g4-d", "printf NO_REPLY");
    let id = h.job("77", "group", &owner_group(), "command", "p1", "copia dei siti");
    let mut rows = vec![script("p1", "error", Some(255), day())];
    let mut msgs = vec![wake_exit("w1", "p1", day() + 6 * MIN), answer("a1", "w1", Some("done"), "NO_REPLY", day() + 6 * MIN)];
    let names = ["p2", "p3", "p4"];
    let mut t = day() + 7 * MIN;
    for (i, next) in names.iter().enumerate() {
        // ciò che l'agente rilancia DURANTE il giro di questo tick (ora vera, fra 2 s)
        let at = store::now_ms() + 2_000;
        msgs.push(relaunch_call(next, if i == 0 { "p1" } else { names[i - 1] }, at));
        let mut now_rows = rows.clone();
        now_rows.push(script(next, "running", None, at));
        *h.probe.scripts.lock().unwrap() = json!({ "scripts": now_rows });
        h.set_messages(msgs.clone());
        h.tick(t).await;
        // il rilancio fallisce; Topics sveglia, NO_REPLY
        rows.push(script_ended(next, "error", Some(255), at, Some(at + 1_000)));
        let w = format!("w{}", i + 2);
        msgs.extend([wake_exit(&w, next, t + 2 * MIN), answer(&format!("a{}", i + 2), &w, Some("done"), "NO_REPLY", t + 2 * MIN)]);
        t += 10 * MIN;
    }
    *h.probe.scripts.lock().unwrap() = json!({ "scripts": rows });
    h.set_messages(msgs);
    h.tick(t).await;
    h.tick(t + MIN).await;
    dump_round(&h, "g4-d");
    let chain = chain_of(&h);
    assert_eq!(chain.iter().map(|j| (j.2, j.3)).collect::<Vec<_>>(), [(id, 1), (id, 2), (id, 3), (id, 4)], "{chain:?}");
    let calls = h.calls();
    assert_eq!(calls.len(), 4, "un giro per guasto: {calls:?}");
    assert!(calls[0].contains("rilancialo ora"), "{}", calls[0]);
    assert!(calls[1].contains("secondo tentativo") && !calls[1].contains("rilancialo ora"), "{}", calls[1]);
    assert!(calls[2].contains("terzo tentativo") && !calls[2].contains("rilancialo ora"), "{}", calls[2]);
    assert!(calls[3].contains("4° tentativo") && !calls[3].contains("rilancialo ora"), "{}", calls[3]);
    h.done();
}

// ---------- (d) la risposta al risveglio sotto quota (Topics scrive i suoi guasti come testo della risposta) ----------

/// Lavoro di un gruppo lanciato da Jarvis (`jarvis:`, non del proprietario, risposta normale): il comando finisce bene, ma
/// Topics è senza quota e la risposta al risveglio è il suo avviso (come il 04/11, vedi `engine::finish_text`). Nessuno nel
/// gruppo ha scritto: non deve arrivargli niente.
#[tokio::test]
async fn wake_reply_under_quota_in_a_group() {
    let mut bad = vec![];
    for (tag, text) in [
        ("finestra", "⚠️ API 429: usage window exhausted, resets at 2026-11-08T09:00:00.064Z"),
        ("credito", "⚠️ API 400: {\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"Your credit balance is too low to access the Anthropic API.\"}}"),
    ] {
        let h = Harness::new(&format!("g4-e-{tag}"), "printf NO_REPLY");
        let meta = Meta { agent: "main".into(), owner: false, chat_title: "Gruppo".into(), ..Default::default() };
        h.job("g", "group", &meta, "command", "p1", "copia dei siti");
        finished_with_wake(&h, "p1", text);
        h.tick(day() + 7 * MIN).await;
        dump_round(&h, &format!("g4-e-{tag}"));
        let rows = outbox_rows(&h);
        bad.extend(rows.into_iter().filter(|r| r.0 == "g").map(|r| format!("[{tag}] {r:?}")));
        h.done();
    }
    assert!(bad.is_empty(), "agli ospiti, che non hanno scritto, va una riga di quota: {bad:?}");
}

// ---------- agente che sparisce e torna ----------

/// Gruppo del proprietario a invio esplicito: l'agente sparisce alle 23, torna in corso alle 23:30, finisce alle 2 col suo
/// risveglio. Di notte niente; alle 8 un giro solo per l'esito vero, mai «finito» prima.
#[tokio::test]
async fn agent_gone_and_back_across_the_night() {
    let h = Harness::new("g4-f", "printf NO_REPLY");
    let id = h.job("77", "group", &owner_group(), "agent", "a1", "ricerca");
    let start = utc(21, 30); // 22:30 di Roma
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET started = ?2, registered = ?3 WHERE id = ?1", (id, start, start + MIN)).unwrap();
    let row = |state: &str| json!({"kind": "agent", "id": "a1", "name": "ricerca", "state": state, "startedAt": iso(start)});
    *h.probe.live.lock().unwrap() = json!({"rows": [row("working")]});
    h.tick(start + 10 * MIN).await;
    *h.probe.live.lock().unwrap() = json!({"rows": []});
    for m in 30..=45 {
        h.tick(start + m * MIN).await;
    }
    assert_eq!(h.state(id).0, "ended");
    *h.probe.live.lock().unwrap() = json!({"rows": [row("working")]});
    h.tick(start + 60 * MIN).await;
    assert_eq!(h.state(id).0, "running");
    let end = start + 210 * MIN; // 02:00 di Roma
    *h.probe.live.lock().unwrap() = json!({"rows": [{"kind": "agent", "id": "a1", "name": "ricerca", "state": "ended", "startedAt": iso(start), "endedAt": iso(end)}]});
    h.set_messages(vec![wake_agents("w9", &["a1"], end), answer("b9", "w9", Some("done"), "Esito vero della ricerca", end)]);
    h.tick(end + MIN).await;
    h.tick(end + 20 * MIN).await;
    assert!(h.calls().is_empty(), "di notte niente: {:?}", h.calls());
    let morning = Utc.with_ymd_and_hms(2026, 11, 5, 7, 1, 0).unwrap().timestamp_millis();
    h.tick(morning).await;
    h.tick(morning + MIN).await;
    dump_round(&h, "g4-f");
    let calls = h.calls();
    assert_eq!(calls.len(), 1, "{calls:?}");
    assert!(calls[0].contains("Non hai mandato niente"), "{}", calls[0]);
    assert_eq!(h.state(id).0, "closed");
    assert!(outbox_rows(&h).is_empty(), "{:?}", outbox_rows(&h));
    h.done();
}

// ---------- il legame è esplicito: solo `retry_of` mette un lavoro nella catena di un guasto ----------

/// Due guasti nello stesso risveglio (p1, q1); l'agente rilancia tutti e due, ma dichiara solo il rilancio di q1. p2 non
/// dichiara niente: è il primo tentativo di una catena sua, anche se è nato nella stessa risposta e subito prima di q2. Un
/// `retry_of` verso un lavoro che il registro non conosce non lega niente. Il secondo guasto di q2 è il suo secondo tentativo.
#[tokio::test]
async fn only_a_declared_relaunch_joins_the_chain_when_one_wake_closes_two_failures() {
    let h = Harness::new("retry-of", "printf NO_REPLY");
    let (p1, q1) = (h.owner_job("p1", "copia dei siti"), h.owner_job("q1", "copia del database"));
    let s = |n: &str, st: &str, ex: Option<i64>, at: i64| script(n, st, ex, at);
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [s("p1", "error", Some(255), day()), s("q1", "error", Some(255), day())]});
    h.tick(day() + 5 * MIN + 30_000).await;
    let (t2, u2) = (day() + 6 * MIN + 5_000, day() + 6 * MIN + 8_000);
    *h.probe.scripts.lock().unwrap() =
        json!({"scripts": [s("p1", "error", Some(255), day()), s("q1", "error", Some(255), day()), s("p2", "running", None, t2), s("q2", "running", None, u2)]});
    let mut msgs = vec![wake_exits("w1", &["p1", "q1"], day() + 6 * MIN), relaunch_call("q2", "q1", u2), answer("a1", "w1", Some("done"), "NO_REPLY", day() + 6 * MIN)];
    h.set_messages(msgs.clone());
    h.tick(day() + 7 * MIN).await;
    let chain = chain_of(&h);
    assert_eq!(chain[2], ("p2".to_string(), "running".to_string(), 3, 1), "p2 non dichiara niente: catena sua, {chain:?}");
    assert_eq!(chain[3], ("q2".to_string(), "running".to_string(), q1, 2), "q2 dichiara q1: {chain:?}");
    let _ = p1;
    // lo stesso rilancio dichiarato verso un id che non esiste non lega niente
    msgs[1] = relaunch_call("q2", "nessuno", u2);
    let h2 = Harness::new("retry-of-unknown", "printf NO_REPLY");
    h2.owner_job("q1", "copia del database");
    *h2.probe.scripts.lock().unwrap() = json!({"scripts": [s("q1", "error", Some(255), day()), s("q2", "running", None, u2)]});
    h2.set_messages(vec![wake_exit("w1", "q1", day() + 6 * MIN), msgs[1].clone(), answer("a1", "w1", Some("done"), "NO_REPLY", day() + 6 * MIN)]);
    h2.tick(day() + 7 * MIN).await;
    assert_eq!(chain_of(&h2)[1], ("q2".to_string(), "running".to_string(), 2, 1), "{:?}", chain_of(&h2));
    h2.done();
    // q2 fallisce: è il suo secondo tentativo, e il giro dice di non ritentare ancora
    *h.probe.scripts.lock().unwrap() =
        json!({"scripts": [s("p1", "error", Some(255), day()), s("q1", "error", Some(255), day()), s("p2", "running", None, t2), s("q2", "error", Some(255), u2)]});
    h.tick(day() + 14 * MIN).await;
    msgs[1] = relaunch_call("q2", "q1", u2);
    msgs.extend([wake_exit("w2", "q2", day() + 15 * MIN), answer("a2", "w2", Some("done"), "NO_REPLY", day() + 15 * MIN)]);
    h.set_messages(msgs);
    h.tick(day() + 16 * MIN).await;
    let last = h.calls().last().cloned().unwrap_or_default();
    assert!(last.contains("secondo tentativo") && !last.contains("rilancialo ora"), "{last}");
    h.done();
}

/// Il giro del guasto dà all'agente l'id del lavoro e dice di passarlo come `retry_of` se rilancia.
#[tokio::test]
async fn the_failure_round_tells_the_agent_the_id_to_pass_as_retry_of() {
    let h = Harness::new("retry-of-text", "printf NO_REPLY");
    h.owner_job("proc-9f3a21x", "copia dei siti");
    h.probe.scripts.lock().unwrap().as_object_mut().unwrap().insert("scripts".into(), json!([script("proc-9f3a21x", "error", Some(255), day())]));
    h.set_messages(vec![wake_exit("w1", "proc-9f3a21x", day() + 6 * MIN), answer("a1", "w1", Some("done"), "NO_REPLY", day() + 6 * MIN)]);
    h.tick(day() + 8 * MIN).await;
    let calls = h.calls();
    assert_eq!(calls.len(), 1, "{calls:?}");
    assert!(calls[0].contains("retry_of=proc-9f3a21x") && calls[0].contains("rilancialo ora"), "{}", calls[0]);
    h.done();
}

/// Un rilancio già fallito non conta come vivo: il giro non dice «aspetta che finisca» e non ne offre un altro.
#[tokio::test]
async fn a_relaunch_that_already_failed_is_neither_waited_for_nor_offered_again() {
    let h = Harness::new("retry-failed", "printf NO_REPLY");
    h.owner_job("p1", "copia dei siti");
    let t2 = day() + 6 * MIN + 5_000;
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [script("p1", "error", Some(255), day()), script_ended("p2", "error", Some(255), t2, Some(t2 + 3_000))]});
    h.set_messages(vec![wake_exit("w1", "p1", day() + 6 * MIN), relaunch_call("p2", "p1", t2), answer("a1", "w1", Some("done"), "NO_REPLY", day() + 6 * MIN)]);
    h.tick(day() + 7 * MIN).await;
    let first = h.calls().first().cloned().unwrap_or_default();
    assert!(first.contains("anche il rilancio è fallito") && !first.contains("aspetta che finisca") && !first.contains("rilancialo ora"), "{first}");
    h.done();
}

/// La risposta al risveglio nel privato del proprietario è un guasto di Topics (quota, API): il lavoro è finito bene, e il
/// proprietario legge al massimo una riga neutra, mai il testo dell'errore. Se il lavoro è fallito ha già avuto la sua riga.
#[tokio::test]
async fn a_service_error_as_the_wake_reply_never_reaches_the_owner_as_text() {
    for text in ["⚠️ API 429: usage window exhausted, resets at 2026-11-08T09:00:00.064Z", "❌ Non riesco a rispondere: il servizio AI segnala credito finito."] {
        let h = Harness::new("quota-dm", "printf mai");
        h.owner_job("p1", "build sito");
        finished_with_wake(&h, "p1", text);
        h.tick(day() + 7 * MIN).await;
        assert_eq!(h.texts(), ["✅ build sito: finito"], "{text}");
        h.done();
    }
    let h = Harness::new("quota-dm-failed", "printf mai");
    h.owner_job("p1", "build sito");
    h.probe.scripts.lock().unwrap().as_object_mut().unwrap().insert("scripts".into(), json!([script("p1", "error", Some(1), day())]));
    h.set_messages(vec![wake_exit("w1", "p1", day() + 6 * MIN), answer("a1", "w1", Some("done"), "⚠️ API 429: usage window exhausted", day() + 6 * MIN)]);
    h.tick(day() + 7 * MIN).await;
    assert!(h.texts().iter().all(|t| !t.contains("429")), "{:?}", h.texts());
    h.done();
}


// ======================= il legame letto come lo serve Topics, i rilanci riusciti, l'esito già mandato (giro 5) =======================

/// Un gruppo di ospiti dove il testo finale parte da solo (non a invio esplicito, non del proprietario).
fn open_guest_group() -> Meta {
    Meta { agent: "main".into(), owner: false, explicit_send_only: false, chat_title: "Gruppo".into(), ..Default::default() }
}

/// Sposta un lavoro a un'altra ora (partenza e registrazione a fine turno).
fn move_job(h: &Harness, id: i64, started: i64) {
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET started = ?2, registered = ?3 WHERE id = ?1", (id, started, started + MIN)).unwrap();
}

/// I giri del guasto di un lavoro: gli ingressi del motore che lo nominano e portano la riga del guasto.
fn failure_rounds(h: &Harness, label: &str) -> Vec<String> {
    engine_inputs(h).into_iter().filter(|c| c.contains(label) && (c.contains("NO_REPLY qui non è ammesso") || c.contains("è fallito") || c.contains("interrotto"))).collect()
}

/// `retries_in` reads `retry_of` from the call as Topics serves it (outcome only in `detail.output`) and from the raw form
/// (outcome in `toolCall.result`). On the first one it read `{}`: 4 relaunches out of 4 stayed out of their chain.
#[test]
fn the_declared_relaunch_is_read_from_the_result_wherever_topics_puts_it() {
    let wire = json!({"messages": [{"role": "assistant", "blocks": [run_command_block("p2", Some("p1"))]}]});
    assert!(wire["messages"][0]["blocks"][0]["toolCall"]["result"].is_null(), "la forma di Topics non ha toolCall.result");
    assert_eq!(jarvis_channels::launch::retries_in(&wire).get("p2").map(String::as_str), Some("p1"));
    let mut old = run_command_block("p3", Some("p2"));
    let result = old["toolCall"]["detail"]["output"].clone();
    old["toolCall"].as_object_mut().unwrap().remove("detail");
    old["toolCall"]["result"] = result;
    let old = json!({"messages": [{"role": "assistant", "blocks": [old]}]});
    assert_eq!(jarvis_channels::launch::retries_in(&old).get("p3").map(String::as_str), Some("p2"));
    // senza retry_of non lega niente
    let none = json!({"messages": [{"role": "assistant", "blocks": [run_command_block("p4", None)]}]});
    assert!(jarvis_channels::launch::retries_in(&none).is_empty());
}

/// Due guasti nello stesso risveglio (p1, q1), tutti e due rilanciati rispondendo, con `retry_of` esplicito e le chiamate come
/// le serve Topics: ogni rilancio entra nella catena del suo guasto (radice e tentativo 2), nessuno in quella dell'altro, e
/// nessun giro offre un altro rilancio.
#[tokio::test]
async fn two_failures_one_wake_each_declared_relaunch_joins_its_own_chain() {
    let h = harness_parallel("two-declared", "printf NO_REPLY");
    let p1 = h.job("77", "group", &owner_group(), "command", "p1", "copia dei siti");
    let turn = turn_of(&h, p1);
    let q1 = job_on_turn(&h, turn, "77", "group", &owner_group(), "q1", "copia del database", day());
    let (t2, u2) = (day() + 6 * MIN + 5_000, day() + 6 * MIN + 8_000);
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [
        script("p1", "error", Some(255), day()), script("q1", "error", Some(255), day()),
        script("p2", "running", None, t2), script("q2", "running", None, u2)]});
    h.set_messages(vec![
        wake_exits("w1", &["p1", "q1"], day() + 6 * MIN),
        answer_with_calls("a1", "w1", vec![run_command_block("p2", Some("p1")), run_command_block("q2", Some("q1"))], "Rilanciate tutte e due le copie.", day() + 6 * MIN),
    ]);
    h.tick(day() + 8 * MIN).await;
    h.tick(day() + 9 * MIN).await;
    let chain = chain_of(&h);
    assert_eq!(chain[2], ("p2".to_string(), "running".to_string(), p1, 2), "{chain:?}");
    assert_eq!(chain[3], ("q2".to_string(), "running".to_string(), q1, 2), "{chain:?}");
    let offered = engine_inputs(&h).iter().filter(|c| c.contains("rilancialo ora")).count();
    assert_eq!(offered, 0, "{:?}", engine_inputs(&h));
    h.done();
}

/// Un lavoro lanciato rispondendo alla notifica, senza `retry_of` e con un comando diverso da quello fallito, non è nella catena
/// (non c'è modo di saperlo): il giro lo dice all'agente, che controlla i processi prima di lanciare un secondo rsync.
#[tokio::test]
async fn a_relaunch_without_retry_of_is_a_chain_of_its_own_and_the_round_asks_to_check_the_processes() {
    for (dm, name) in [(false, "no-retry-group"), (true, "no-retry-private")] {
        let h = Harness::new(name, "printf NO_REPLY");
        if dm {
            h.owner_job("p1", "copia dei siti");
        } else {
            h.job("77", "group", &owner_group(), "command", "p1", "copia dei siti");
        }
        let mut p2 = script("p2", "running", None, day() + 6 * MIN + 5_000);
        p2["command"] = json!("rsync -a altrove/ host:altrove/");
        *h.probe.scripts.lock().unwrap() = json!({"scripts": [script("p1", "error", Some(255), day()), p2]});
        if dm {
            h.tick(day() + 5 * MIN + 30_000).await;
        }
        h.set_messages(vec![wake_exit("w1", "p1", day() + 6 * MIN), answer_with_calls("a1", "w1", vec![run_command_block("p2", None)], "NO_REPLY", day() + 6 * MIN)]);
        h.tick(day() + 8 * MIN).await;
        assert_eq!(chain_of(&h)[1].3, 1, "senza retry_of p2 è il primo tentativo di una catena sua: {:?}", chain_of(&h));
        let rounds = h.calls();
        assert!(rounds.iter().any(|c| c.contains("list_processes") && c.contains("non rilanciarlo di nuovo")), "{name}: {rounds:?}");
        h.done();
    }
}

/// Il rilancio dichiarato è già finito bene quando arriva il giro del mattino (gruppo con ospiti, di notte): il giro non offre
/// un altro rilancio e non dice che è fallito.
#[tokio::test]
async fn night_a_relaunch_that_already_succeeded_is_not_offered_again_by_the_morning_round() {
    let h = harness_parallel("night-ok", "printf NO_REPLY");
    let id = h.job("77", "group", &owner_group(), "command", "p1", "copia dei siti");
    let start = utc(20, 0); // 21:00 di Roma
    move_job(&h, id, start);
    let (f1, t2, f2) = (start + 65 * MIN, start + 66 * MIN + 5_000, start + 90 * MIN);
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [script_ended("p1", "error", Some(255), start, Some(f1)), script_ended("p2", "done", Some(0), t2, Some(f2))]});
    h.set_messages(vec![
        wake_exit("w1", "p1", start + 66 * MIN),
        answer_with_calls("a1", "w1", vec![run_command_block("p2", Some("p1"))], "Ho rilanciato la copia.", start + 66 * MIN),
        wake_exit("w2", "p2", f2 + 30_000),
        answer("a2", "w2", Some("done"), "Copia completata.", f2 + 30_000),
    ]);
    h.tick(start + 67 * MIN).await;
    h.tick(f2 + MIN).await;
    let morning = Utc.with_ymd_and_hms(2026, 11, 5, 7, 1, 0).unwrap().timestamp_millis();
    for m in 0..3 {
        h.tick(morning + m * MIN).await;
    }
    let rounds = failure_rounds(&h, "copia dei siti");
    assert!(!rounds.is_empty(), "il guasto di p1 ha il suo giro: {:?}", engine_inputs(&h));
    assert!(rounds.iter().all(|c| !c.contains("rilancialo ora") && !c.contains("anche il rilancio è fallito") && c.contains("è finito senza errori")), "{rounds:?}");
    h.done();
}

/// Il rilancio riesce ed è già consegnato (il suo lavoro è `closed`) mentre il giro del guasto aspetta il suo turno: `closed` non
/// vuol dire fallito, il giro non dice «anche il rilancio è fallito». Un guasto vero consegnato resta un guasto.
#[tokio::test]
async fn a_relaunch_that_succeeded_and_was_delivered_is_not_called_failed() {
    // il giro dell'esito di q1 dura tre secondi; tutto il resto risponde subito
    let h = harness_parallel("closed-ok", "if grep -q 'Non hai mandato niente' \"$f\"; then sleep 3; fi; printf NO_REPLY");
    let p1 = h.job("77", "group", &owner_group(), "command", "p1", "copia dei siti");
    let turn = turn_of(&h, p1);
    job_on_turn(&h, turn, "77", "group", &owner_group(), "q1", "build del sito", day());
    let (t2, f2) = (day() + 7 * MIN + 5_000, day() + 7 * MIN + 20_000);
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [
        script_ended("p1", "error", Some(255), day(), Some(day() + 6 * MIN + 50_000)),
        script_ended("q1", "done", Some(0), day(), Some(day() + 5 * MIN)),
        script_ended("p2", "done", Some(0), t2, Some(f2))]});
    // giro 1: l'esito di q1 (risposta finita) e la sveglia di p1 con la risposta ancora in volo
    h.set_messages(vec![
        wake_exit("wq", "q1", day() + 6 * MIN),
        answer("aq", "wq", Some("done"), "Build pronta.", day() + 6 * MIN),
        wake_exit("w1", "p1", day() + 7 * MIN),
        answer("a1", "w1", None, "", day() + 7 * MIN),
    ]);
    h.queue.bg_tick(day() + 8 * MIN).await;
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    // giro 2: la risposta alla sveglia di p1 è finita (ha rilanciato p2, già finito bene) e la sveglia di p2 è consegnata
    h.set_messages(vec![
        wake_exit("wq", "q1", day() + 6 * MIN),
        answer("aq", "wq", Some("done"), "Build pronta.", day() + 6 * MIN),
        wake_exit("w1", "p1", day() + 7 * MIN),
        answer_with_calls("a1", "w1", vec![run_command_block("p2", Some("p1"))], "Ho rilanciato la copia.", day() + 7 * MIN),
        wake_exit("w2", "p2", day() + 7 * MIN + 40_000),
        answer("a2", "w2", Some("done"), "Copia completata.", day() + 7 * MIN + 40_000),
    ]);
    h.queue.bg_tick(day() + 9 * MIN).await;
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    h.queue.bg_tick(day() + 10 * MIN).await;
    h.queue.idle().await;
    let rounds = failure_rounds(&h, "copia dei siti");
    assert!(rounds.iter().all(|c| !c.contains("anche il rilancio è fallito") && !c.contains("rilancialo ora")), "{rounds:?}\n{:?}", chain_of(&h));
    h.done();
}

/// Di notte, in un gruppo di ospiti a testo libero, l'esito è già partito con un `jc s` di un altro turno prima delle 8 (un
/// ospite ha chiesto alle 7:50): alle 8 il testo della sveglia non parte una seconda volta.
#[tokio::test]
async fn night_the_outcome_already_sent_by_another_turn_is_not_sent_again_at_eight() {
    let h = Harness::new("night-dup", "printf NO_REPLY");
    let id = h.job("g", "group", &open_guest_group(), "command", "p1", "copia dei siti");
    let start = utc(22, 0); // 23:00 di Roma
    move_job(&h, id, start);
    let end = start + 60 * MIN;
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [script_ended("p1", "done", Some(0), start, Some(end))]});
    h.set_messages(vec![wake_exit("w1", "p1", end + 30_000), answer("a1", "w1", Some("done"), "Copiati 120 file, tutto a posto.", end + 30_000)]);
    h.tick(end + MIN).await;
    let asked = Utc.with_ymd_and_hms(2026, 11, 5, 6, 50, 0).unwrap().timestamp_millis();
    h.agent_sent(999, "g", "th1", asked);
    let morning = Utc.with_ymd_and_hms(2026, 11, 5, 7, 1, 0).unwrap().timestamp_millis();
    h.tick(morning).await;
    h.tick(morning + MIN).await;
    assert!(outbox_rows(&h).iter().all(|r| !(r.1.starts_with("bg:") && r.2.contains("120 file"))), "{:?}", outbox_rows(&h));
    // senza quel `jc s` il testo parte: il controllo guarda la cosa giusta
    let h2 = Harness::new("night-dup-ctl", "printf NO_REPLY");
    let id = h2.job("g", "group", &open_guest_group(), "command", "p1", "copia dei siti");
    move_job(&h2, id, start);
    *h2.probe.scripts.lock().unwrap() = json!({"scripts": [script_ended("p1", "done", Some(0), start, Some(end))]});
    h2.set_messages(vec![wake_exit("w1", "p1", end + 30_000), answer("a1", "w1", Some("done"), "Copiati 120 file, tutto a posto.", end + 30_000)]);
    h2.tick(end + MIN).await;
    h2.tick(morning).await;
    assert!(outbox_rows(&h2).iter().any(|r| r.1.starts_with("bg:") && r.2.contains("120 file")), "{:?}", outbox_rows(&h2));
    h.done();
    h2.done();
}



// ---------- Scenari della verifica del quinto giro (08/11), riprodotti dal verificatore e diventati test ----------
// Ogni giro in più ha il suo file d'ingresso (giri in parallelo non si pestano); ogni test stampa ciò che serve a leggere
// il caso quando è rosso.

fn zz6_owner_group() -> Meta {
    Meta { agent: "main".into(), owner: true, explicit_send_only: true, chat_title: "Famiglia".into(), ..Default::default() }
}

fn zz6_open_guest_group() -> Meta {
    Meta { agent: "main".into(), owner: false, explicit_send_only: false, chat_title: "Gruppo".into(), ..Default::default() }
}

/// Come `Harness::new`, ma ogni ingresso del motore resta in un file suo: giri in parallelo non si pestano.
fn zz6_harness(name: &str, engine: &str) -> Harness {
    let dir = std::env::temp_dir().join(format!("jc-zz6-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let db = store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
    let script = format!(
        "export JARVIS_CHANNELS_HOME='{d}' BIN='{b}'; f=$(mktemp '{d}'/in.XXXXXX); cat > \"$f\"; {engine}",
        d = dir.display(),
        b = BIN
    );
    let outbox = Arc::new(Outbox::new(db.clone(), HashMap::new(), None));
    let queue = TurnQueue::new(db.clone(), outbox, TurnConfig { cmd: vec!["/bin/sh".into(), "-c".into(), script], max_seconds: 20 }, Rules::default());
    let probe = FakeProbe::new();
    queue.set_probe(probe.clone());
    Harness { db, queue, probe, dir }
}

/// Gli ingressi dati al motore, in ordine di scrittura.
fn zz6_inputs(h: &Harness) -> Vec<String> {
    let mut v: Vec<(std::time::SystemTime, String)> = std::fs::read_dir(&h.dir)
        .unwrap()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().starts_with("in."))
        .map(|e| (e.metadata().unwrap().modified().unwrap(), std::fs::read_to_string(e.path()).unwrap()))
        .collect();
    v.sort_by_key(|x| x.0);
    v.into_iter().map(|x| x.1).collect()
}

fn zz6_rows(h: &Harness) -> Vec<(String, String, String)> {
    let c = h.db.lock().unwrap();
    let mut q = c.prepare("SELECT chat, origin, text FROM outbox ORDER BY id").unwrap();
    q.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap().map(Result::unwrap).collect()
}

/// (riferimento, stato, radice, tentativo). Su main la catena non esiste: radice = sé, tentativo 1.
fn zz6_chain(h: &Harness) -> Vec<(String, String, i64, i64)> {
    let c = h.db.lock().unwrap();
    let has = c.prepare("SELECT 1 FROM pragma_table_info('bg_jobs') WHERE name = 'root_job_id'").unwrap().exists([]).unwrap();
    let sql = if has { "SELECT ref, state, COALESCE(root_job_id, id), attempt FROM bg_jobs ORDER BY id" } else { "SELECT ref, state, id, 1 FROM bg_jobs ORDER BY id" };
    let mut q = c.prepare(sql).unwrap();
    q.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).unwrap().map(Result::unwrap).collect()
}

fn zz6_turn_of(h: &Harness, id: i64) -> i64 {
    h.db.lock().unwrap().query_row("SELECT turn_id FROM bg_jobs WHERE id = ?1", [id], |r| r.get(0)).unwrap()
}

fn zz6_job_on_turn(h: &Harness, turn_id: i64, chat: &str, chat_type: &str, meta: &Meta, reference: &str, label: &str, started: i64) -> i64 {
    let id = bg::register(
        &h.db,
        &NewJob {
            turn_id,
            key: &format!("whatsapp:{chat}"),
            channel: "whatsapp",
            chat,
            thread: Some("th1"),
            chat_type,
            topic_id: "T1",
            kind: "command",
            reference,
            label,
            eta_min: None,
            meta: &serde_json::to_string(meta).unwrap(),
            wakes: true,
            started,
        },
    )
    .unwrap();
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET registered = ?2 WHERE id = ?1", (id, started + MIN)).unwrap();
    id
}

fn zz6_move(h: &Harness, id: i64, started: i64) {
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET started = ?2, registered = ?3 WHERE id = ?1", (id, started, started + MIN)).unwrap();
}

fn zz6_script_ended(id: &str, status: &str, exit: Option<i64>, started: i64, completed: Option<i64>) -> Value {
    let mut s = script(id, status, exit, started);
    s["completedAt"] = completed.map_or(Value::Null, |c| json!(iso(c)));
    s
}

/// The `run_command` call as Topics serves it (outcome only in `detail.output`, `retry_of` only in the args).
fn zz6_run_block(process: &str, retry_of: Option<&str>) -> Value {
    let mut args = json!({"command": "rsync -a dir/ host:dir/", "description": "copy"});
    if let Some(r) = retry_of {
        args["retry_of"] = json!(r);
    }
    let result = format!("started · processId={process} · pid=4242 · this topic gets a message with the outcome when it ends, so you can end your turn");
    json!({"kind": "tool", "toolCall": {"id": format!("tc-{process}"), "name": "run_command", "args": args, "status": "success", "contentOffset": 0,
        "startedAt": 1, "endedAt": 2, "inputStreaming": false,
        "detail": {"type": "shell", "command": "rsync -a dir/ host:dir/", "description": "copy", "output": result}}})
}

fn zz6_answer_calls(id: &str, parent: &str, calls: Vec<Value>, text: &str, at: i64) -> Value {
    let mut a = answer(id, parent, Some("done"), text, at);
    let mut blocks = calls;
    blocks.push(json!({"kind": "text", "text": text}));
    a["blocks"] = json!(blocks);
    a
}

fn zz6_main_chat(h: &Harness) {
    h.queue.set_main_chat(Some(jarvis_channels::cron::Deliver { channel: "whatsapp".into(), chat: "principale".into(), thread: None }));
}

/// Un `jc s` di quel turno in quella chat, creato adesso (ora vera), come lo scrive `send_explicit`.
fn zz6_send_now(h: &Harness, turn: i64, chat: &str, text: &str) {
    h.db.lock()
        .unwrap()
        .execute(
            "INSERT INTO outbox (channel, chat, thread, text, origin, status, next_at, created) VALUES ('whatsapp', ?1, 'th1', ?2, ?3, 'pending', ?4, ?4)",
            (chat, text, format!("invio:{turn}"), store::now_ms()),
        )
        .unwrap();
}

fn zz6_dump(h: &Harness, tag: &str) {
    for (i, c) in zz6_inputs(h).iter().enumerate() {
        eprintln!("[{tag}] giro {i}: {}", c.replace('\n', " ").chars().take(700).collect::<String>());
    }
    eprintln!("[{tag}] catena: {:?}", zz6_chain(h));
    eprintln!("[{tag}] outbox: {:?}", zz6_rows(h));
}

fn zz6_fallbacks(h: &Harness, id: i64) -> usize {
    zz6_rows(h).iter().filter(|r| r.1 == format!("bg:{id}:guasto")).count()
}

// ---------- 1. lavori fratelli dello stesso turno: il `jc s` della sveglia del fratello arriva mentre il giro aspetta ----------

/// Gruppo del proprietario a invio esplicito, chat principale altrove. Lo stesso turno T ha lanciato p1 (copia) e q1 (build).
/// p1 fallisce; la risposta alla sua sveglia è NO_REPLY. Il giro del guasto di p1 parte; mentre aspetta (Topics è occupato con
/// la sveglia di q1, `engine.rs` riprova ogni 5 s sul 409 `stream_in_flight`) la risposta alla sveglia di q1 manda con
/// `jc s --turn T` «la build è pronta». Poi il giro di p1 risponde NO_REPLY. Di p1 nessuno ha detto niente.
#[tokio::test]
async fn a_sibling_wake_send_while_the_failure_round_waits_does_not_cover_the_fallback() {
    let mut out = vec![];
    for with_send in [true, false] {
        let h = zz6_harness(&format!("sib-{with_send}"), "sleep 2; printf NO_REPLY");
        zz6_main_chat(&h);
        let p1 = h.job("77", "group", &zz6_owner_group(), "command", "p1", "copia dei siti");
        let turn = zz6_turn_of(&h, p1);
        zz6_job_on_turn(&h, turn, "77", "group", &zz6_owner_group(), "q1", "build del sito", day());
        *h.probe.scripts.lock().unwrap() = json!({"scripts": [script("p1", "error", Some(255), day()), script("q1", "running", None, day())]});
        // la sveglia di q1 e la sua risposta, servite da Topics mentre il giro di p1 aspetta: l'invio cade nella sua finestra
        let real = store::now_ms();
        h.set_messages(vec![
            wake_exit("w1", "p1", day() + 6 * MIN),
            answer("a1", "w1", Some("done"), "NO_REPLY", day() + 6 * MIN),
            wake_exit("wq", "q1", real),
            answer("aq", "wq", Some("done"), "NO_REPLY", real),
        ]);
        h.queue.bg_tick(day() + 8 * MIN).await;
        if with_send {
            tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
            zz6_send_now(&h, turn, "77", "la build è pronta");
        }
        h.queue.idle().await;
        zz6_dump(&h, &format!("zz6-1 send={with_send}"));
        out.push((with_send, zz6_fallbacks(&h, p1)));
        h.done();
    }
    eprintln!("[zz6-1] (con l'invio del fratello, ripieghi su p1): {out:?}");
    assert_eq!(out, [(true, 1), (false, 1)], "[zz6-1] ripieghi su p1 (con invio del fratello, senza): {out:?}");
}

// ---------- 2. il rilancio fatto rispondendo alla sveglia, come dice la regola (engine.rs `work_rules`) ----------

/// Gruppo del proprietario a invio esplicito. La regola di sistema dice all'agente svegliato da un errore di rilanciare una
/// volta passando `retry_of=<processId del lavoro fallito>` (prima non lo nominava, e il legame non si formava mai). p1
/// fallisce, l'agente rilancia p2 con `retry_of=p1`; p2 fallisce, rilancia p3 con `retry_of=p2`; poi p4. Una catena sola,
/// tentativi 1..4, e nessun giro offre di nuovo «rilancialo ora».
#[tokio::test]
async fn relaunches_made_answering_the_wake_with_retry_of_form_one_chain_and_are_not_offered_again() {
    let h = zz6_harness("no-retry-of", "printf NO_REPLY");
    zz6_main_chat(&h);
    h.job("77", "group", &zz6_owner_group(), "command", "p1", "copia dei siti");
    let names = ["p1", "p2", "p3", "p4"];
    let mut rows = vec![script("p1", "error", Some(255), day())];
    let mut msgs = vec![];
    for i in 0..3 {
        // il lavoro i è fallito (5 minuti dopo la partenza); sveglia un minuto dopo, l'agente rilancia il successivo e tace
        let base = day() + (i as i64) * 6 * MIN;
        let w = base + 6 * MIN;
        let next_at = w + 5_000;
        msgs.push(wake_exit(&format!("w{i}"), names[i], w));
        msgs.push(zz6_answer_calls(&format!("a{i}"), &format!("w{i}"), vec![zz6_run_block(names[i + 1], Some(names[i]))], "NO_REPLY", w));
        let mut now_rows = rows.clone();
        now_rows.push(script(names[i + 1], "running", None, next_at));
        *h.probe.scripts.lock().unwrap() = json!({ "scripts": now_rows });
        h.set_messages(msgs.clone());
        h.tick(w + MIN).await;
        // poi il rilancio fallisce anche lui
        rows.push(script(names[i + 1], "error", Some(255), next_at));
    }
    zz6_dump(&h, "zz6-2");
    let inputs = zz6_inputs(&h);
    let offers: Vec<usize> = inputs.iter().enumerate().filter(|(_, c)| c.contains("rilancialo ora")).map(|(i, _)| i).collect();
    eprintln!("[zz6-2] giri: {} · giri che offrono «rilancialo ora»: {offers:?}", inputs.len());
    assert!(offers.len() <= 1, "[zz6-2] la stessa copia fallita tre volte di fila si sente offrire il rilancio a ogni guasto: giri {offers:?}");
    let attempts: Vec<i64> = zz6_chain(&h).iter().map(|c| c.3).collect();
    assert_eq!(attempts, [1, 2, 3, 4], "[zz6-2] i rilanci con retry_of formano una catena sola: {:?}", zz6_chain(&h));
}

// ---------- 3. retry_of «sbagliato»: l'agente ripete l'unico id che gli è stato dato (la radice) ----------

/// Gruppo del proprietario a invio esplicito. Il giro del guasto di p1 dice `retry_of=p1`; è l'unico id che l'agente riceve mai.
/// p2 (retry_of p1) fallisce, l'agente rilancia p3 dichiarando ancora `retry_of=p1`; p3 fallisce. Il giro di p3 dice che
/// tentativo è?
#[tokio::test]
async fn a_relaunch_that_names_the_root_as_retry_of_is_counted_from_the_real_chain() {
    let h = zz6_harness("retry-root", "printf NO_REPLY");
    h.job("77", "group", &zz6_owner_group(), "command", "p1", "copia dei siti");
    let (t2, t3) = (day() + 6 * MIN + 5_000, day() + 12 * MIN + 5_000);
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [script("p1", "error", Some(255), day()), script("p2", "running", None, t2)]});
    let mut msgs = vec![wake_exit("w1", "p1", day() + 6 * MIN), zz6_answer_calls("a1", "w1", vec![zz6_run_block("p2", Some("p1"))], "NO_REPLY", day() + 6 * MIN)];
    h.set_messages(msgs.clone());
    h.tick(day() + 7 * MIN).await;
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [script("p1", "error", Some(255), day()), script("p2", "error", Some(255), t2), script("p3", "running", None, t3)]});
    msgs.extend([wake_exit("w2", "p2", day() + 12 * MIN), zz6_answer_calls("a2", "w2", vec![zz6_run_block("p3", Some("p1"))], "NO_REPLY", day() + 12 * MIN)]);
    h.set_messages(msgs.clone());
    h.tick(day() + 13 * MIN).await;
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [script("p1", "error", Some(255), day()), script("p2", "error", Some(255), t2), script("p3", "error", Some(255), t3)]});
    msgs.extend([wake_exit("w3", "p3", day() + 18 * MIN), answer("a3", "w3", Some("done"), "NO_REPLY", day() + 18 * MIN)]);
    h.set_messages(msgs);
    h.tick(day() + 19 * MIN).await;
    zz6_dump(&h, "zz6-3");
    let inputs = zz6_inputs(&h);
    let last = inputs.last().cloned().unwrap_or_default();
    assert!(last.contains("terzo tentativo"), "[zz6-3] p3 è il terzo tentativo della copia, il suo giro dice: {last}");
}

// ---------- 4. rilancio già fermato dalla persona: il giro del mattino non lo può dire «andato a buon fine» ----------

/// Gruppo del proprietario a invio esplicito, di notte. p1 fallisce alle 22:05; rispondendo alla sveglia l'agente rilancia p2
/// con `retry_of=p1`; alle 22:30 la persona ferma p2 dal pannello (Stop: `stopped`, nessuna sveglia). Alle 8 il giro di p1.
#[tokio::test]
async fn a_night_relaunch_stopped_by_the_person_is_called_stopped_not_a_success() {
    let h = zz6_harness("stopped", "printf NO_REPLY");
    let id = h.job("77", "group", &zz6_owner_group(), "command", "p1", "copia dei siti");
    let start = utc(20, 0);
    zz6_move(&h, id, start);
    let (f1, t2, f2) = (start + 65 * MIN, start + 66 * MIN + 5_000, start + 90 * MIN);
    let mut stopped = zz6_script_ended("p2", "error", Some(-1), t2, Some(f2));
    stopped["stopped"] = json!(true);
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [zz6_script_ended("p1", "error", Some(255), start, Some(f1)), stopped]});
    h.set_messages(vec![wake_exit("w1", "p1", start + 66 * MIN), zz6_answer_calls("a1", "w1", vec![zz6_run_block("p2", Some("p1"))], "NO_REPLY", start + 66 * MIN)]);
    h.tick(start + 67 * MIN).await;
    h.tick(f2 + MIN).await;
    let morning = Utc.with_ymd_and_hms(2026, 11, 5, 7, 1, 0).unwrap().timestamp_millis();
    for m in 0..3 {
        h.tick(morning + m * MIN).await;
    }
    zz6_dump(&h, "zz6-4");
    let inputs = zz6_inputs(&h);
    assert!(!inputs.is_empty(), "[zz6-4] nessun giro");
    assert!(inputs.iter().all(|c| !c.contains("andato a buon fine") && !c.contains("finito senza errori")), "[zz6-4] p2 l'ha fermato la persona, il giro dice: {inputs:?}");
}

// ---------- 5. gruppo con ospiti di notte: la sveglia esce dagli ultimi 30 messaggi prima delle 8 ----------

/// Gruppo del proprietario a invio esplicito, con ospiti che parlano di notte. p1 fallisce alle 22:05; rispondendo alla sveglia
/// l'agente rilancia p2 con `retry_of=p1` (il legame esplicito c'è); p2 finisce bene alle 23. Di notte nel gruppo 32 righe di
/// conversazione con gli ospiti: alle 8 `messages?limit=` (`launch::MESSAGES_LIMIT`) non porta più la sveglia né la chiamata.
#[tokio::test]
async fn a_night_wake_scrolled_out_of_the_last_30_messages_keeps_its_relaunch_in_the_chain() {
    let h = zz6_harness("scrolled", "printf NO_REPLY");
    zz6_main_chat(&h);
    let id = h.job("77", "group", &zz6_owner_group(), "command", "p1", "copia dei siti");
    let start = utc(20, 0);
    zz6_move(&h, id, start);
    let (f1, t2, f2) = (start + 65 * MIN, start + 66 * MIN + 5_000, start + 120 * MIN);
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [zz6_script_ended("p1", "error", Some(255), start, Some(f1)), zz6_script_ended("p2", "done", Some(0), t2, Some(f2))]});
    let wake = vec![wake_exit("w1", "p1", start + 66 * MIN), zz6_answer_calls("a1", "w1", vec![zz6_run_block("p2", Some("p1"))], "NO_REPLY", start + 66 * MIN)];
    h.set_messages(wake.clone());
    h.tick(start + 67 * MIN).await;
    // la notte: 16 domande degli ospiti e 16 risposte, le ultime 30 righe non hanno più la sveglia
    let mut night = wake.clone();
    for k in 0..16 {
        let at = start + 150 * MIN + k * 10 * MIN;
        night.push(json!({"id": format!("u{k}"), "role": "user", "content": "domanda di un ospite", "timestamp": iso(at)}));
        night.push(answer(&format!("r{k}"), &format!("u{k}"), Some("done"), "NO_REPLY", at));
    }
    let last30: Vec<Value> = night[night.len() - 30..].to_vec();
    h.set_messages(last30);
    let morning = Utc.with_ymd_and_hms(2026, 11, 5, 7, 1, 0).unwrap().timestamp_millis();
    for m in 0..3 {
        h.tick(morning + m * MIN).await;
    }
    zz6_dump(&h, "zz6-5");
    let inputs = zz6_inputs(&h);
    assert!(!inputs.is_empty(), "[zz6-5] nessun giro");
    assert!(inputs.iter().all(|c| !c.contains("rilancialo ora")), "[zz6-5] p2 (retry_of=p1) è già finito bene alle 23, il giro del mattino offre un'altra copia: {inputs:?}");
}

// ---------- 7. rilancio già fallito e consegnato prima del giro (privato del proprietario, giro «riprova») ----------

/// Privato del proprietario. p1 fallisce (❌ del tick). La risposta alla sveglia rilancia p2 con `retry_of=p1`, p2 fallisce
/// subito, e la risposta è NO_REPLY. Il giro «riprova» di p1 non deve dire «aspetta che finisca» né offrire un altro rilancio.
#[tokio::test]
async fn a_relaunch_already_failed_in_the_private_chat_is_not_offered_again() {
    let h = zz6_harness("failed-dm", "printf NO_REPLY");
    h.owner_job("p1", "copia dei siti");
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [script("p1", "error", Some(255), day())]});
    h.tick(day() + 5 * MIN + 30_000).await;
    let t2 = day() + 6 * MIN + 5_000;
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [script("p1", "error", Some(255), day()), zz6_script_ended("p2", "error", Some(255), t2, Some(t2 + 3_000))]});
    h.set_messages(vec![wake_exit("w1", "p1", day() + 6 * MIN), zz6_answer_calls("a1", "w1", vec![zz6_run_block("p2", Some("p1"))], "NO_REPLY", day() + 6 * MIN)]);
    h.tick(day() + 7 * MIN).await;
    zz6_dump(&h, "zz6-7");
    let inputs = zz6_inputs(&h);
    eprintln!("[zz6-7] giri: {}", inputs.len());
    assert!(inputs.iter().all(|c| !c.contains("aspetta che finisca") && !c.contains("rilancialo ora")), "[zz6-7] {inputs:?}");
}

// ---------- 8. quota: la risposta alla sveglia è un guasto del servizio, di notte in un gruppo con ospiti ----------

async fn zz6_quota_case(tag: &str, meta: &Meta, chat: &str, chat_type: &str, status: &str, exit: i64, end: &str, text: &str, night: bool) -> Vec<(String, String, String)> {
    let h = zz6_harness(&format!("quota-{tag}"), "printf NO_REPLY");
    let id = h.job(chat, chat_type, meta, "command", "p1", "copia dei siti");
    let start = if night { utc(22, 0) } else { day() };
    zz6_move(&h, id, start);
    let fin = start + 60 * MIN;
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [zz6_script_ended("p1", status, Some(exit), start, Some(fin))]});
    h.set_messages(vec![wake_exit("w1", "p1", fin + 30_000), answer("a1", "w1", Some(end), text, fin + 30_000)]);
    h.tick(fin + MIN).await;
    h.tick(fin + 2 * MIN).await;
    if night {
        let morning = Utc.with_ymd_and_hms(2026, 11, 5, 7, 1, 0).unwrap().timestamp_millis();
        h.tick(morning).await;
        h.tick(morning + MIN).await;
    }
    let rows = zz6_rows(&h);
    eprintln!("[zz6-8 {tag}] outbox: {rows:?}");
    h.done();
    rows
}

#[tokio::test]
async fn a_quota_or_api_reply_to_the_wake_never_reaches_the_channel() {
    let guests = zz6_open_guest_group();
    let leaks = |rows: &[(String, String, String)]| rows.iter().filter(|r| r.2.contains("429") || r.2.contains("credito") || r.2.contains("credit") || r.2.contains("Overloaded") || r.2.contains("limit")).cloned().collect::<Vec<_>>();
    let mut bad = vec![];
    for (tag, meta, chat, ct, st, ex, end, text, night) in [
        ("notte-ospiti-429", guests.clone(), "g", "group", "done", 0, "done", "⚠️ API 429: usage window exhausted, resets at 2026-11-05T09:00:00.064Z", true),
        ("notte-ospiti-credito", guests.clone(), "g", "group", "done", 0, "done", "❌ Non riesco a rispondere: il servizio AI segnala credito finito.", true),
        ("notte-ospiti-fallito-429", guests.clone(), "g", "group", "error", 255, "done", "⚠️ API 429: usage window exhausted", true),
        ("privato-credito", owner_dm(), "1", "dm", "done", 0, "done", "⚠️ API 400: Your credit balance is too low to access the Anthropic API.", false),
        ("ospiti-senza-simbolo", guests.clone(), "g", "group", "done", 0, "done", "API Error: 529 {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}", false),
        ("ospiti-senza-simbolo-endreason-error", guests.clone(), "g", "group", "done", 0, "error", "API Error: 529 {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}", false),
    ] {
        let rows = zz6_quota_case(tag, &meta, chat, ct, st, ex, end, text, night).await;
        let l = leaks(&rows);
        eprintln!("[zz6-8] {tag}: {}", if l.is_empty() { "niente nel canale" } else { "ESCE" });
        bad.extend(l.into_iter().map(|r| format!("[{tag}] {r:?}")));
    }
    assert!(bad.is_empty(), "[zz6-8] {bad:?}");
}

// ---------- 9. il filtro della quota e un esito vero dell'agente che apre con ❌ o ⚠️ ----------

/// La risposta alla sveglia è l'esito scritto dall'agente (endReason «done»), e apre col simbolo che il tick stesso usa per i
/// guasti. Non è un errore del servizio: deve arrivare dove il testo finale parte da solo.
#[tokio::test]
async fn a_real_outcome_that_opens_with_a_warning_sign_reaches_the_chat() {
    let mut lost = vec![];
    for (tag, meta, chat, ct, st, ex, text) in [
        ("privato-fallito", owner_dm(), "1", "dm", "error", 255, "❌ La copia dei siti si è interrotta: connessione persa col server. L'ho rilanciata, ti scrivo quando finisce."),
        ("ospiti-finito", zz6_open_guest_group(), "g", "group", "done", 0, "⚠️ Copia finita, ma 3 file erano bloccati e non sono stati copiati: ve li elenco qui sotto."),
        ("ospiti-fallito", zz6_open_guest_group(), "g", "group", "error", 1, "❌ Non sono riuscito a scaricare il file: il sito non risponde. Riprovo tra un'ora."),
    ] {
        let rows = zz6_quota_case(tag, &meta, chat, ct, st, ex, "done", text, false).await;
        let arrived = rows.iter().any(|r| r.0 == chat && r.2.contains(&text[6..30]));
        eprintln!("[zz6-9] {tag}: {}", if arrived { "arriva" } else { "PERSO" });
        if !arrived {
            lost.push(format!("[{tag}] {rows:?}"));
        }
    }
    assert!(lost.is_empty(), "[zz6-9] {lost:?}");
}

// ---------- verifica del sesto giro: rilancio senza retry_of, invio del giro dopo il fratello, esito ⚠️ con un errore inglese ----------

/// Gruppo del proprietario a invio esplicito. L'agente rilancia rispondendo alla sveglia senza `retry_of` (la sveglia di Topics
/// non lo nominava): p1 fallisce, rilancia p2 con lo stesso comando; p2 fallisce, rilancia p3; p3 fallisce, rilancia p4. Lo
/// stesso comando nato rispondendo a quel guasto è il suo rilancio: una catena sola, tentativi 1-4, «rilancialo ora» al più una volta.
#[tokio::test]
async fn relaunches_of_the_same_command_without_retry_of_form_one_chain_and_are_offered_once() {
    let h = zz6_harness("same-command", "printf NO_REPLY");
    zz6_main_chat(&h);
    h.job("77", "group", &zz6_owner_group(), "command", "p1", "copia dei siti");
    let names = ["p1", "p2", "p3", "p4"];
    let mut rows = vec![script("p1", "error", Some(255), day())];
    let mut msgs = vec![];
    for i in 0..3 {
        // il lavoro i è fallito (5 minuti dopo la partenza); sveglia un minuto dopo, l'agente rilancia il successivo e tace
        let base = day() + (i as i64) * 6 * MIN;
        let w = base + 6 * MIN;
        let next_at = w + 5_000;
        msgs.push(wake_exit(&format!("w{i}"), names[i], w));
        msgs.push(zz6_answer_calls(&format!("a{i}"), &format!("w{i}"), vec![zz6_run_block(names[i + 1], None)], "NO_REPLY", w));
        let mut now_rows = rows.clone();
        now_rows.push(script(names[i + 1], "running", None, next_at));
        *h.probe.scripts.lock().unwrap() = json!({ "scripts": now_rows });
        h.set_messages(msgs.clone());
        h.tick(w + MIN).await;
        // poi il rilancio fallisce anche lui
        rows.push(script(names[i + 1], "error", Some(255), next_at));
    }
    zz6_dump(&h, "zz7-2");
    let inputs = zz6_inputs(&h);
    let offers: Vec<usize> = inputs.iter().enumerate().filter(|(_, c)| c.contains("rilancialo ora")).map(|(i, _)| i).collect();
    eprintln!("[zz7-2] giri: {} · giri che offrono «rilancialo ora»: {offers:?}", inputs.len());
    let attempts: Vec<i64> = zz6_chain(&h).iter().map(|c| c.3).collect();
    assert_eq!(attempts, [1, 2, 3, 4], "[zz7-2] {:?}", zz6_chain(&h));
    assert!(offers.len() <= 1, "[zz7-2] la stessa copia fallita tre volte di fila si sente offrire il rilancio a ogni guasto: giri {offers:?}");
}

/// Come il fratello che manda mentre il giro aspetta, ma la risposta alla sveglia di q1 è finita 5 s prima che il giro di p1 mandi il suo
/// `jc s` (Topics serve il giro appena il fratello chiude: il 409 si riprova ogni 5 s). Quell'invio può essere solo del giro:
/// il fratello era già chiuso: copre il ripiego (prima `round_sent` chiudeva la finestra del fratello 10 s dopo la sua fine e lo scartava).
#[tokio::test]
async fn the_rounds_own_send_just_after_the_sibling_wake_covers_the_fallback() {
    let h = zz6_harness("tail", "sleep 2; printf NO_REPLY");
    zz6_main_chat(&h);
    let p1 = h.job("77", "group", &zz6_owner_group(), "command", "p1", "copia dei siti");
    let turn = zz6_turn_of(&h, p1);
    zz6_job_on_turn(&h, turn, "77", "group", &zz6_owner_group(), "q1", "build del sito", day());
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [script("p1", "error", Some(255), day()), script("q1", "running", None, day())]});
    let real = store::now_ms();
    // risposta di q1 iniziata 25 s fa, durata 20 s (latencyMs di `answer`): finita 5 s fa
    h.set_messages(vec![
        wake_exit("w1", "p1", day() + 6 * MIN),
        answer("a1", "w1", Some("done"), "NO_REPLY", day() + 6 * MIN),
        wake_exit("wq", "q1", real - 25_000),
        answer("aq", "wq", Some("done"), "NO_REPLY", real - 25_000),
    ]);
    h.queue.bg_tick(day() + 8 * MIN).await;
    tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
    // il giro di p1 dice il guasto (il fratello è chiuso da 6 s)
    zz6_send_now(&h, turn, "77", "la copia dei siti è fallita (255), la rilancio ora");
    h.queue.idle().await;
    zz6_dump(&h, "zz7-10");
    let fb = zz6_fallbacks(&h, p1);
    eprintln!("[zz7-10] ripieghi su p1 dopo che il giro l'ha detto: {fb}");
    assert_eq!(fb, 0, "[zz7-10] il giro ha detto il guasto, ma parte anche il ripiego «Nessuno ha scritto altro in chat»: {:?}", zz6_rows(&h));
}


#[tokio::test]
async fn a_warning_outcome_quoting_an_english_error_reaches_the_chat() {
    let mut lost = vec![];
    for (tag, text) in [
        ("rsync-error", "⚠️ Copia finita, ma 3 file non sono passati: rsync error: some files/attrs were not transferred (code 23). Ve li elenco qui sotto."),
        ("test-failed", "⚠️ Build pronta, ma 2 test failed: li sistemo e vi riscrivo entro sera."),
    ] {
        let rows = zz6_quota_case(tag, &zz6_open_guest_group(), "g", "group", "done", 0, "done", text, false).await;
        let arrived = rows.iter().any(|r| r.0 == "g" && r.2.contains(&text[6..30]));
        eprintln!("[zz7-12] {tag}: {}", if arrived { "arriva" } else { "PERSO" });
        if !arrived {
            lost.push(format!("[{tag}] {rows:?}"));
        }
    }
    assert!(lost.is_empty(), "[zz7-12] {lost:?}");
}

// 13/11, Discord: «gli agenti mi dicono attività fatta ma non mi stanno avvisando o aggiornando veramente». Tre guasti visti
// dal vivo. Le righe qui sotto hanno la forma dei messaggi veri di `GET /api/topics/<id>/messages` e `/live-work` di quel
// giorno (nomi di campo, risultati di `send_to_agent`, blocchi `subagent-result`); testi e nomi sono neutri.

/// La chiamata `send_to_agent` come la serve Topics: risultato in `detail.result` (`leanToolCall` toglie `toolCall.result`),
/// `startedAt` in millisecondi. `ok` = consegnata; altrimenti il 409 di un agente ancora al lavoro sul turno di prima.
fn send_to_agent_block(agent: &str, at: i64, ok: bool) -> Value {
    let result = if ok {
        format!("sent to {agent} (it had ended: resumed from where it was) — its reply arrives like its first result")
    } else {
        "HTTP 409: sub-agent \"x\" is still working on its turn: its result will arrive by its own".to_string()
    };
    json!({"kind": "tool", "toolCall": {"id": format!("toolu-{at}"), "name": "send_to_agent", "args": {"agent_id": agent},
        "status": if ok { "success" } else { "error" }, "startedAt": at, "endedAt": at + 900,
        "detail": {"type": "mcp", "server": "topics", "tool": "send_to_agent", "args": {"agent_id": agent, "input": "(nuovo incarico)"}, "result": result}}})
}

/// Una riga dell'assistente con le sue chiamate e il testo finale.
fn assistant_with(id: &str, parent: &str, blocks: Vec<Value>, text: &str, at: i64) -> Value {
    answer_with_calls(id, parent, blocks, text, at)
}

/// Il risveglio di un agente con la voce `subagent-result` completa (stato, `partial`, testo).
fn wake_result(id: &str, agent: &str, status: &str, text: &str, at: i64) -> Value {
    json!({"id": id, "role": "user", "content": "(testo interno del risveglio)", "timestamp": iso(at),
        "blocks": [{"kind": "subagent-result", "results": [{"agentId": agent, "name": "x", "turn": 1, "status": status, "partial": false, "text": text}]}]})
}

fn live_agent(id: &str, name: &str, state: &str, started: i64, ended: Option<i64>) -> Value {
    json!({"kind": "agent", "id": id, "name": name, "runtime": "topics", "sessionKey": format!("topic:{id}"), "preview": "",
        "startedAt": iso(started), "state": state, "endedAt": ended.map(iso)})
}

fn set_live(h: &Harness, rows: Vec<Value>) {
    *h.probe.live.lock().unwrap() = json!({ "rows": rows });
}

fn jobs_of(h: &Harness, reference: &str) -> Vec<(i64, String, i64, String)> {
    let c = h.db.lock().unwrap();
    let mut q = c.prepare("SELECT id, state, started, label FROM bg_jobs WHERE ref = ?1 ORDER BY id").unwrap();
    q.query_map([reference], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).unwrap().map(Result::unwrap).collect()
}

fn owner_origin(turn_id: i64) -> jarvis_channels::launch::Origin {
    jarvis_channels::launch::Origin {
        turn_id,
        key: "whatsapp:1".into(),
        channel: "whatsapp".into(),
        chat: "1".into(),
        thread: Some("th1".into()),
        chat_type: "dm".into(),
        meta: serde_json::to_string(&owner_dm()).unwrap(),
    }
}

/// Guasto 1 (topic 8b419048, 13/11 12:47Z): la chat gira una richiesta nuova al sottoagente che già esiste. Il lavoro entra
/// nel registro dall'ora della chiamata riuscita (il 409 prima non conta), col nome dell'agente; dà il suo ⏳; il risveglio
/// dell'incarico di prima, già consegnato, non lo chiude; quello nuovo sì.
#[tokio::test]
async fn an_extra_task_sent_to_an_existing_agent_is_followed_and_only_its_own_wake_closes_it() {
    let h = Harness::new("resend", "printf mai");
    let old = h.job("1", "dm", &owner_dm(), "agent", "ag1", "Landing: animazioni d'ingresso");
    // il primo incarico: finito alle +5, consegnato col risveglio w1
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET state = 'closed', ended = ?2, wake_msg = 'w1' WHERE id = ?1", (old, day() + 5 * MIN)).unwrap();
    let first = [wake_agents("w1", &["ag1"], day() + 6 * MIN), answer("a1", "w1", Some("done"), "Primo giro fatto.", day() + 6 * MIN)];
    let turn = assistant_with("a2", "u2", vec![send_to_agent_block("ag1", day() + 19 * MIN, false), send_to_agent_block("ag1", day() + 20 * MIN, true)], "NO_REPLY", day() + 19 * MIN);
    h.set_messages(vec![first[0].clone(), first[1].clone(), turn.clone()]);
    set_live(&h, vec![live_agent("ag1", "Landing: animazioni d'ingresso", "working", day(), None)]);
    let n = jarvis_channels::launch::watch(&h.db, h.probe.as_ref(), "whatsapp:1", &owner_origin(77), day() + 18 * MIN, None).unwrap();
    assert_eq!(n, 1, "l'incarico in più non è entrato nel registro");
    let jobs = jobs_of(&h, "ag1");
    assert_eq!(jobs.len(), 1, "la riga chiusa dell'incarico di prima è sostituita: {jobs:?}");
    let (id, state, started, label) = jobs[0].clone();
    assert_eq!((state.as_str(), started, label.as_str()), ("running", day() + 20 * MIN, "Landing: animazioni d'ingresso"), "partenza = la chiamata riuscita");
    // un quarto d'ora dopo: il suo ⏳
    h.tick(day() + 36 * MIN).await;
    assert!(h.texts().iter().any(|t| t.starts_with("⏳ Landing: animazioni d'ingresso")), "nessun avviso a 15 minuti: {:?}", h.texts());
    // l'agente finisce; fra i messaggi c'è solo il risveglio vecchio: il lavoro non si chiude con quello
    set_live(&h, vec![live_agent("ag1", "Landing: animazioni d'ingresso", "ended", day(), Some(day() + 50 * MIN))]);
    h.tick(day() + 51 * MIN).await;
    assert!(!h.texts().iter().any(|t| t.contains("Primo giro fatto")), "il risveglio di prima, già consegnato, è ripartito: {:?}", h.texts());
    assert_eq!(h.state(id).0, "ended", "chiuso dal risveglio dell'incarico di prima");
    // arriva il risveglio suo
    h.set_messages(vec![first[0].clone(), first[1].clone(), turn, wake_agents("w2", &["ag1"], day() + 51 * MIN), answer("a3", "w2", Some("done"), "Animazioni rifatte e online.", day() + 51 * MIN)]);
    h.tick(day() + 52 * MIN).await;
    assert!(h.texts().iter().any(|t| t == "Animazioni rifatte e online."), "{:?}", h.texts());
    assert_eq!(h.state(id), ("closed".into(), Some("w2".into())));
    h.done();
}

/// Guasto 1, l'altra strada (topic 8b419048, 13/11 12:41Z): la chat gira l'incarico in più rispondendo proprio al risveglio
/// dell'agente. La riga dell'incarico finito non è ancora chiusa quando si cerca ciò che la risposta ha lanciato: l'incarico
/// nuovo entra subito dopo la chiusura.
#[tokio::test]
async fn an_extra_task_sent_in_the_reply_to_the_agent_wake_is_followed_too() {
    let h = Harness::new("resend-in-wake", "printf mai");
    let old = h.job("1", "dm", &owner_dm(), "agent", "ag1", "Landing: animazioni d'ingresso");
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET state = 'ended', ended = ?2 WHERE id = ?1", (old, day() + 5 * MIN)).unwrap();
    let reply = assistant_with("a1", "w1", vec![send_to_agent_block("ag1", day() + 6 * MIN + 10_000, true)], "Le modifiche sono online; ultime due cose in corso.", day() + 6 * MIN);
    h.set_messages(vec![wake_agents("w1", &["ag1"], day() + 6 * MIN), reply]);
    // l'agente ha ripreso a lavorare sull'incarico nuovo
    set_live(&h, vec![live_agent("ag1", "Landing: animazioni d'ingresso", "working", day(), None)]);
    h.tick(day() + 7 * MIN).await;
    assert_eq!(h.texts(), ["Le modifiche sono online; ultime due cose in corso."]);
    let jobs = jobs_of(&h, "ag1");
    assert_eq!(jobs.len(), 1, "{jobs:?}");
    assert_eq!((jobs[0].1.as_str(), jobs[0].2), ("running", day() + 6 * MIN + 10_000), "l'incarico in più non è seguito: {jobs:?}");
    assert_ne!(jobs[0].0, old);
    h.tick(day() + 22 * MIN).await;
    assert!(h.texts().iter().any(|t| t.starts_with("⏳ Landing: animazioni d'ingresso")), "{:?}", h.texts());
    h.done();
}

const PROGRESS: &str = "⏳ Pagina: barra visiva (screenshot.py, ~15 min finora) ancora in corsa; al termine rifaccio i prima/dopo, riavvio il servizio e verifico dal pubblico.";

/// Guasto 2 (lavoro 398, topic b81ebd4e, 13/11 12:34Z): il sottoagente chiude il turno con un avanzamento e la chat
/// risponde NO_REPLY. Non parte «finito», il lavoro resta in corso; quando arriva l'esito vero e la chat tace di nuovo,
/// la riga porta il testo dell'agente (primo paragrafo, senza la narrazione incollata e senza percorsi), non «finito».
#[tokio::test]
async fn a_progress_result_keeps_the_job_open_and_the_fallback_carries_the_agent_outcome() {
    let h = Harness::new("progress", "printf mai");
    let id = h.job("1", "dm", &owner_dm(), "agent", "ag1", "Pagina del patto");
    set_live(&h, vec![live_agent("ag1", "Pagina del patto", "ended", day(), Some(day() + 25 * MIN))]);
    let w1 = [wake_result("w1", "ag1", "completed", PROGRESS, day() + 25 * MIN), answer("a1", "w1", Some("done"), "NO_REPLY", day() + 25 * MIN)];
    h.set_messages(w1.to_vec());
    h.tick(day() + 26 * MIN).await;
    assert!(h.lines().iter().all(|l| !l.0.ends_with(":esito")), "un avanzamento detto «finito»: {:?}", h.texts());
    assert_eq!(h.state(id), ("running".into(), Some("w1".into())), "il lavoro deve restare a seguire l'agente");
    assert_eq!(h.logged("esito_ripiego"), 0);
    // l'agente riprende da solo e poi chiude col suo esito; la chat tace ancora
    set_live(&h, vec![live_agent("ag1", "Pagina del patto", "working", day(), None)]);
    h.tick(day() + 30 * MIN).await;
    set_live(&h, vec![live_agent("ag1", "Pagina del patto", "ended", day(), Some(day() + 55 * MIN))]);
    let outcome = "Rifaccio i prima/dopo.La tabella unica e le azioni libere sono online: build, controlli e schermate escono 0.\n\n**→ Dettagli.** Altro.\n\nPrima/dopo in `~/.openclaw/media/inbound/x-1440.png`.";
    h.set_messages(vec![w1[0].clone(), w1[1].clone(), wake_result("w2", "ag1", "completed", outcome, day() + 55 * MIN), answer("a2", "w2", Some("done"), "NO_REPLY", day() + 55 * MIN)]);
    h.tick(day() + 56 * MIN).await;
    let esiti: Vec<String> = h.lines().into_iter().filter(|l| l.0.ends_with(":esito")).map(|l| l.3).collect();
    assert_eq!(esiti, ["✅ Pagina del patto: La tabella unica e le azioni libere sono online: build, controlli e schermate escono 0."], "{:?}", h.texts());
    assert_eq!(h.state(id), ("closed".into(), Some("w2".into())));
    h.done();
}

/// Un avanzamento consegnato al padre è un segno di vita dell'agente: ne registra l'ora come attività (`activity_at`), così il
/// fermo (`TurnQueue::stale`) e la cadenza delle righe ⏳ non lo prendono per fermo mentre consegna risultati ogni 10-20 minuti.
#[tokio::test]
async fn a_progress_result_records_its_time_as_the_agent_activity() {
    let h = Harness::new("progress-activity", "printf mai");
    let id = h.job("1", "dm", &owner_dm(), "agent", "ag1", "Pagina del patto");
    set_live(&h, vec![live_agent("ag1", "Pagina del patto", "ended", day(), Some(day() + 25 * MIN))]);
    h.set_messages(vec![wake_result("w1", "ag1", "completed", PROGRESS, day() + 25 * MIN), answer("a1", "w1", Some("done"), "NO_REPLY", day() + 25 * MIN)]);
    h.tick(day() + 26 * MIN).await;
    let at: Option<i64> = h.db.lock().unwrap().query_row("SELECT activity_at FROM bg_jobs WHERE id = ?1", [id], |r| r.get(0)).unwrap();
    assert_eq!(at, Some(day() + 25 * MIN));
    h.done();
}

/// Guasto 2 (c): dopo l'avanzamento il sottoagente sparisce da live-work e Topics non sveglia più nessuno (un agente
/// claude-code che riprende da solo, 13/11). Il lavoro si chiude appena l'assenza è confermata, con l'ultima cosa che
/// l'agente ha detto, e non aspetta la sesta ora.
#[tokio::test]
async fn a_followed_agent_that_vanishes_closes_with_its_last_words_never_with_a_bare_finished() {
    let h = Harness::new("progress-gone", "printf mai");
    let id = h.job("1", "dm", &owner_dm(), "agent", "ag1", "Pagina del patto");
    set_live(&h, vec![live_agent("ag1", "Pagina del patto", "ended", day(), Some(day() + 25 * MIN))]);
    h.set_messages(vec![wake_result("w1", "ag1", "completed", PROGRESS, day() + 25 * MIN), answer("a1", "w1", Some("done"), "NO_REPLY", day() + 25 * MIN)]);
    h.tick(day() + 26 * MIN).await;
    assert_eq!(h.state(id).0, "running");
    set_live(&h, vec![]);
    for m in [27, 28, 29, 31, 33] {
        h.tick(day() + m * MIN).await;
    }
    h.tick(day() + 45 * MIN).await;
    let esiti: Vec<String> = h.lines().into_iter().filter(|l| l.0.ends_with(":esito")).map(|l| l.3).collect();
    assert_eq!(esiti.len(), 1, "{:?}", h.texts());
    assert!(esiti[0].contains("non risulta più al lavoro") && esiti[0].contains("barra visiva") && !esiti[0].contains("finito"), "{esiti:?}");
    assert_eq!(h.state(id).0, "closed");
    h.done();
}

/// Guasto 3 (lavoro 396, 13/11): l'agente nasce senza nome e il lavoro si registra come «il lavoro lanciato»; quando
/// live-work dà il nome vero, gli avvisi lo usano.
#[tokio::test]
async fn a_generic_label_takes_the_real_agent_name_when_live_work_has_it() {
    let h = Harness::new("label", "printf mai");
    let id = h.job("1", "dm", &owner_dm(), "agent", "ag1", jarvis_channels::launch::GENERIC_LABEL);
    set_live(&h, vec![live_agent("ag1", "Fiera Demo: redazione dei giochi", "working", day(), None)]);
    h.tick(day() + 16 * MIN).await;
    let texts = h.texts();
    assert!(texts.iter().any(|t| t.starts_with("⏳ Fiera Demo: redazione dei giochi")), "{texts:?}");
    assert!(texts.iter().all(|t| !t.contains(jarvis_channels::launch::GENERIC_LABEL)), "{texts:?}");
    assert_eq!(jobs_of(&h, "ag1")[0].3, "Fiera Demo: redazione dei giochi");
    let _ = id;
    h.done();
}

// ---------------------------------------------------------------------------------------------------------------------
// 17/11/2026, lavoro 779: Topics non sveglia il padre di un agente chiuso senza risveglio (ripiego `writeResultRow`): scrive
// una riga `assistant` col blocco `subagent-result`. Il motore non la leggeva, e a dieci minuti dalla fine mandava
// «✅ …: finito» per un lavoro mai partito. La riga vera (stessi nomi di campo e testo) sta in tests/fixtures.

const ORPHAN: &str = include_str!("fixtures/orphan-subagent-result.json");
const ORPHAN_AGENT: &str = "2fee212b-b3fe-4820-bb5d-e0bab4a6f0c4";
const ORPHAN_LABEL: &str = "Foto di pantaloni casual e XT-6 per scegliere l'abbinamento";

fn orphan_messages() -> Value {
    serde_json::from_str(ORPHAN).unwrap()
}

/// L'istante della riga di ripiego, in millisecondi.
fn orphan_at() -> i64 {
    chrono::DateTime::parse_from_rfc3339("2026-11-16T23:41:33.906Z").unwrap().timestamp_millis()
}

/// Il lavoro 779 com'era: agente del proprietario, partito sei minuti prima del ripiego, finito 2 s prima.
fn orphan_harness(name: &str, engine: &str) -> (Harness, i64) {
    let h = Harness::new(name, engine);
    let id = h.job("1", "dm", &owner_dm(), "agent", ORPHAN_AGENT, ORPHAN_LABEL);
    let t = orphan_at();
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET started = ?2, registered = ?3 WHERE id = ?1", (id, t - 6 * MIN, t - 5 * MIN)).unwrap();
    set_live(&h, vec![live_agent(ORPHAN_AGENT, ORPHAN_LABEL, "ended", t - 6 * MIN, Some(t - 2_000))]);
    *h.probe.messages.lock().unwrap() = Ok(orphan_messages());
    (h, id)
}

/// (a) La riga di ripiego `assistant` dà il risultato dell'agente, senza risposta del padre da aspettare.
#[test]
fn the_fallback_assistant_row_gives_the_agent_result_without_a_parent_reply() {
    let wakes = jarvis_channels::wake::wakes_in(&orphan_messages());
    assert_eq!(wakes.len(), 1, "{wakes:?}");
    let w = &wakes[0];
    assert!(w.orphan && w.refs == [ORPHAN_AGENT.to_string()], "{w:?}");
    assert_eq!(w.reply, jarvis_channels::wake::Reply::Failed, "nessuna risposta del padre: non c'è un esito da aspettare");
    let r = &w.results[0];
    assert_eq!((r.agent.as_str(), r.status.as_str(), r.partial), (ORPHAN_AGENT, "completed", false));
    assert!(r.text.starts_with("Esito: il compito non è partito."), "{}", r.text);
    // una riga `user` di risveglio non è un ripiego
    let user = json!({"messages": [wake_result("w1", "ag1", "completed", "Fatto.", day())]});
    assert!(!jarvis_channels::wake::wakes_in(&user)[0].orphan);
    // un assistente qualunque, o il `process-exit` di una riga assistant, non è un risultato
    let plain = json!({"messages": [answer("a1", "w0", Some("done"), "ciao", day()), {"id": "x", "role": "assistant", "timestamp": iso(day()),
        "blocks": [{"kind": "process-exit", "processId": "p1"}]}]});
    assert!(jarvis_channels::wake::wakes_in(&plain).is_empty());
}

/// (c) Il caso del 17/11 con la riga vera: nessun «finito», e il padre ha subito un giro col risultato dell'agente.
#[tokio::test]
async fn the_17_nov_case_the_parent_gets_the_agent_result_and_nobody_reads_finished() {
    let (h, id) = orphan_harness("orphan-real", "printf '%s' 'rifaccio io il lavoro'");
    // un minuto dopo il ripiego, non dieci: non c'è un risveglio da aspettare
    h.tick(orphan_at() + MIN).await;
    let calls = h.calls();
    assert_eq!(calls.len(), 1, "un giro al padre: {calls:?}");
    assert!(calls[0].contains("il compito non è partito") && calls[0].contains("NO_REPLY qui non è ammesso"), "{}", calls[0]);
    assert!(calls[0].contains(ORPHAN_LABEL), "{}", calls[0]);
    // il padre ha risposto col testo finale del turno ma in chat non è partito niente (`jc s`): la riga lo dice, senza «finito»
    let all = h.all_outbox_text();
    assert!(!all.contains("finito"), "{all}");
    let lines = h.texts();
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert!(lines[0].starts_with("⚠️ ") && lines[0].contains("il compito non è partito"), "{lines:?}");
    assert_eq!(h.state(id).0, "closed");
    // una volta sola
    h.tick(orphan_at() + 30 * MIN).await;
    assert_eq!((h.calls().len(), h.texts().len()), (1, 1));
    h.done();
    // se il padre scrive lui, il codice non aggiunge niente
    let (h, id) = orphan_harness("orphan-real-spoke", "\"$BIN\" s 'non è partito: lo rifaccio'");
    h.tick(orphan_at() + MIN).await;
    assert_eq!(h.calls().len(), 1);
    assert!(h.lines().is_empty(), "{:?}", h.lines());
    assert!(h.all_outbox_text().contains("lo rifaccio") && !h.all_outbox_text().contains("finito"));
    assert_eq!(h.state(id).0, "closed");
    h.done();
}

/// Il ripiego di un agente fermato a metà, senza testo, quando il padre l'ha già sostituito con un altro agente nella stessa
/// chat (23/11, lavori 1287→1288 e 1295→1296: un secondo messaggio fa fermare e rilanciare). Il padre sa già tutto: niente
/// giro, niente «non ho l'esito dell'agente», niente «ospite_senza_risposta» per la salute. Senza successore il giro resta.
#[tokio::test]
async fn a_stopped_agent_replaced_by_a_successor_in_the_same_chat_gets_no_fallback() {
    let stopped = || {
        let mut m = orphan_messages();
        let r = &mut m["messages"][1]["blocks"][0]["results"][0];
        r["status"] = json!("stopped");
        r["text"] = json!("");
        m
    };
    let t = orphan_at();
    let (h, id) = orphan_harness("orphan-replaced", "printf '%s' 'NO_REPLY'");
    *h.probe.messages.lock().unwrap() = Ok(stopped());
    // il successore: partito 20 s dopo la fine del primo, stessa chat e stesso thread
    let next = h.job("1", "dm", &owner_dm(), "agent", "succ-1", "Lo stesso lavoro, rifatto");
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET started = ?2, registered = ?2 WHERE id = ?1", (next, t + 18_000)).unwrap();
    set_live(&h, vec![live_agent(ORPHAN_AGENT, ORPHAN_LABEL, "ended", t - 6 * MIN, Some(t - 2_000)), live_agent("succ-1", "Lo stesso lavoro, rifatto", "working", t + 18_000, None)]);
    h.tick(t + MIN).await;
    assert!(h.calls().is_empty(), "{:?}", h.calls());
    assert!(h.texts().is_empty(), "{:?}", h.texts());
    assert_eq!(h.logged("ospite_senza_risposta"), 0);
    assert_eq!(h.state(id).0, "closed");
    assert_eq!(h.state(next).0, "running");
    h.done();
    // senza successore il padre ha il suo giro, come sempre
    let (h, _) = orphan_harness("orphan-stopped-alone", "printf '%s' 'NO_REPLY'");
    *h.probe.messages.lock().unwrap() = Ok(stopped());
    h.tick(t + MIN).await;
    assert_eq!(h.calls().len(), 1, "{:?}", h.calls());
    h.done();
}

/// Two siblings of the same fan-out, launched in parallel in the same chat: the first one is stopped while the second, started
/// after it but before its end, is still running. The second is not its successor, so the parent gets the fallback round.
#[tokio::test]
async fn a_stopped_agent_with_a_parallel_sibling_still_running_gets_the_fallback() {
    let mut m = orphan_messages();
    let r = &mut m["messages"][1]["blocks"][0]["results"][0];
    r["status"] = json!("stopped");
    r["text"] = json!("");
    let t = orphan_at();
    let (h, id) = orphan_harness("orphan-sibling", "printf '%s' 'NO_REPLY'");
    *h.probe.messages.lock().unwrap() = Ok(m);
    // the sibling: same chat and thread, started one minute after the first one, while it was still running
    let sibling = h.job("1", "dm", &owner_dm(), "agent", "sib-1", "The other half of the fan-out");
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET started = ?2, registered = ?2 WHERE id = ?1", (sibling, t - 5 * MIN)).unwrap();
    set_live(&h, vec![live_agent(ORPHAN_AGENT, ORPHAN_LABEL, "ended", t - 6 * MIN, Some(t - 2_000)), live_agent("sib-1", "The other half of the fan-out", "working", t - 5 * MIN, None)]);
    h.tick(t + MIN).await;
    assert_eq!(h.calls().len(), 1, "{:?}", h.calls());
    assert_eq!(h.logged("esito_sostituito"), 0);
    assert_eq!(h.state(id).0, "closed");
    assert_eq!(h.state(sibling).0, "running");
    h.done();
}

/// Il caso del 16/11 (lavoro 742, thread Discord di Acme): l'agente scrive un esito vero, Topics non sveglia il padre e
/// scrive la riga di ripiego; il padre, svegliato da qui, risponde col testo finale ma non manda niente in chat. Alle 21:32
/// il proprietario ha avuto «✅ …: finito» e l'esito vero solo dopo il suo «?», tre ore più tardi. Ora la riga porta l'esito
/// dell'agente col ✅ (non ha detto di non essere partito), mai «finito» e mai «⚠️ … nessuno ha ripreso il lavoro».
#[tokio::test]
async fn the_16_nov_case_a_readable_outcome_reaches_the_chat_instead_of_a_bare_finished() {
    const AGENT: &str = "e1b26819-99f1-4bdb-ba24-e4443bed278a";
    const LABEL: &str = "Acme: ricerca del vocabolario visivo e palette nuova";
    let outcome = "Uno sfondo come il Grainient non va per Acme: troppo decorativo per un gestionale, meglio una griglia quieta con un solo accento caldo.";
    let at = day() + 113 * MIN;
    let h = Harness::new("orphan-742", "printf '%s' 'ok, letto'");
    let id = h.job("1", "dm", &owner_dm(), "agent", AGENT, LABEL);
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET started = ?2, registered = ?3 WHERE id = ?1", (id, at - 6 * MIN, at - 5 * MIN)).unwrap();
    set_live(&h, vec![live_agent(AGENT, LABEL, "ended", at - 6 * MIN, Some(at - 1_000))]);
    // la riga di ripiego: ruolo assistant, blocco subagent-result, nessuna risposta del padre
    let mut row = wake_result("r742", AGENT, "completed", &format!("{outcome}\n\nLa palette nuova sta nel file di lavoro."), at);
    row["role"] = json!("assistant");
    row["endReason"] = json!("done");
    h.set_messages(vec![row]);
    h.tick(at + MIN).await;
    // il padre ha il testo dell'agente e un giro per rispondere
    let calls = h.calls();
    assert_eq!(calls.len(), 1, "un giro al padre: {calls:?}");
    assert!(calls[0].contains("Uno sfondo come il Grainient"), "{}", calls[0]);
    // il giro non ha mandato niente: l'esito arriva lo stesso, e una volta sola
    let lines = h.texts();
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert_eq!(lines[0], format!("✅ {LABEL}: {outcome}"), "{lines:?}");
    let all = h.all_outbox_text();
    assert!(!all.contains("finito") && !all.contains("nessuno ha ripreso"), "{all}");
    assert_eq!(h.state(id).0, "closed");
    h.tick(at + 30 * MIN).await;
    assert_eq!((h.calls().len(), h.texts().len()), (1, 1));
    h.done();
}

/// 27/11 19:52, thread AboutPharma: il padre aveva fermato lui l'agente (nessun testo), il giro sull'esito orfano gli ha
/// chiesto cosa dire e lui ha risposto col testo finale invece che con `jc s`. Ad il proprietario arrivava «⏸️ … non ho l'esito
/// dell'agente, non so se il lavoro è stato fatto». Senza un esito dell'agente parte la risposta del padre, una volta sola.
#[tokio::test]
async fn the_27_nov_case_a_stopped_agent_with_no_text_lets_the_parent_answer_reach_the_chat() {
    const AGENT: &str = "df4f09cf-b6a3-42b8-85f6-c57899a8e012";
    const LABEL: &str = "Slide Fiera Demo Award: art generate con AI sulle prime 5, linea scura";
    let said = "Il giro lento sulle riviste l'ho fermato io. Le rifà l'agente su Opus con ChatGPT, partito alle 19:50.";
    let at = day() + 113 * MIN;
    let h = Harness::new("orphan-blank", &format!("printf '%s' \"{said}\""));
    let id = h.job("1", "dm", &owner_dm(), "agent", AGENT, LABEL);
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET started = ?2, registered = ?3 WHERE id = ?1", (id, at - 6 * MIN, at - 5 * MIN)).unwrap();
    set_live(&h, vec![live_agent(AGENT, LABEL, "ended", at - 6 * MIN, Some(at - 1_000))]);
    let mut row = wake_result("r27", AGENT, "stopped", "", at);
    row["role"] = json!("assistant");
    row["endReason"] = json!("done");
    h.set_messages(vec![row]);
    h.tick(at + MIN).await;
    let calls = h.calls();
    assert_eq!(calls.len(), 1, "un giro al padre: {calls:?} {:?}", h.texts());
    assert!(calls[0].contains("(nessun testo)"), "{}", calls[0]);
    let lines = h.texts();
    assert_eq!(lines, vec![said.to_string()], "{lines:?}");
    assert!(!h.all_outbox_text().contains("non ho l'esito"), "{}", h.all_outbox_text());
    h.tick(at + 30 * MIN).await;
    assert_eq!((h.calls().len(), h.texts().len()), (1, 1));
    h.done();
}

/// Lo stesso giro, ma la risposta del padre è un guasto del provider scritto come testo: non parte in chat al posto della
/// riga, che resta l'unico messaggio (revisione del 27/11 sulla cura delle 19:52).
#[tokio::test]
async fn a_provider_error_as_the_parent_answer_leaves_the_fallback_line() {
    const AGENT: &str = "df4f09cf-b6a3-42b8-85f6-c57899a8e012";
    const LABEL: &str = "Slide Fiera Demo Award: art generate con AI sulle prime 5, linea scura";
    let at = day() + 113 * MIN;
    let h = Harness::new("orphan-blank-error", "printf '%s' 'API Error: 529 overloaded'");
    let id = h.job("1", "dm", &owner_dm(), "agent", AGENT, LABEL);
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET started = ?2, registered = ?3 WHERE id = ?1", (id, at - 6 * MIN, at - 5 * MIN)).unwrap();
    set_live(&h, vec![live_agent(AGENT, LABEL, "ended", at - 6 * MIN, Some(at - 1_000))]);
    let mut row = wake_result("r27e", AGENT, "stopped", "", at);
    row["role"] = json!("assistant");
    row["endReason"] = json!("done");
    h.set_messages(vec![row]);
    h.tick(at + MIN).await;
    assert_eq!(h.calls().len(), 1, "un giro al padre");
    let lines = h.texts();
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert!(lines[0].contains("non ho l'esito") && !lines[0].contains("API Error"), "{lines:?}");
    h.done();
}

/// Una chat affollata: dopo la riga di ripiego sono arrivati altri 45 messaggi (la conversazione col proprietario non si
/// ferma). Con la finestra di 30 il ripiego usciva dalla lettura e la chat riceveva «⏸️ non ho l'esito» con l'esito già
/// scritto da Topics; con `MESSAGES_LIMIT` l'esito arriva.
#[tokio::test]
async fn a_busy_topic_does_not_push_the_fallback_row_out_of_the_window() {
    const AGENT: &str = "e1b26819-99f1-4bdb-ba24-e4443bed278a";
    const LABEL: &str = "Acme: ricerca del vocabolario visivo e palette nuova";
    let outcome = "Uno sfondo come il Grainient non va per Acme: troppo decorativo per un gestionale.";
    let at = day() + 113 * MIN;
    let h = Harness::new("orphan-busy", "printf '%s' 'ok, letto'");
    let id = h.job("1", "dm", &owner_dm(), "agent", AGENT, LABEL);
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET started = ?2, registered = ?3 WHERE id = ?1", (id, at - 6 * MIN, at - 5 * MIN)).unwrap();
    set_live(&h, vec![live_agent(AGENT, LABEL, "ended", at - 6 * MIN, Some(at - 1_000))]);
    let mut row = wake_result("r742", AGENT, "completed", outcome, at);
    row["role"] = json!("assistant");
    row["endReason"] = json!("done");
    let mut rows = vec![row];
    for n in 0..45 {
        rows.push(answer(&format!("a{n}"), &format!("u{n}"), Some("done"), "ok", at + (n + 1) * 1_000));
    }
    h.set_messages(rows);
    h.tick(at + 2 * MIN).await;
    assert_eq!(h.calls().len(), 1, "un giro al padre: {:?}", h.calls());
    let lines = h.texts();
    assert_eq!(lines, vec![format!("✅ {LABEL}: {outcome}")], "{lines:?}");
    h.done();
}

/// (b) Un agente senza esito letto non produce mai il testo «finito», né senza risveglio né con un guasto di Topics.
#[tokio::test]
async fn an_agent_without_a_read_outcome_never_gets_the_finished_line() {
    // nessun risveglio e nessun ripiego: dopo dieci minuti la riga dice che l'esito non c'è
    let h = Harness::new("agent-nowake", "printf mai");
    let id = h.job("1", "dm", &owner_dm(), "agent", "ag1", "Pagina del patto");
    set_live(&h, vec![live_agent("ag1", "Pagina del patto", "ended", day(), Some(day() + 5 * MIN))]);
    h.tick(day() + 16 * MIN).await;
    let lines = h.texts();
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert!(lines[0].starts_with("⏸️ Pagina del patto") && !lines[0].contains("finito") && !lines[0].starts_with('✅'), "{lines:?}");
    assert_eq!(h.state(id).0, "closed");
    h.done();
    // un risveglio la cui risposta è un guasto di Topics e un risultato senza testo: neanche qui «finito»
    let h = Harness::new("agent-empty", "printf mai");
    h.job("1", "dm", &owner_dm(), "agent", "ag1", "Pagina del patto");
    set_live(&h, vec![live_agent("ag1", "Pagina del patto", "ended", day(), Some(day() + 5 * MIN))]);
    let mut a = answer("a1", "w1", Some("done"), "⚠️ Quota esaurita", day() + 6 * MIN);
    a["blocks"] = json!([{"kind": "error", "message": "quota"}]);
    h.set_messages(vec![wake_result("w1", "ag1", "completed", "", day() + 6 * MIN), a]);
    h.tick(day() + 7 * MIN).await;
    let all = h.all_outbox_text();
    assert!(!all.contains("finito"), "{all}");
    assert!(h.texts().iter().all(|t| t.starts_with("⏸️")), "{:?}", h.texts());
    h.done();
}

/// Un esito che dice «non è partito», «fallito», «in coda» non prende ✅; uno che riferisce il lavoro fatto sì.
#[tokio::test]
async fn an_outcome_that_reports_a_failure_never_gets_the_green_tick() {
    for (text, ok) in [
        ("Il compito non è partito: delegate è uscito con codice 11.", false),
        ("Il lavoro è fallito alla terza pagina.", false),
        ("Tutto in coda nel hub, non ha lavorato nessuno.", false),
        ("La tabella è online: build e controlli escono 0.", true),
    ] {
        let h = Harness::new("agent-verdict", "printf mai");
        h.job("1", "dm", &owner_dm(), "agent", "ag1", "Pagina del patto");
        set_live(&h, vec![live_agent("ag1", "Pagina del patto", "ended", day(), Some(day() + 5 * MIN))]);
        // il padre risponde NO_REPLY al risveglio: la riga la scrive il codice con l'esito dell'agente
        h.set_messages(vec![wake_result("w1", "ag1", "completed", text, day() + 6 * MIN), answer("a1", "w1", Some("done"), "NO_REPLY", day() + 6 * MIN)]);
        h.tick(day() + 7 * MIN).await;
        let lines = h.texts();
        assert_eq!(lines.len(), 1, "{lines:?}");
        assert_eq!(lines[0].starts_with("✅"), ok, "{text}: {lines:?}");
        h.done();
    }
}


// ======================= cure del 19/11: esiti di notte, ripiego da Topics, lavori fermi, Topics muto =======================

/// Un turno del proprietario scritto da lui (non un richiamo del sistema) a `at`, in una chat `chat_type`.
fn owner_wrote(h: &Harness, chat: &str, chat_type: &str, at: i64) {
    let meta = serde_json::to_string(&owner_dm()).unwrap();
    h.db.lock()
        .unwrap()
        .execute(
            "INSERT INTO turns (key, channel, chat, thread, chat_type, text, status, created, meta) VALUES (?1, 'whatsapp', ?2, NULL, ?3, '', 'done', ?4, ?5)",
            (format!("whatsapp:{chat}"), chat, chat_type, at, meta),
        )
        .unwrap();
}

/// Cura 1: di notte l'esito di un gruppo parte subito se il proprietario è sveglio (ha scritto da meno di un'ora, in un'altra chat);
/// un turno di un cron col Meta del proprietario non lo fa sveglio. Il 17/11 (lavoro 900) aveva scritto alle 21:51 e l'esito
/// è arrivato alle 8.
#[tokio::test]
async fn at_night_a_group_outcome_goes_out_when_the_owner_is_awake() {
    let h = Harness::new("night-awake", "printf mai");
    let gr = h.job("77", "group", &Meta { agent: "main".into(), owner: true, ..Default::default() }, "command", "p-gr", "migrazione");
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [script("p-gr", "done", Some(0), day())]});
    h.set_messages(vec![wake_exit("w-gr", "p-gr", day() + 6 * MIN), answer("a-gr", "w-gr", Some("done"), "Migrazione fatta.", day() + 6 * MIN)]);
    // 23:20 di Roma: solo un cron ha girato da poco, col Meta del proprietario
    owner_wrote(&h, "cron-x", "cron", utc(22, 10));
    h.tick(utc(22, 20)).await;
    assert!(h.texts().is_empty(), "un cron non è Owner sveglio: {:?}", h.texts());
    assert_eq!(h.state(gr).0, "ended");
    // il proprietario scrive nel suo privato alle 23:25: l'esito del gruppo parte al giro dopo, non alle 8
    owner_wrote(&h, "1", "dm", utc(22, 25));
    h.tick(utc(22, 26)).await;
    assert_eq!(h.texts(), ["Migrazione fatta."]);
    assert_eq!(h.state(gr).0, "closed");
    h.done();
}

/// Cura 2: un agente finito senza risveglio nel padre. Prima del ripiego si legge la sua chat in Topics, e l'esito che c'è
/// parte al posto di «non ho l'esito dell'agente» (18/11, lavoro 930: «5.100 €» c'era, è partito il ⏸️).
#[tokio::test]
async fn without_a_wake_the_agent_reply_read_from_topics_is_the_outcome() {
    let h = Harness::new("reply-from-topics", "printf mai");
    let id = h.job("1", "dm", &owner_dm(), "agent", "a1", "conto stipendi");
    *h.probe.live.lock().unwrap() = json!({"rows": [{"kind": "agent", "id": "a1", "name": "conto stipendi", "state": "ended", "startedAt": iso(day()), "endedAt": iso(day() + 4 * MIN)}]});
    *h.probe.reply.lock().unwrap() = Ok(Some("Risultato: restano 3 stipendi da 1.700 €, cioè 5.100 €.".into()));
    h.tick(day() + 5 * MIN).await;
    assert!(h.texts().is_empty(), "prima dei dieci minuti niente: {:?}", h.texts());
    assert_eq!(h.probe.calls("agent-reply"), 0, "la chat dell'agente si legge solo quando il ripiego sta per partire");
    h.tick(day() + 15 * MIN).await;
    assert_eq!(h.probe.calls("agent-reply"), 1);
    let texts = h.texts();
    assert_eq!(texts.len(), 1, "{texts:?}");
    assert!(texts[0].starts_with("✅ conto stipendi:") && texts[0].contains("5.100 €"), "{texts:?}");
    assert_eq!(h.state(id).0, "closed");
    h.done();
}

/// Card 5e7af567 (05/12, lavoro 2258): un agente del proprietario finito senza risveglio nel padre. Il suo ultimo testo era
/// per il padre («lo lanci tu»): incollato in chat, il passo dopo non lo faceva nessuno. Il padre ha un giro con quel testo.
#[tokio::test]
async fn without_a_wake_the_owner_agent_outcome_goes_to_the_parent_not_raw_to_chat() {
    let h = Harness::new("unwoken-to-parent", "\"$BIN\" s 'Revisore lanciato, ti mando il suo esito appena arriva.'");
    let id = h.job("1", "dm", &owner_dm(), "agent", "a1", "giro sul forum");
    *h.probe.live.lock().unwrap() = json!({"rows": [{"kind": "agent", "id": "a1", "name": "giro sul forum", "state": "ended", "startedAt": iso(day()), "endedAt": iso(day() + 4 * MIN)}]});
    *h.probe.reply.lock().unwrap() = Ok(Some("Il giro è fatto. Non ho lanciato il revisore: lo lanci tu.".into()));
    h.tick(day() + 4 * MIN + 10 * MIN + MIN).await;
    let calls = h.calls();
    assert_eq!(calls.len(), 1, "un giro al padre: {calls:?}");
    assert!(calls[0].contains("Non ho lanciato il revisore: lo lanci tu.") && calls[0].contains("giro sul forum"), "{}", calls[0]);
    assert!(calls[0].contains("NO_REPLY qui non è ammesso"), "{}", calls[0]);
    let all = h.all_outbox_text();
    assert!(!all.contains("lo lanci tu"), "il testo per il padre non va in chat: {all}");
    assert!(all.contains("Revisore lanciato"), "{all}");
    assert_eq!(h.state(id).0, "closed");
    // una volta sola
    h.tick(day() + 60 * MIN).await;
    assert_eq!(h.calls().len(), 1);
    assert!(!h.all_outbox_text().contains("lo lanci tu"));
    h.done();
}

/// Cura 2, il resto: se Topics non dà un esito il ripiego di prima resta.
#[tokio::test]
async fn without_a_wake_and_nothing_from_topics_the_fallback_stays() {
    let h = Harness::new("reply-none", "printf mai");
    h.job("1", "dm", &owner_dm(), "agent", "a1", "conto stipendi");
    *h.probe.live.lock().unwrap() = json!({"rows": [{"kind": "agent", "id": "a1", "name": "conto stipendi", "state": "ended", "startedAt": iso(day()), "endedAt": iso(day() + 4 * MIN)}]});
    h.tick(day() + 15 * MIN).await;
    let texts = h.texts();
    assert_eq!(texts.len(), 1, "{texts:?}");
    assert!(texts[0].starts_with("⏸️ conto stipendi") && texts[0].contains("non ho l'esito"), "{texts:?}");
    h.done();
}

/// La forma vera della chat di un sottoagente: `content` incolla i blocchi di testo, l'esito è l'ultimo blocco `text`;
/// una risposta in volo o chiusa male non è un esito.
#[test]
fn the_last_reply_is_the_last_text_block_of_a_finished_answer() {
    use jarvis_channels::launch::last_reply;
    let done = json!({"messages": [
        {"role": "user", "content": "Compito"},
        {"role": "assistant", "endReason": "done", "content": "Scarico gli allegati.Leggo la chat.**Risultato: 5.100 €.**",
         "blocks": [{"kind": "thinking", "text": "pensiero"}, {"kind": "text", "text": "Scarico gli allegati."}, {"kind": "tool"},
                    {"kind": "text", "text": "**Risultato: 5.100 €.**"}, {"kind": "tool"}]}
    ]});
    assert_eq!(last_reply(&done).as_deref(), Some("**Risultato: 5.100 €.**"));
    let mut flying = done.clone();
    flying["messages"][1].as_object_mut().unwrap().remove("endReason");
    assert_eq!(last_reply(&flying), None, "risposta in volo");
    let mut failed = done.clone();
    failed["messages"][1]["endReason"] = json!("error");
    assert_eq!(last_reply(&failed), None, "chiusa male");
    let progress = json!({"messages": [{"role": "assistant", "endReason": "done", "content": "⏳ ancora in corsa"}]});
    assert_eq!(last_reply(&progress), None, "un avanzamento");
    let as_string = json!({"messages": [{"role": "assistant", "endReason": "done", "content": "x", "blocks": "[{\"kind\": \"text\", \"text\": \"Fatto.\"}]"}]});
    assert_eq!(last_reply(&as_string).as_deref(), Some("Fatto."));
}

/// Un agente in corso per Topics fermo da `last_step_at` ore sullo stesso passo, nel gruppo `chat_type`.
fn stale_agent(h: &Harness, chat_type: &str, preview: &str, said: &str, said_at: i64) -> i64 {
    let id = h.job("77", chat_type, &Meta { agent: "main".into(), owner: true, ..Default::default() }, "agent", "a1", "ricerca lunga");
    *h.probe.live.lock().unwrap() = json!({"rows": [{"kind": "agent", "id": "a1", "name": "ricerca lunga", "runtime": "topics", "preview": preview, "state": "working", "startedAt": iso(day())}]});
    let c = h.db.lock().unwrap();
    c.execute("UPDATE bg_jobs SET last_step = ?2, last_step_at = ?3 WHERE id = ?1", rusqlite::params![id, said, said_at]).unwrap();
    // l'ultimo segno di vita dell'agente è quando ha detto quel passo
    *h.probe.activity.lock().unwrap() = Ok(Some(said_at));
    // gli avvisi fino al 90 già detti: resta solo la cadenza dei passi
    for m in ["start", "15", "45", "90"] {
        c.execute("INSERT INTO bg_notes (job_id, mark) VALUES (?1, ?2)", rusqlite::params![id, m]).unwrap();
    }
    id
}

/// I prompt arrivati all'agente che ha lanciato il lavoro per il giro sul lavoro fermo.
fn stale_calls(h: &Harness) -> Vec<String> {
    h.calls().into_iter().filter(|c| c.contains("(lavoro fermo)")).collect()
}

/// Cura 3 (23/11): il passo letto dall'avviso orario (`step_checked` appena scritto) non deve bloccare la chiusura. Prima la
/// rilettura propria partiva solo a `step_checked` vecchio, ma l'avviso lo rinfrescava a ogni giro: 1 chiusura in 7 giorni,
/// e i lavori 1177 e 1259 fermi da 9 ore. Ora il passo in archivio, già letto da meno di un'ora, decide da solo.
#[tokio::test]
async fn a_stale_agent_is_closed_even_when_the_hourly_notice_just_read_its_step() {
    let h = Harness::new("stale-just-read", "printf NO_REPLY");
    let now = day() + 8 * 60 * MIN;
    let id = stale_agent(&h, "group", "Puoi chiudere la sessione.", "Puoi chiudere la sessione.", now - 7 * 60 * MIN);
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET step_checked = ?2 WHERE id = ?1", (id, now - 10 * MIN)).unwrap();
    h.tick(now).await;
    assert_eq!(h.state(id).0, "closed", "il passo letto dieci minuti fa è lo stesso di sette ore fa");
    assert_eq!(stale_calls(&h).len(), 1, "{:?}", h.calls());
    h.done();
}

/// Cura 3: dopo due ore sullo stesso passo l'agente si chiude, e il giro va a chi l'aveva lanciato, non una ✅ in chat.
/// Il testo dice come riprenderlo: `send_to_agent` all'agente, o `spawn_agent` con `retry_of=<ref>`.
#[tokio::test]
async fn an_agent_on_the_same_step_for_two_hours_is_closed_and_its_parent_is_asked_to_resume_it() {
    let h = Harness::new("stale", "printf 'Lo riprendo ora.'");
    let id = stale_agent(&h, "group", "Lancio i test.", "Lancio i test.", day() + 30 * MIN);
    h.tick(day() + 6 * 60 * MIN + 29 * MIN).await;
    assert_eq!(h.state(id).0, "running", "1 ora e 59: non ancora");
    h.tick(day() + 6 * 60 * MIN + 31 * MIN).await;
    assert_eq!(h.state(id).0, "closed", "chiuso al momento del giro, così un send_to_agent lo registra come lavoro nuovo");
    let calls = stale_calls(&h);
    assert_eq!(calls.len(), 1, "{:?}", h.calls());
    assert!(calls[0].contains("«ricerca lunga»") && calls[0].contains("da 6 ore") && calls[0].contains("«Lancio i test.»"), "{}", calls[0]);
    assert!(calls[0].contains("send_to_agent") && calls[0].contains("agent_id=a1") && calls[0].contains("retry_of=a1"), "{}", calls[0]);
    assert!(calls[0].contains("NO_REPLY qui non è ammesso"), "{}", calls[0]);
    // la risposta del padre scritta come testo arriva in chat; mai una ✅ sul lavoro non finito
    let texts = h.texts();
    assert!(texts.iter().any(|t| t == "Lo riprendo ora."), "{texts:?}");
    assert!(!texts.iter().any(|t| t.starts_with("✅")), "{texts:?}");
    // il giro è uno solo, e dopo la chiusura niente più
    h.tick(day() + 8 * 60 * MIN).await;
    assert_eq!(stale_calls(&h).len(), 1);
    assert_eq!(h.logged("bg_fermo"), 1);
    h.done();
}

/// Cura 3, il resto: sotto le due ore, o con un passo diverso, il lavoro è vivo. Il passo nuovo si registra e il conto riparte.
#[tokio::test]
async fn an_agent_with_a_new_step_or_under_two_hours_stays_open() {
    let h = Harness::new("stale-moving", "printf mai");
    let id = stale_agent(&h, "group", "Apro la PR.", "Lancio i test.", day() + 30 * MIN);
    let at = day() + 7 * 60 * MIN;
    // il passo nuovo viene da un messaggio nuovo della sua chat
    *h.probe.activity.lock().unwrap() = Ok(Some(at - 20 * MIN));
    h.tick(at).await;
    assert_eq!(h.state(id).0, "running");
    let (step, step_at): (String, i64) = h.db.lock().unwrap().query_row("SELECT last_step, last_step_at FROM bg_jobs WHERE id = ?1", [id], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
    assert_eq!((step.as_str(), step_at), ("Apro la PR.", at));
    assert!(stale_calls(&h).is_empty(), "{:?}", h.calls());
    // lo stesso passo da un'ora e mezza: sotto la soglia, anche con il passo già letto da poco
    let h2 = Harness::new("stale-under", "printf mai");
    let id2 = stale_agent(&h2, "group", "Lancio i test.", "Lancio i test.", day() + 30 * MIN);
    h2.db.lock().unwrap().execute("UPDATE bg_jobs SET step_checked = ?2 WHERE id = ?1", (id2, day() + 6 * 60 * MIN)).unwrap();
    h2.tick(day() + 6 * 60 * MIN + 10 * MIN).await;
    assert_eq!(h2.state(id2).0, "running");
    assert!(stale_calls(&h2).is_empty());
    h2.done();
    h.done();
}

/// Una sola ripresa per catena: un lavoro che è già il secondo tentativo, o che ha già un rilancio nella catena, o un agente
/// che ha già avuto il suo giro (un `send_to_agent` lo rimette in registro da capo), non si rilancia: il giro dice cosa è successo.
#[tokio::test]
async fn a_second_stale_close_in_the_same_chain_does_not_ask_to_relaunch() {
    let h = Harness::new("stale-second", "printf mai");
    let id = stale_agent(&h, "group", "Lancio i test.", "Lancio i test.", day() + 30 * MIN);
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET attempt = 2 WHERE id = ?1", [id]).unwrap();
    h.tick(day() + 7 * 60 * MIN).await;
    let calls = stale_calls(&h);
    assert_eq!(calls.len(), 1, "{:?}", h.calls());
    assert!(calls[0].contains("NON rilanciarlo di nuovo") && calls[0].contains("jc s"), "{}", calls[0]);
    assert!(!calls[0].contains("send_to_agent") && !calls[0].contains("retry_of"), "{}", calls[0]);
    h.done();
    // lo stesso agente con un giro già fatto (la riga di prima è stata sostituita da un send_to_agent)
    let h = Harness::new("stale-second-asked", "printf mai");
    let id = stale_agent(&h, "group", "Lancio i test.", "Lancio i test.", day() + 30 * MIN);
    let topic: String = h.db.lock().unwrap().query_row("SELECT topic_id FROM bg_jobs WHERE id = ?1", [id], |r| r.get(0)).unwrap();
    h.db.lock().unwrap().execute("INSERT INTO bg_stale_asked (topic_id, ref, at) VALUES (?1, 'a1', 1)", [topic]).unwrap();
    h.tick(day() + 7 * 60 * MIN).await;
    let calls = stale_calls(&h);
    assert_eq!(calls.len(), 1, "{:?}", h.calls());
    assert!(calls[0].contains("NON rilanciarlo di nuovo") && !calls[0].contains("retry_of"), "{}", calls[0]);
    h.done();
}

/// Il padre riprende l'agente fermo con `send_to_agent`: l'incarico entra nel registro come lavoro nuovo (la riga chiusa del
/// fermo viene sostituita), così il suo esito arriva a chi l'aveva chiesto; e il suo fermo successivo non si rilancia da capo.
#[tokio::test]
async fn a_send_to_agent_after_the_stale_close_registers_the_resumed_agent_as_a_new_job() {
    let h = Harness::new("stale-resume", "printf 'Lo riprendo.'");
    let old = stale_agent(&h, "group", "Lancio i test.", "Lancio i test.", day() + 30 * MIN);
    // la chiamata del padre parte durante il giro, che gira all'ora vera
    let real = store::now_ms();
    h.set_messages(vec![assistant_with("a1", "u1", vec![send_to_agent_block("a1", real + 2_000, true)], "Lo riprendo.", real + 2_000)]);
    h.tick(day() + 7 * 60 * MIN).await;
    let rows: Vec<(i64, String, i64)> = {
        let c = h.db.lock().unwrap();
        let mut q = c.prepare("SELECT id, state, attempt FROM bg_jobs WHERE ref = 'a1'").unwrap();
        q.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap().map(Result::unwrap).collect()
    };
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert!(rows[0].0 != old && rows[0].1 == "running", "{rows:?}");
    // la ripresa resta segnata sull'agente, non sulla riga sostituita: il suo prossimo fermo non chiede un altro rilancio
    let asked: i64 = h.db.lock().unwrap().query_row("SELECT COUNT(*) FROM bg_stale_asked WHERE ref = 'a1'", [], |r| r.get(0)).unwrap();
    assert_eq!(asked, 1);
    h.done();
}

/// 23/11, lavoro 1177: un agente che ha già svegliato il padre con i suoi turni intermedi, poi fermo, veniva chiuso dal
/// risveglio di prima (già consegnato: il padre aveva risposto NO_REPLY) e non riceveva né il giro né la riga ⏸️. Per un
/// agente chiuso perché fermo conta solo ciò che arriva dopo la chiusura: un risveglio di prima non è il suo esito.
#[tokio::test]
async fn an_earlier_wake_of_the_agent_does_not_swallow_the_stale_close() {
    let h = Harness::new("stale-old-wake", "printf mai");
    let id = stale_agent(&h, "group", "Aspetto la CI.", "Aspetto la CI.", day() + 30 * MIN);
    h.set_messages(vec![wake_result("w1", "a1", "completed", "Ho aperto la PR, aspetto la CI.", day() + 40 * MIN), answer("a1", "w1", Some("done"), "NO_REPLY", day() + 41 * MIN)]);
    h.tick(day() + 7 * 60 * MIN).await;
    assert_eq!(stale_calls(&h).len(), 1, "il padre riceve il giro sul fermo: {:?}", h.calls());
    let (state, wake) = h.state(id);
    assert_eq!((state.as_str(), wake), ("closed", None), "chiuso dal giro, non dal risveglio di prima");
    h.done();
}

/// 23/11, lavoro 1237: il risveglio di prima era un avanzamento («⏳ …»), e `follow_on` riapriva il lavoro appena chiuso
/// per fermo (`esito_avanzamento` un secondo dopo `bg_fermo`): chiuso due volte, la seconda dopo mezzo minuto. Un fermo
/// chiuso resta chiuso: un avanzamento di prima non lo riapre, e il giro al padre parte una volta sola.
#[tokio::test]
async fn an_earlier_progress_wake_does_not_reopen_a_stale_close() {
    let h = Harness::new("stale-old-progress", "printf mai");
    let id = stale_agent(&h, "group", "Aspetto la CI.", "Aspetto la CI.", day() + 30 * MIN);
    h.set_messages(vec![wake_result("w1", "a1", "completed", "⏳ Cornice fatta, mancano le catture.", day() + 40 * MIN), answer("a1", "w1", Some("done"), "NO_REPLY", day() + 41 * MIN)]);
    h.tick(day() + 7 * 60 * MIN).await;
    h.tick(day() + 7 * 60 * MIN + MIN / 2).await;
    assert_eq!(h.state(id).0, "closed");
    assert!(!has_note(&h, id, "avanzamento"), "un avanzamento di prima non riapre il fermo");
    assert_eq!(h.logged("bg_fermo"), 1);
    assert_eq!(stale_calls(&h).len(), 1, "{:?}", h.calls());
    h.done();
}

/// Un avanzamento arrivato DOPO la chiusura per fermo vuol dire che l'agente è vivo: il lavoro torna in corso, la nota «fermo»
/// se ne va (la sua fine vera non deve uscire come «fermo da N ore») e il passo conta da lì, così il fermo non lo richiude
/// al tick dopo e il padre non riceve un giro per riprendere un agente che sta lavorando.
#[tokio::test]
async fn a_progress_after_the_stale_close_reopens_the_agent_for_good() {
    let h = Harness::new("stale-then-alive", "printf mai");
    let id = stale_agent(&h, "group", "Aspetto la CI.", "Aspetto la CI.", day() + 30 * MIN);
    let now = day() + 7 * 60 * MIN;
    // l'avanzamento è più recente della chiusura (che avviene a `now`): ora vera del tick + qualche secondo
    h.set_messages(vec![wake_result("w1", "a1", "completed", "⏳ Cornice fatta, mancano le catture.", now + 5_000), answer("a1", "w1", Some("done"), "NO_REPLY", now + 6_000)]);
    h.tick(now).await;
    h.tick(now + MIN).await;
    assert_eq!(h.state(id).0, "running", "{:?}", h.calls());
    assert!(!has_note(&h, id, "fermo"));
    assert!(stale_calls(&h).is_empty(), "{:?}", h.calls());
    h.done();
}

/// Se il giro al padre non porta niente in chat (NO_REPLY), la chat non resta muta: la riga di ripiego dice che era fermo e
/// che non si sa se è finito. Mai ✅.
#[tokio::test]
async fn when_the_parent_says_nothing_the_fallback_line_for_a_stale_agent_is_not_a_check_mark() {
    let h = Harness::new("stale-fallback", "printf NO_REPLY");
    stale_agent(&h, "group", "Fatto, resta la tua scelta.", "Fatto, resta la tua scelta.", day() + 30 * MIN);
    h.tick(day() + 7 * 60 * MIN).await;
    let texts = h.texts();
    let lines: Vec<&String> = texts.iter().filter(|t| t.contains("ricerca lunga") && t.contains("fermo da")).collect();
    assert_eq!(lines.len(), 1, "{texts:?}");
    assert!(lines[0].starts_with("⏸️ ricerca lunga: fermo da 6 ore") && lines[0].contains("non so se è finito"), "{texts:?}");
    assert!(!texts.iter().any(|t| t.starts_with("✅")), "{texts:?}");
    h.done();
}

/// «Fermato con stop_agent» nella frase di live-work è un turno interrotto, non l'agente fermato da una persona (24/11: il
/// lavoro 1279, chiuso così, ha fatto 74 turni dopo). La frase da sola non chiude niente: a due ore senza segni di vita
/// l'agente si chiude come ogni fermo, e il padre riceve il giro per riprenderlo. «Fermato» lo dice solo lo stato di Topics.
#[tokio::test]
async fn a_stop_agent_sentence_alone_closes_nothing_and_silence_closes_it_as_stale() {
    let h = Harness::new("stale-stopped", "printf mai");
    let step = "Fermato prima di finire il turno: fermato con stop_agent";
    let id = stale_agent(&h, "group", step, step, day() + 30 * MIN);
    h.tick(day() + 5 * 60 * MIN).await;
    assert_eq!(h.state(id).0, "running", "un'ora e mezza senza messaggi: non ancora");
    assert!(!has_note(&h, id, "fermato"));
    h.tick(day() + 7 * 60 * MIN).await;
    assert_eq!(h.state(id).0, "closed");
    assert!(has_note(&h, id, "fermo") && !has_note(&h, id, "fermato"));
    assert_eq!(stale_calls(&h).len(), 1, "{:?}", h.calls());
    h.done();
}

/// Cura 3 con la regola della notte: chiuso di notte mentre il proprietario dorme, il giro al padre aspetta le 8 (nei gruppi).
#[tokio::test]
async fn a_stale_agent_closed_at_night_waits_for_the_morning_in_a_group() {
    let h = Harness::new("stale-night", "printf mai");
    let id = stale_agent(&h, "group", "Fatto, resta la tua scelta.", "Fatto, resta la tua scelta.", utc(15, 0));
    h.tick(utc(23, 0)).await; // 00:00 di Roma
    assert_eq!(h.state(id).0, "ended");
    assert!(h.texts().is_empty() && stale_calls(&h).is_empty(), "di notte, Owner che dorme: {:?} {:?}", h.texts(), h.calls());
    h.tick(utc(7, 1) + DAY).await;
    assert_eq!(stale_calls(&h).len(), 1, "{:?}", h.calls());
    assert_eq!(h.state(id).0, "closed");
    h.done();
}

fn has_note(h: &Harness, id: i64, mark: &str) -> bool {
    h.db.lock().unwrap().query_row("SELECT 1 FROM bg_notes WHERE job_id = ?1 AND mark = ?2", (id, mark), |_| Ok(())).is_ok()
}

/// Le righe «Topics non risponde» in coda: canale, chat, testo.
fn muto(h: &Harness) -> Vec<(String, String, String)> {
    let c = h.db.lock().unwrap();
    let mut q = c.prepare("SELECT channel, chat, text FROM outbox WHERE origin LIKE 'topics_muto:%' ORDER BY id").unwrap();
    q.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap().map(Result::unwrap).collect()
}

/// Cura 4: tre turni di fila con «Topics non risponde» → una riga nel WhatsApp del proprietario, al più una all'ora; un turno
/// riuscito azzera il conto.
#[tokio::test]
async fn three_topics_timeouts_in_a_row_tell_the_owner_once_an_hour() {
    let h = Harness::new("topics-down", "printf mai");
    h.queue.set_main_chat(Some(Deliver { channel: "whatsapp".into(), chat: "390000000".into(), thread: None }));
    let t0 = day();
    h.queue.topics_answered(true, t0);
    h.queue.topics_answered(true, t0 + 10 * MIN);
    h.queue.topics_answered(false, t0 + 11 * MIN);
    h.queue.topics_answered(true, t0 + 12 * MIN);
    h.queue.topics_answered(true, t0 + 22 * MIN);
    assert!(muto(&h).is_empty(), "un turno riuscito in mezzo azzera il conto: {:?}", muto(&h));
    h.queue.topics_answered(true, t0 + 32 * MIN);
    let lines = muto(&h);
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert_eq!((lines[0].0.as_str(), lines[0].1.as_str()), ("whatsapp", "390000000"));
    assert!(lines[0].2.starts_with("⚠️ Topics non risponde dalle 11:12: 3 messaggi"), "{lines:?}");
    // il quarto e il quinto nella stessa ora non ridicono niente
    h.queue.topics_answered(true, t0 + 42 * MIN);
    h.queue.topics_answered(true, t0 + 80 * MIN);
    assert_eq!(muto(&h).len(), 1);
    // un'ora dopo la prima riga, se continua, la seconda
    h.queue.topics_answered(true, t0 + 93 * MIN);
    assert_eq!(muto(&h).len(), 2);
    h.done();
}

/// Cura 4 di notte: il proprietario che dorme non riceve la riga; la riceve il primo turno fallito dopo le 8.
#[tokio::test]
async fn topics_down_at_night_waits_for_the_owner() {
    let h = Harness::new("topics-down-night", "printf mai");
    h.queue.set_main_chat(Some(Deliver { channel: "whatsapp".into(), chat: "390000000".into(), thread: None }));
    for m in 0..4 {
        h.queue.topics_answered(true, utc(1, 0) + m * 10 * MIN);
    }
    assert!(muto(&h).is_empty(), "{:?}", muto(&h));
    h.queue.topics_answered(true, utc(7, 5));
    assert_eq!(muto(&h).len(), 1);
    h.done();
}

// ---------------------------------------------------------------------------------------------------------------------
// 22/11: la risposta del padre al risveglio dell'agente muore (endReason «error», «API 400: credit balance is too low»).
// Il codice prendeva il risveglio di prima (un NO_REPLY a un passo intermedio) e chiudeva il lavoro con quel testo:
// «✅ Fiera Demo: La UI è fatta, ma non te la consegno ancora» nel canale, l'esito vero mai letto da nessuno.

const CUT_AGENT: &str = "b7a82d09-4c1e-4f7a-9d2b-1172aa000001";
const CUT_LABEL: &str = "Fiera Demo: offerta e slide";
const CUT_INTERMEDIATE: &str = "La UI è fatta, ma non te la consegno ancora: manca il punto 53.";
const CUT_FINAL: &str = "Offerta e slide pronte: preventivo.pdf e slide-v9.pdf nella cartella del cliente.";
const CREDIT_400: &str = r#"⚠️ API 400: {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}"#;

/// La fine dell'agente: dopo il risveglio intermedio (alle +20) e prima di quello finale.
fn cut_end() -> i64 {
    day() + 40 * MIN
}

/// La risposta del padre al risveglio finale, finita con `end`: `content` è il testo della riga, `notice` il cartello che
/// Topics mette nel blocco `error` (lì sta «Riprende da solo», nel `content` c'è l'errore grezzo).
fn cut_reply(end: &str, content: &str, notice: Option<&str>) -> Value {
    let mut a = answer("a2", "w2", Some(end), content, cut_end() + 2_000);
    if let Some(n) = notice {
        a["blocks"] = json!([{"kind": "error", "text": n}]);
    }
    a
}

/// I messaggi del lavoro 1172 com'era: due risvegli dello stesso agente, il primo con un NO_REPLY, il secondo con la
/// risposta del padre finita male; `after` è ciò che la chat ha avuto dopo.
fn cut_rows(status: &str, text: &str, reply: Value, after: Vec<Value>) -> Vec<Value> {
    let mut w2 = wake_result("w2", CUT_AGENT, status, text, cut_end() + 1_000);
    if status != "completed" {
        w2["blocks"][0]["results"][0]["partial"] = json!(true);
    }
    let mut rows = vec![
        wake_result("w1", CUT_AGENT, "completed", CUT_INTERMEDIATE, day() + 20 * MIN),
        answer("a1", "w1", Some("done"), "NO_REPLY", day() + 21 * MIN),
        w2,
        reply,
    ];
    rows.extend(after);
    rows
}

fn cut_job(h: &Harness, meta: &Meta, chat_type: &str) -> i64 {
    let id = h.job("1", chat_type, meta, "agent", CUT_AGENT, CUT_LABEL);
    set_live(h, vec![live_agent(CUT_AGENT, CUT_LABEL, "ended", day(), Some(cut_end()))]);
    id
}

fn cut_harness(name: &str, engine: &str, reply: Value) -> (Harness, i64) {
    let h = Harness::new(name, engine);
    let id = cut_job(&h, &owner_dm(), "dm");
    h.set_messages(cut_rows("completed", CUT_FINAL, reply, vec![]));
    (h, id)
}

#[tokio::test]
async fn the_22_nov_case_a_parent_reply_killed_by_the_api_hands_the_result_back_instead_of_an_old_line() {
    let (h, id) = cut_harness("cut-credit", "\"$BIN\" s 'Offerta pronta: ti mando i due file'", cut_reply("error", CREDIT_400, None));
    h.tick(cut_end() + 3 * MIN).await;
    let calls = h.calls();
    assert_eq!(calls.len(), 1, "un giro al padre con l'esito: {calls:?}");
    assert!(calls[0].contains(CUT_FINAL) && calls[0].contains("si è interrotta") && calls[0].contains(CUT_LABEL), "{}", calls[0]);
    // il padre ha parlato: nessuna riga del codice, e mai il passo intermedio come esito
    let all = h.all_outbox_text();
    assert!(all.contains("Offerta pronta") && !all.contains("La UI è fatta"), "{all}");
    assert!(h.lines().is_empty(), "{:?}", h.lines());
    assert_eq!(h.state(id).0, "closed");
    // una volta sola, anche oltre i dieci minuti del ripiego
    h.tick(cut_end() + 30 * MIN).await;
    assert_eq!((h.calls().len(), h.lines().len()), (1, 0));
    h.done();
}

/// La forma vera del 22/11: anche il turno dell'agente era morto sull'API (stato «failed», testo tagliato). Se il padre
/// tace, la riga dice che l'agente si è fermato: mai un ✅ sul suo ultimo testo.
#[tokio::test]
async fn an_agent_turn_that_died_too_is_never_a_green_line() {
    let h = Harness::new("cut-agent-died", "printf NO_REPLY");
    let id = cut_job(&h, &owner_dm(), "dm");
    let partial = "La UI dell'app sui telefoni è quasi fatta, sto togliendo i separatori";
    h.set_messages(cut_rows("failed", partial, cut_reply("error", CREDIT_400, None), vec![]));
    h.tick(cut_end() + 3 * MIN).await;
    let calls = h.calls();
    assert_eq!(calls.len(), 1, "{calls:?}");
    assert!(calls[0].contains("stato: failed") && calls[0].contains(partial), "{}", calls[0]);
    let lines = h.texts();
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert!(lines[0].starts_with("⚠️ ") && lines[0].contains("si è fermato prima di finire") && lines[0].contains(partial), "{lines:?}");
    assert!(!h.all_outbox_text().contains('✅'), "{}", h.all_outbox_text());
    assert_eq!(h.state(id).0, "closed");
    h.done();
}

/// Il padre aveva già mandato l'esito con `jc s` e poi è morto (o l'ha mandato il turno ripreso da Topics): l'esito è
/// arrivato, niente giro e niente riga, che lo direbbero due volte.
#[tokio::test]
async fn a_parent_that_wrote_before_dying_gets_no_round_and_no_line() {
    let (h, id) = cut_harness("cut-wrote", "printf mai", cut_reply("error", "⚠️ Process exited with code 1", None));
    h.agent_sent(turn_of(&h, id), "1", "th1", cut_end() + 1_500);
    h.tick(cut_end() + 3 * MIN).await;
    h.tick(cut_end() + 30 * MIN).await;
    assert!(h.calls().is_empty(), "{:?}", h.calls());
    assert!(h.lines().is_empty(), "{:?}", h.lines());
    assert_eq!(h.state(id).0, "closed");
    assert_eq!(h.logged("esito_detto_dal_padre"), 1);
    h.done();
}

/// Un avanzamento vero dell'agente («⏳», turno completato) con la risposta del padre morta: l'agente lavora ancora, il
/// lavoro torna in corso come con una risposta letta. Nessun giro, nessuna riga.
#[tokio::test]
async fn a_real_progress_under_a_cut_reply_keeps_the_job_running() {
    let h = Harness::new("cut-progress", "printf mai");
    let id = cut_job(&h, &owner_dm(), "dm");
    h.set_messages(cut_rows("completed", "⏳ Ho avviato le slide, ci vogliono 30 minuti.", cut_reply("error", CREDIT_400, None), vec![]));
    h.tick(cut_end() + 3 * MIN).await;
    assert!(h.calls().is_empty() && h.lines().is_empty(), "{:?} {:?}", h.calls(), h.lines());
    assert_eq!(h.state(id), ("running".to_string(), Some("w2".to_string())));
    h.done();
}

/// Con la quota ferma il giro morirebbe nello stesso muro: il lavoro resta aperto e senza righe, e il giro parte una volta
/// sola dopo la fine del blocco.
#[tokio::test]
async fn a_cut_parent_reply_waits_for_the_quota_and_then_gets_its_round() {
    let (h, id) = cut_harness("cut-quota", "\"$BIN\" s 'Offerta pronta'", cut_reply("error", CREDIT_400, None));
    let until = cut_end() + 60 * MIN;
    jarvis_channels::quota::record(&h.db, jarvis_channels::quota::TOPICS, Some(until), CREDIT_400, cut_end());
    for m in [3, 11, 30, 55] {
        h.queue.set_clock(Some(cut_end() + m * MIN));
        h.tick(cut_end() + m * MIN).await;
    }
    assert!(h.calls().is_empty(), "{:?}", h.calls());
    assert!(h.lines().is_empty() && !h.all_outbox_text().contains("La UI è fatta"), "{}", h.all_outbox_text());
    assert_ne!(h.state(id).0, "closed");
    assert_eq!(h.logged("esito_attende_quota"), 1);
    let after = until + 2 * MIN + 1;
    h.queue.set_clock(Some(after));
    h.tick(after).await;
    let calls = h.calls();
    assert_eq!(calls.len(), 1, "{calls:?}");
    assert!(calls[0].contains(CUT_FINAL), "{}", calls[0]);
    assert_eq!(h.state(id).0, "closed");
    h.queue.set_clock(Some(after + 30 * MIN));
    h.tick(after + 30 * MIN).await;
    assert_eq!(h.calls().len(), 1);
    h.done();
}

/// Le forme vere di una risposta che Topics riprende da sé: il cartello sta nel blocco `error` (in terza persona per un
/// limite, in prima per il riavvio pulito, che chiude la riga come «stopped»), o la riga è «cut-by-restart» senza
/// cartello, che si aspetta solo per `RESUME_GRACE_MS` (vedi il caso del 21/12 qui sotto). Si aspetta senza giro e senza
/// riga; uno «stopped» senza cartello è il Ferma di una persona e vale il ripiego di sempre.
#[tokio::test]
async fn a_parent_reply_that_topics_promises_to_resume_is_waited_for_without_a_round() {
    let limit = "Turno interrotto: il limite di richieste dell'API è rimasto saturo per tutti i tentativi. Riprende da solo appena si libera.";
    let restart = "Turno interrotto: il server si è riavviato. Riprendo da solo: non serve che tu faccia niente.";
    let (h, id) = cut_harness("cut-restart-short", "printf mai", cut_reply("cut-by-restart", "", None));
    h.tick(cut_end() + 3 * MIN).await;
    assert!(h.calls().is_empty() && h.lines().is_empty(), "{:?} {:?}", h.calls(), h.lines());
    assert_ne!(h.state(id).0, "closed");
    assert_eq!(h.logged("esito_attende_topics"), 1);
    h.done();
    for (name, reply) in [
        ("cut-limit", cut_reply("error", "⚠️ API 429: rate_limit_error", Some(limit))),
        ("cut-clean-restart", cut_reply("stopped", "Sto preparando", Some(restart))),
    ] {
        let (h, id) = cut_harness(name, "printf mai", reply);
        for m in [3, 15, 90] {
            h.tick(cut_end() + m * MIN).await;
        }
        assert!(h.calls().is_empty(), "{name}: {:?}", h.calls());
        assert!(h.lines().is_empty(), "{name}: {:?}", h.lines());
        assert_ne!(h.state(id).0, "closed", "{name}");
        assert_eq!(h.logged("esito_attende_topics"), 1, "{name}");
        h.done();
    }
    // il Ferma di una persona: nessun giro, il ripiego di sempre col risultato dell'ultimo risveglio
    let (h, id) = cut_harness("cut-person-stop", "printf mai", cut_reply("stopped", "Sto preparando", None));
    h.tick(cut_end() + 11 * MIN).await;
    assert!(h.calls().is_empty(), "{:?}", h.calls());
    assert_eq!(h.state(id).0, "closed");
    assert!(!h.all_outbox_text().contains("La UI è fatta"), "{}", h.all_outbox_text());
    h.done();
}

/// 21/12: il padre aveva scritto l'esito nella risposta al risveglio, e un cambio di release l'ha tagliata («cut-by-restart»,
/// senza cartello). Topics quella riga non l'ha ripresa e il servizio aspettava fino a `CAP_MS`. Passata la finestra della
/// ripresa il padre ha il giro con l'esito.
#[tokio::test]
async fn the_21_dec_case_a_restart_cut_that_topics_never_resumes_hands_the_result_back_after_the_grace() {
    let (h, id) = cut_harness("cut-restart-unresumed", "\"$BIN\" s 'Offerta pronta'", cut_reply("cut-by-restart", "Il controllo è finito: conviene", None));
    h.tick(cut_end() + 3 * MIN).await;
    assert!(h.calls().is_empty(), "dentro la finestra si aspetta Topics: {:?}", h.calls());
    assert_eq!(h.logged("esito_attende_topics"), 1);
    h.tick(cut_end() + 7 * MIN).await;
    let calls = h.calls();
    assert_eq!(calls.len(), 1, "passata la finestra, un giro al padre con l'esito: {calls:?}");
    assert!(calls[0].contains(CUT_FINAL), "{}", calls[0]);
    assert_eq!(h.logged("esito_ripresa_mancata"), 1);
    assert_eq!(h.state(id).0, "closed");
    h.tick(cut_end() + 30 * MIN).await;
    assert_eq!(h.calls().len(), 1, "un solo giro");
    h.done();
}

/// Topics riprende una risposta già avviata con una nota di continuazione, non sotto il risveglio: la risposta ripresa è
/// figlia della nota. Se in quel turno il padre ha mandato l'esito, il lavoro si chiude senza giro; se non l'ha mandato,
/// il padre ha il giro con l'esito. Se invece Topics rimanda il risveglio stesso (copia coi blocchi), vale la sua risposta.
#[tokio::test]
async fn a_resumed_parent_turn_is_seen_in_each_form_topics_writes() {
    let note = |at: i64| json!({"id": "n1", "role": "user", "content": "[Topics] The server restarted in the middle of your previous turn.", "timestamp": iso(at)});
    let resumed = |text: &str, at: i64| answer("a3", "n1", Some("done"), text, at);
    // nota di continuazione, il padre manda l'esito nel turno ripreso
    let h = Harness::new("cut-resumed-wrote", "printf mai");
    let id = cut_job(&h, &owner_dm(), "dm");
    h.set_messages(cut_rows("completed", CUT_FINAL, cut_reply("cut-by-restart", "", None), vec![note(cut_end() + 5 * MIN), resumed("NO_REPLY", cut_end() + 5 * MIN)]));
    h.agent_sent(turn_of(&h, id), "1", "th1", cut_end() + 5 * MIN + 10_000);
    h.tick(cut_end() + 7 * MIN).await;
    assert!(h.calls().is_empty() && h.lines().is_empty(), "{:?} {:?}", h.calls(), h.lines());
    assert_eq!(h.state(id).0, "closed");
    h.done();
    // nota di continuazione, il turno ripreso non manda niente: il padre ha il giro
    let h = Harness::new("cut-resumed-silent", "\"$BIN\" s 'Offerta pronta'");
    let id = cut_job(&h, &owner_dm(), "dm");
    h.set_messages(cut_rows("completed", CUT_FINAL, cut_reply("cut-by-restart", "", None), vec![note(cut_end() + 5 * MIN), resumed("NO_REPLY", cut_end() + 5 * MIN)]));
    h.tick(cut_end() + 7 * MIN).await;
    assert_eq!(h.calls().len(), 1, "{:?}", h.calls());
    assert!(h.calls()[0].contains(CUT_FINAL));
    assert_eq!(h.state(id).0, "closed");
    h.done();
    // il risveglio rimandato tale e quale: è un risveglio nuovo, e la sua risposta si consegna
    let h = Harness::new("cut-resent-wake", "printf mai");
    let id = cut_job(&h, &owner_dm(), "dm");
    let w3 = wake_result("w3", CUT_AGENT, "completed", CUT_FINAL, cut_end() + 5 * MIN);
    h.set_messages(cut_rows("completed", CUT_FINAL, cut_reply("cut-by-restart", "", None), vec![w3, answer("a3", "w3", Some("done"), "Offerta e slide pronte, te le mando.", cut_end() + 5 * MIN)]));
    h.tick(cut_end() + 7 * MIN).await;
    assert!(h.calls().is_empty(), "{:?}", h.calls());
    assert_eq!(h.texts(), vec!["Offerta e slide pronte, te le mando.".to_string()]);
    assert_eq!(h.state(id).0, "closed");
    h.done();
}

/// Il giro dell'esito che trova la quota finita non è stato fatto: il lavoro torna aperto (chiuso, nessuno lo riproponeva)
/// e il giro si rifà dopo la fine del blocco, con una chiave nuova per Topics: con quella di prima Topics risponde 409 e
/// il turno rileggerebbe la risposta morta sulla quota.
#[tokio::test]
async fn a_hand_over_round_that_hits_the_quota_reopens_the_job_and_is_redone_with_a_new_key() {
    let (h, id) = cut_harness(
        "cut-round-quota",
        "if [ -f \"$JARVIS_CHANNELS_HOME/quota\" ]; then printf '%s' \"$(cat \"$JARVIS_CHANNELS_HOME/quota\")\"; exit 1; fi; \"$BIN\" s 'Offerta pronta'",
        cut_reply("error", "⚠️ Process exited with code 1", None),
    );
    let reserve = r#"API 400: {"type":"error","error":{"type":"reserve_confirmation_required","message":"Only the reserve is left: x@y (0% left). (resets_at: 2026-11-04T14:00:00Z)"}}"#;
    std::fs::write(h.dir.join("quota"), reserve).unwrap();
    assert_eq!(jarvis_channels::tick::round_tag(&h.db, id), format!("lavoro {id}"));
    h.queue.set_clock(Some(cut_end() + 3 * MIN));
    h.tick(cut_end() + 3 * MIN).await;
    assert_eq!(h.calls().len(), 1);
    assert_eq!(h.logged("bg_giro_quota"), 1);
    assert_eq!(h.state(id).0, "ended", "il giro non è stato fatto: il lavoro resta da consegnare");
    assert_eq!(jarvis_channels::tick::round_tag(&h.db, id), format!("lavoro {id} quota 1"), "il giro rifatto è un messaggio nuovo");
    assert!(h.lines().is_empty(), "{:?}", h.lines());
    std::fs::remove_file(h.dir.join("quota")).unwrap();
    h.queue.set_clock(Some(cut_end() + 60 * MIN));
    h.tick(cut_end() + 60 * MIN).await;
    assert_eq!(h.calls().len(), 1, "blocco aperto: si aspetta");
    let after = utc(14, 3);
    h.queue.set_clock(Some(after));
    h.tick(after).await;
    let calls = h.calls();
    assert_eq!(calls.len(), 2, "{calls:?}");
    assert!(calls[1].contains(CUT_FINAL), "{}", calls[1]);
    assert!(h.all_outbox_text().contains("Offerta pronta"));
    assert_eq!(h.state(id).0, "closed");
    assert_eq!(jarvis_channels::tick::round_tag(&h.db, id), format!("lavoro {id} quota 1"), "un giro riuscito non cambia la chiave");
    h.done();
}

/// @covers CHANNELS-ACCESS-01
/// 22/12 22:54, job 3475: the agent died on refused access, the round that handed over its outcome died on it too, and the
/// job was closed with «l'agente si è fermato»: it restarted 41 minutes later, only because the owner wrote «?».
#[tokio::test]
async fn a_job_stopped_by_lost_access_is_handed_over_again_when_access_returns_without_a_nudge() {
    let refused = "Accesso al servizio non autorizzato.";
    let (h, id) = cut_harness(
        "cut-round-access",
        "if [ -f \"$JARVIS_CHANNELS_HOME/down\" ]; then cat \"$JARVIS_CHANNELS_HOME/down\"; exit 1; fi; \"$BIN\" s 'Riparto da dove ero'",
        cut_reply("error", refused, None),
    );
    h.set_messages(cut_rows("failed", refused, cut_reply("error", refused, None), vec![]));
    std::fs::write(h.dir.join("down"), refused).unwrap();
    h.queue.set_clock(Some(cut_end() + 3 * MIN));
    h.tick(cut_end() + 3 * MIN).await;
    assert_eq!(h.logged("bg_giro_quota"), 1, "the round did not happen: it is owed");
    assert_ne!(h.state(id).0, "closed");
    assert!(!h.all_outbox_text().contains("si è fermato"), "{}", h.all_outbox_text());
    std::fs::remove_file(h.dir.join("down")).unwrap();
    let after = cut_end() + 15 * MIN;
    h.queue.set_clock(Some(after));
    h.tick(after).await;
    assert_eq!(h.calls().len(), 2, "{:?}", h.calls());
    assert!(h.all_outbox_text().contains("Riparto da dove ero"));
    assert_eq!(h.state(id).0, "closed");
    h.done();
}

/// Il giro che ha già mandato l'esito e poi muore sulla quota non si rifà: rifatto, l'esito arriverebbe due volte.
#[tokio::test]
async fn a_round_that_already_sent_and_then_hits_the_quota_is_not_redone() {
    let reserve = r#"API 400: {"type":"error","error":{"type":"reserve_confirmation_required","message":"Only the reserve is left: x@y (0% left). (resets_at: 2026-11-04T14:00:00Z)"}}"#;
    let (h, id) = cut_harness("cut-sent-quota", &format!("\"$BIN\" s 'Offerta pronta'; printf '%s' '{reserve}'; exit 1"), cut_reply("error", "⚠️ Process exited with code 1", None));
    h.queue.set_clock(Some(cut_end() + 3 * MIN));
    h.tick(cut_end() + 3 * MIN).await;
    assert_eq!(h.calls().len(), 1);
    assert_eq!(h.state(id).0, "closed");
    let after = utc(14, 3);
    h.queue.set_clock(Some(after));
    h.tick(after).await;
    assert_eq!(h.calls().len(), 1, "{:?}", h.calls());
    assert_eq!(h.all_outbox_text().matches("Offerta pronta").count(), 1, "{}", h.all_outbox_text());
    h.done();
}

/// Un lavoro di un gruppo di ospiti la cui risposta è morta, letto oltre `CAP_MS` con la riserva ferma: il ripiego chiede un
/// giro, che con la quota ferma non parte. Il lavoro resta aperto (chiuso, nessuno lo riproponeva) e il giro parte dopo.
#[tokio::test]
async fn past_the_cap_with_the_quota_stopped_the_job_waits_instead_of_closing_silently() {
    let h = Harness::new("cut-cap-quota", "printf NO_REPLY");
    let id = cut_job(&h, &guest_group(), "group");
    h.set_messages(cut_rows("completed", CUT_FINAL, cut_reply("error", CREDIT_400, None), vec![]));
    let until = cut_end() + 8 * 60 * MIN;
    jarvis_channels::quota::record(&h.db, jarvis_channels::quota::WALL, Some(until), CREDIT_400, cut_end());
    let late = cut_end() + 7 * 60 * MIN;
    h.queue.set_clock(Some(late));
    h.tick(late).await;
    assert!(h.calls().is_empty(), "{:?}", h.calls());
    assert_ne!(h.state(id).0, "closed");
    let after = until + 2 * MIN + 1;
    h.queue.set_clock(Some(after));
    h.tick(after).await;
    assert_eq!(h.calls().len(), 1, "{:?}", h.calls());
    assert_eq!(h.state(id).0, "closed");
    h.done();
}

/// La riga di ripiego di Topics letta mentre la quota è ferma: il giro non parte e il lavoro resta da consegnare.
#[tokio::test]
async fn an_orphan_row_read_during_a_quota_block_waits_for_it() {
    let (h, id) = orphan_harness("orphan-quota", "printf '%s' 'rifaccio io il lavoro'");
    let until = orphan_at() + 60 * MIN;
    jarvis_channels::quota::record(&h.db, jarvis_channels::quota::TOPICS, Some(until), CREDIT_400, orphan_at());
    h.queue.set_clock(Some(orphan_at() + MIN));
    h.tick(orphan_at() + MIN).await;
    assert!(h.calls().is_empty(), "{:?}", h.calls());
    assert_ne!(h.state(id).0, "closed");
    let after = until + 2 * MIN + 1;
    h.queue.set_clock(Some(after));
    h.tick(after).await;
    assert_eq!(h.calls().len(), 1, "{:?}", h.calls());
    assert_eq!(h.state(id).0, "closed");
    h.done();
}

// Verifica della cura (22/11): sei difetti trovati da una revisione indipendente, uno per test.

/// Un turno qualunque chiuso bene dopo il taglio (un messaggio arrivato in chat) non è la ripresa di Topics: un suo `jc s`
/// parla d'altro e non chiude il lavoro come «detto dal padre». Con la quota ferma si aspetta, poi il giro.
#[tokio::test]
async fn a_foreign_turn_after_the_cut_is_not_the_resumption() {
    let (h, id) = cut_harness("cut-foreign-turn", "\"$BIN\" s 'Offerta pronta'", cut_reply("error", CREDIT_400, None));
    let at = cut_end() + 10 * MIN;
    let chat = json!({"id": "c1", "role": "user", "content": "<chat-recente> Gli ultimi messaggi di questa chat: «com'è il tempo domani?»", "timestamp": iso(at)});
    h.set_messages(cut_rows("completed", CUT_FINAL, cut_reply("error", CREDIT_400, None), vec![chat, answer("a3", "c1", Some("done"), "NO_REPLY", at)]));
    h.agent_sent(999, "1", "th1", at + 5_000);
    let until = cut_end() + 60 * MIN;
    jarvis_channels::quota::record(&h.db, jarvis_channels::quota::TOPICS, Some(until), CREDIT_400, cut_end());
    for m in [3, 15, 30] {
        h.queue.set_clock(Some(cut_end() + m * MIN));
        h.tick(cut_end() + m * MIN).await;
    }
    assert_eq!(h.logged("esito_detto_dal_padre"), 0);
    assert_ne!(h.state(id).0, "closed");
    assert_eq!(h.logged("esito_attende_quota"), 1);
    let after = until + 2 * MIN + 1;
    h.queue.set_clock(Some(after));
    h.tick(after).await;
    let calls = h.calls();
    assert_eq!(calls.len(), 1, "{calls:?}");
    assert!(calls[0].contains(CUT_FINAL), "{}", calls[0]);
    h.done();
}

/// Topics aveva promesso di riprendere la risposta e poi si è arreso (il suo cartello «Ripresa automatica sospesa»): la
/// promessa non si aspetta più fino a `CAP_MS`, il padre ha subito il giro con l'esito.
#[tokio::test]
async fn a_resumption_topics_gives_up_on_is_no_longer_waited_for() {
    let limit = "Turno interrotto: il limite di richieste dell'API è rimasto saturo per tutti i tentativi. Riprende da solo appena si libera.";
    let cap = "⚠️ Ripresa automatica sospesa: ho ripreso questo turno da capo 4 volte e l'ultima volta si è interrotto di nuovo. Il messaggio che hai inviato è ancora qui: premi Riprova quando vuoi rimandarlo.";
    let h = Harness::new("cut-gave-up", "\"$BIN\" s 'Offerta pronta'");
    let id = cut_job(&h, &owner_dm(), "dm");
    let notice = json!({"id": "cap1", "role": "assistant", "content": cap, "timestamp": iso(cut_end() + 20 * MIN), "blocks": [{"kind": "error", "text": cap}]});
    h.set_messages(cut_rows("completed", CUT_FINAL, cut_reply("error", "⚠️ API 429: rate_limit_error", Some(limit)), vec![notice]));
    h.tick(cut_end() + 25 * MIN).await;
    let calls = h.calls();
    assert_eq!(calls.len(), 1, "{calls:?}");
    assert!(calls[0].contains(CUT_FINAL), "{}", calls[0]);
    assert_eq!(h.logged("esito_attende_topics"), 0);
    assert_eq!(h.state(id).0, "closed");
    h.done();
}

/// Il giro dell'esito tagliato da un limite che Topics promette di riprendere da sé: lo rimanda Topics. Da qui non si
/// riapre il lavoro e non si cambia chiave, o il padre avrebbe due volte l'ordine di mandare l'esito.
#[tokio::test]
async fn a_hand_over_round_that_topics_will_resume_is_not_redone_from_here() {
    let (h, id) = cut_harness(
        "cut-round-promised",
        "if [ -f \"$JARVIS_CHANNELS_HOME/quota\" ]; then printf '%s' \"$(cat \"$JARVIS_CHANNELS_HOME/quota\")\"; exit 1; fi; \"$BIN\" s 'Offerta pronta'",
        cut_reply("error", "⚠️ Process exited with code 1", None),
    );
    let reserve = r#"API 400: {"type":"error","error":{"type":"reserve_confirmation_required","message":"Only the reserve is left: x@y (0% left). (resets_at: 2026-11-04T14:00:00Z)"}} Turno interrotto. Riprende da solo appena si libera."#;
    std::fs::write(h.dir.join("quota"), reserve).unwrap();
    h.queue.set_clock(Some(cut_end() + 3 * MIN));
    h.tick(cut_end() + 3 * MIN).await;
    assert_eq!(h.calls().len(), 1);
    assert_eq!(h.logged("bg_giro_quota"), 1);
    assert_eq!(h.state(id).0, "closed", "lo riprende Topics: da qui non si riapre");
    assert_eq!(jarvis_channels::tick::round_tag(&h.db, id), format!("lavoro {id}"));
    std::fs::remove_file(h.dir.join("quota")).unwrap();
    let after = utc(14, 3);
    h.queue.set_clock(Some(after));
    h.tick(after).await;
    assert_eq!(h.calls().len(), 1, "{:?}", h.calls());
    h.done();
}

/// Un giro che ha già mandato in chat e poi muore sulla quota tiene la sua nota: il tick non lo ripropone, e la chiave
/// non cambia (vale per ogni giro, non solo per quello dell'esito).
#[tokio::test]
async fn a_round_that_already_sent_keeps_its_mark_and_its_key() {
    let reserve = r#"API 400: {"type":"error","error":{"type":"reserve_confirmation_required","message":"Only the reserve is left: x@y (0% left). (resets_at: 2026-11-04T14:00:00Z)"}}"#;
    let (h, id) = cut_harness("cut-sent-mark", &format!("\"$BIN\" s 'Offerta pronta'; printf '%s' '{reserve}'; exit 1"), cut_reply("error", "⚠️ Process exited with code 1", None));
    h.queue.set_clock(Some(cut_end() + 3 * MIN));
    h.tick(cut_end() + 3 * MIN).await;
    assert_eq!(h.calls().len(), 1);
    let marks: i64 = h.db.lock().unwrap().query_row("SELECT COUNT(*) FROM bg_notes WHERE job_id = ?1 AND mark = 'esito'", [id], |r| r.get(0)).unwrap();
    assert_eq!(marks, 1, "il giro è stato fatto: la sua nota resta");
    assert_eq!(jarvis_channels::tick::round_tag(&h.db, id), format!("lavoro {id}"));
    h.done();
}

/// Un risveglio con due agenti, la risposta tagliata dopo un solo `jc s`: quell'invio può parlare di uno solo. Nessuno dei
/// due si chiude come «detto dal padre»: ognuno ha il giro, che dice al padre cosa ha già mandato, e il suo NO_REPLY vale.
#[tokio::test]
async fn a_cut_reply_to_a_wake_of_two_agents_does_not_close_the_other_on_one_send() {
    let other = "c0ffee00-0000-4000-8000-000000000002";
    let h = Harness::new("cut-two-agents", "printf NO_REPLY");
    let a = h.job("1", "dm", &owner_dm(), "agent", CUT_AGENT, CUT_LABEL);
    let b = h.job("1", "dm", &owner_dm(), "agent", other, "Seconda ricerca");
    set_live(&h, vec![live_agent(CUT_AGENT, CUT_LABEL, "ended", day(), Some(cut_end())), live_agent(other, "Seconda ricerca", "ended", day(), Some(cut_end()))]);
    let w2 = json!({"id": "w2", "role": "user", "content": "(due esiti)", "timestamp": iso(cut_end() + 1_000), "blocks": [{"kind": "subagent-result", "results": [
        {"agentId": CUT_AGENT, "name": "x", "turn": 1, "status": "completed", "partial": false, "text": CUT_FINAL},
        {"agentId": other, "name": "y", "turn": 1, "status": "completed", "partial": false, "text": "Ricerca finita: tre fornitori, il migliore è il secondo."}]}]});
    h.set_messages(vec![w2, cut_reply("error", "⚠️ Process exited with code 1", None)]);
    h.agent_sent(turn_of(&h, a), "1", "th1", cut_end() + 1_500);
    h.tick(cut_end() + 3 * MIN).await;
    assert_eq!(h.logged("esito_detto_dal_padre"), 0);
    let calls = h.calls();
    assert_eq!(calls.len(), 2, "{calls:?}");
    assert!(calls.iter().all(|c| c.contains("ha già mandato in chat")), "{calls:?}");
    assert!(calls.iter().any(|c| c.contains("tre fornitori")), "{calls:?}");
    assert!(h.lines().is_empty(), "il padre ha scelto il silenzio sapendo cosa aveva mandato: {:?}", h.lines());
    assert_eq!((h.state(a).0, h.state(b).0), ("closed".to_string(), "closed".to_string()));
    h.done();
}

/// L'esito letto bene (arrivato dopo la fine dell'agente) e poi un risveglio rotto, il risultato di un incarico in più che
/// il tick non ha visto ripartire: la risposta al primo esito si consegna, come prima della cura.
#[tokio::test]
async fn an_outcome_wake_answered_before_a_broken_one_is_delivered() {
    let h = Harness::new("cut-answered-first", "printf mai");
    let id = cut_job(&h, &owner_dm(), "dm");
    h.set_messages(vec![
        wake_result("w1", CUT_AGENT, "completed", CUT_FINAL, cut_end() + 1_000),
        answer("a1", "w1", Some("done"), "Ecco offerta e slide, sono nella cartella del cliente.", cut_end() + 1_000),
        wake_result("w2", CUT_AGENT, "completed", "Ho sistemato anche il titolo.", cut_end() + 5 * MIN),
        answer("a2", "w2", Some("error"), CREDIT_400, cut_end() + 5 * MIN + 1_000),
    ]);
    h.tick(cut_end() + 7 * MIN).await;
    assert!(h.calls().is_empty(), "{:?}", h.calls());
    assert_eq!(h.texts(), vec!["Ecco offerta e slide, sono nella cartella del cliente.".to_string()]);
    assert_eq!(h.state(id), ("closed".to_string(), Some("w1".to_string())));
    h.done();
}

/// 22/11 20:35 (lavoro 1179): «…ma lavora ancora…» con «⏳ Appena consegna…» alla seconda riga è un avanzamento, non l'esito:
/// il lavoro resta aperto con i suoi avvisi, invece di chiudersi con «✅» e lasciare il thread muto per 3 ore e 21.
#[test]
fn a_result_saying_the_work_goes_on_is_progress_not_an_outcome() {
    use jarvis_channels::wake::AgentResult;
    let r = |text: &str| AgentResult { agent: "a1".into(), status: "completed".into(), partial: false, text: text.into() };
    assert!(r("L'agente dell'app ha chiuso un turno senza scrivere niente, ma lavora ancora e per ora non accetta messaggi.\n\n⏳ Appena consegna gli passo le istruzioni già pronte:").progress());
    assert!(r("Build verde sul PC.\n⏳ Pubblico adesso.").progress());
    assert!(!r("La landing r23 è online: https://quadra-studio.topics-app.workers.dev/r23/home/").progress());
}

// ---------- 24/11: il segno di vita di un sottoagente è l'ora del suo ultimo messaggio, non la frase di live-work ----------

/// Un orchestratore vivo ripete la stessa frase («ok / ok ma 2 no») ma scrive nella sua chat ogni mezz'ora: mai chiuso.
/// 23/11: 5 chiusure su 6 erano agenti così, con turni prima e dopo la chiusura.
#[tokio::test]
async fn an_agent_repeating_the_same_sentence_but_writing_every_half_hour_is_not_stale() {
    let h = Harness::new("alive-same-sentence", "printf mai");
    let id = stale_agent(&h, "group", "ok / ok ma 2 no", "ok / ok ma 2 no", day() + 30 * MIN);
    for m in (45..=210).step_by(15) {
        let t = day() + m * MIN;
        *h.probe.activity.lock().unwrap() = Ok(Some(day() + (m / 30) * 30 * MIN));
        h.tick(t).await;
        assert_eq!(h.state(id).0, "running", "al minuto {m}: {:?}", h.calls());
    }
    assert!(stale_calls(&h).is_empty(), "{:?}", h.calls());
    assert_eq!(h.logged("bg_fermo"), 0);
    h.done();
}

/// Senza una frase leggibile (`last_step` vuoto) un agente si controllava mai: ora, muto da oltre due ore, si chiude.
#[tokio::test]
async fn an_agent_without_a_step_and_silent_for_two_hours_is_closed() {
    let h = Harness::new("silent-no-step", "printf mai");
    let id = h.job("77", "group", &Meta { agent: "main".into(), owner: true, ..Default::default() }, "agent", "a1", "ricerca muta");
    *h.probe.live.lock().unwrap() = json!({"rows": [{"kind": "agent", "id": "a1", "name": "ricerca muta", "runtime": "topics", "preview": "", "state": "working", "startedAt": iso(day())}]});
    for m in ["start", "15", "45", "90"] {
        h.db.lock().unwrap().execute("INSERT INTO bg_notes (job_id, mark) VALUES (?1, ?2)", rusqlite::params![id, m]).unwrap();
    }
    let started: i64 = h.db.lock().unwrap().query_row("SELECT started FROM bg_jobs WHERE id = ?1", [id], |r| r.get(0)).unwrap();
    *h.probe.activity.lock().unwrap() = Ok(Some(started));
    h.tick(started + 6 * 60 * MIN + 10 * MIN).await;
    assert_ne!(h.state(id).0, "running", "{:?}", h.calls());
    assert_eq!(h.logged("bg_fermo"), 1);
    h.done();
}

/// Attività illeggibile (Topics non risponde sulla chat dell'agente): non si sa se è fermo, non si chiude.
#[tokio::test]
async fn an_agent_whose_activity_cannot_be_read_is_not_closed() {
    let h = Harness::new("activity-unreadable", "printf mai");
    let id = stale_agent(&h, "group", "Lancio i test.", "Lancio i test.", day() + 30 * MIN);
    *h.probe.activity.lock().unwrap() = Err("Topics non risponde".into());
    h.tick(day() + 8 * 60 * MIN).await;
    assert_eq!(h.state(id).0, "running", "{:?}", h.calls());
    assert_eq!(h.logged("bg_fermo"), 0);
    h.done();
}

/// «Fermato con stop_agent» nella frase è un turno interrotto, non l'agente fermato: con attività recente resta in corso
/// (il lavoro 1279 ha fatto 74 turni dopo una chiusura così).
#[tokio::test]
async fn a_stop_agent_sentence_with_recent_activity_does_not_close_the_agent() {
    let h = Harness::new("stop-sentence-alive", "printf mai");
    let said = "fermato prima di finire il turno: fermato con stop_agent";
    let now = day() + 7 * 60 * MIN;
    let id = stale_agent(&h, "dm", said, said, day() + 30 * MIN);
    *h.probe.activity.lock().unwrap() = Ok(Some(now - 10 * MIN));
    h.tick(now).await;
    assert_eq!(h.state(id).0, "running", "{:?}", h.calls());
    assert!(!has_note(&h, id, "fermato") && !has_note(&h, id, "fermo"));
    assert_eq!(h.logged("bg_fermato_da_persona"), 0);
    h.done();
}

/// Il lavoro 1290 (23/11, 16:59): chiuso come «fermato con stop_agent» (`closed`, nota «fermato», com'era prima dell'8557011f),
/// e l'agente è ripartito un'ora dopo. Torna in corso, senza la nota «fermato», e il fermo non lo richiude al tick dopo.
#[tokio::test]
async fn an_agent_closed_as_stopped_by_a_person_that_writes_an_hour_later_returns_to_running() {
    let h = Harness::new("stopped-then-writes", "printf mai");
    let id = stale_agent(&h, "group", "Fermato prima di finire il turno: fermato con stop_agent", "Lancio i test.", day() + 30 * MIN);
    let closed_at = day() + 60 * MIN;
    {
        let c = h.db.lock().unwrap();
        c.execute("UPDATE bg_jobs SET state = 'closed', ended = ?2, notified = 0 WHERE id = ?1", (id, closed_at)).unwrap();
        c.execute("INSERT INTO bg_notes (job_id, mark) VALUES (?1, 'fermato')", [id]).unwrap();
    }
    // fermo davvero per un'ora: resta chiuso
    *h.probe.activity.lock().unwrap() = Ok(Some(closed_at - MIN));
    h.tick(closed_at + 30 * MIN).await;
    assert_eq!(h.state(id).0, "closed");
    // poi riparte: un messaggio nella sua chat un'ora dopo la chiusura
    *h.probe.activity.lock().unwrap() = Ok(Some(closed_at + 60 * MIN));
    h.tick(closed_at + 61 * MIN).await;
    assert_eq!(h.state(id).0, "running", "{:?}", h.calls());
    assert!(!has_note(&h, id, "fermato"));
    assert_eq!(h.logged("bg_vivo_dopo_fermo"), 1);
    h.tick(closed_at + 62 * MIN).await;
    assert_eq!(h.state(id).0, "running");
    h.done();
}

/// Un agente chiuso per fermo che poi scrive nella sua chat era vivo: torna in corso, senza la nota «fermo».
#[tokio::test]
async fn an_agent_closed_as_stale_that_writes_again_returns_to_running() {
    let h = Harness::new("stale-then-writes", "printf mai");
    let id = stale_agent(&h, "group", "Aspetto la CI.", "Aspetto la CI.", day() + 30 * MIN);
    let closed_at = day() + 7 * 60 * MIN;
    h.tick(closed_at).await;
    assert_eq!(h.state(id).0, "closed", "{:?}", h.calls());
    assert!(has_note(&h, id, "fermo"));
    *h.probe.activity.lock().unwrap() = Ok(Some(closed_at + 60 * MIN));
    h.tick(closed_at + 61 * MIN).await;
    assert_eq!(h.state(id).0, "running", "{:?}", h.calls());
    assert!(!has_note(&h, id, "fermo"));
    assert_eq!(h.logged("bg_vivo_dopo_fermo"), 1);
    // e non si richiude al tick dopo: l'attività letta conta come segno di vita
    h.tick(closed_at + 62 * MIN).await;
    assert_eq!(h.state(id).0, "running");
    h.done();
}

/// Card 6653ccd5: tre ore di silenzio in chat non sono un fermo (un turno lungo non scrive), la soglia è sei ore.
#[tokio::test]
async fn an_agent_silent_for_three_hours_is_not_closed_as_stale() {
    let h = Harness::new("silent-3h", "printf mai");
    let id = stale_agent(&h, "group", "Aspetto la CI.", "Aspetto la CI.", day() + 30 * MIN);
    *h.probe.activity.lock().unwrap() = Ok(Some(day() + 30 * MIN));
    h.tick(day() + 30 * MIN + 3 * 60 * MIN).await;
    assert_eq!(h.state(id).0, "running", "{:?}", h.calls());
    assert_eq!(h.logged("bg_fermo"), 0);
    h.done();
}

/// Card 6653ccd5: un messaggio a meno di due minuti dalla chiusura è il giro di ripresa stesso: non è un rientro.
#[tokio::test]
async fn a_message_within_a_minute_of_the_stale_closure_is_not_a_return() {
    let h = Harness::new("stale-resume-echo", "printf mai");
    let id = stale_agent(&h, "group", "Aspetto la CI.", "Aspetto la CI.", day() + 30 * MIN);
    let closed_at = day() + 7 * 60 * MIN;
    h.tick(closed_at).await;
    assert_eq!(h.state(id).0, "closed", "{:?}", h.calls());
    *h.probe.activity.lock().unwrap() = Ok(Some(closed_at + MIN));
    h.tick(closed_at + 2 * MIN).await;
    assert_eq!(h.logged("bg_vivo_dopo_fermo"), 0);
    assert!(has_note(&h, id, "fermo"));
    h.done();
}

/// 24/12, job 3528: an agent waiting for its own sub-agent closes a turn that does not look like progress, the job is
/// closed, and it comes back twice more. The answers to those wakes, the outcome included, stayed in Topics: the owner
/// wrote «attendo» 17 hours later. One line per wake answered with words, in the chat of the job, and never twice.
#[tokio::test]
async fn the_turns_an_agent_closes_after_its_job_was_closed_still_reach_the_chat() {
    let h = Harness::new("later-turns", "printf mai");
    let id = h.job("1", "dm", &owner_dm(), "agent", "ag1", "Luce della sala");
    set_live(&h, vec![live_agent("ag1", "Luce della sala", "ended", day(), Some(day() + 5 * MIN))]);
    let mut rows = vec![
        wake_result("w1", "ag1", "completed", "Scatti pronti. Non chiuderla: aspetta le misure.", day() + 6 * MIN),
        answer("a1", "w1", Some("done"), "Scatti pronti, mancano le misure.", day() + 6 * MIN),
    ];
    h.set_messages(rows.clone());
    h.tick(day() + 7 * MIN).await;
    assert_eq!(h.state(id), ("closed".into(), Some("w1".into())));
    rows.extend([wake_result("w2", "ag1", "completed", "PC occupato. Non chiuderla: aspetta le misure.", day() + 40 * MIN), answer("a2", "w2", Some("done"), "Il primo giro è fallito, riparte.", day() + 40 * MIN)]);
    h.set_messages(rows.clone());
    h.tick(day() + 41 * MIN).await;
    // a wake the parent keeps for itself moves the mark and says nothing, not even «finito»
    rows.extend([wake_result("w3", "ag1", "completed", "Ancora occupato.", day() + 60 * MIN), answer("a3", "w3", Some("done"), "NO_REPLY", day() + 60 * MIN)]);
    h.set_messages(rows.clone());
    h.tick(day() + 61 * MIN).await;
    assert_eq!(h.state(id), ("closed".into(), Some("w3".into())));
    // the answer still in flight is waited for, then it goes
    rows.extend([wake_result("w4", "ag1", "completed", "Misure fatte. Puoi chiuderla.", day() + 200 * MIN), answer("a4", "w4", None, "", day() + 200 * MIN)]);
    h.set_messages(rows.clone());
    h.tick(day() + 201 * MIN).await;
    assert_eq!(h.state(id).1.as_deref(), Some("w3"));
    *rows.last_mut().unwrap() = answer("a4", "w4", Some("done"), "Fluidità misurata: perde al massimo 2 fps.", day() + 200 * MIN);
    h.set_messages(rows);
    for m in [204, 207, 210] {
        h.tick(day() + m * MIN).await;
    }
    assert_eq!(h.texts(), ["Scatti pronti, mancano le misure.", "Il primo giro è fallito, riparte.", "Fluidità misurata: perde al massimo 2 fps."]);
    assert!(h.lines().iter().all(|l| l.1 == "1" && l.2.as_deref() == Some("th1")), "{:?}", h.lines());
    assert_eq!(h.logged("esito_dopo_chiusura"), 2);
    h.done();
}

/// Two later wakes between two looks, the last one kept quiet: the words of the first are not lost. And what the agent
/// already sent by itself after the wake is not said twice.
#[tokio::test]
async fn a_quiet_later_wake_does_not_hide_the_words_before_it_and_a_message_already_sent_is_not_repeated() {
    let h = Harness::new("later-quiet", "printf mai");
    let id = h.job("1", "dm", &owner_dm(), "agent", "ag1", "Luce della sala");
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET state = 'closed', ended = ?2, wake_msg = 'w1' WHERE id = ?1", (id, day() + 5 * MIN)).unwrap();
    let mut rows = vec![
        wake_agents("w1", &["ag1"], day() + 6 * MIN),
        answer("a1", "w1", Some("done"), "Già detto.", day() + 6 * MIN),
        wake_agents("w2", &["ag1"], day() + 10 * MIN),
        answer("a2", "w2", Some("done"), "Le misure sono pronte.", day() + 10 * MIN),
        wake_agents("w3", &["ag1"], day() + 11 * MIN),
        answer("a3", "w3", Some("done"), "NO_REPLY", day() + 11 * MIN),
    ];
    h.set_messages(rows.clone());
    h.tick(day() + 12 * MIN).await;
    assert_eq!(h.texts(), ["Le misure sono pronte."]);
    assert_eq!(h.state(id).1.as_deref(), Some("w3"));
    rows.extend([wake_agents("w4", &["ag1"], day() + 20 * MIN), answer("a4", "w4", Some("done"), "Mandato.", day() + 20 * MIN)]);
    h.set_messages(rows);
    h.agent_sent(9, "1", "th1", day() + 21 * MIN);
    h.tick(day() + 22 * MIN).await;
    assert_eq!(h.texts(), ["Le misure sono pronte."]);
    assert_eq!(h.state(id).1.as_deref(), Some("w4"));
    h.done();
}

/// 27/12, job 3573: the parent's answer to the wake broke, so the job was closed by a round of ours and no wake was marked
/// as read. The agent went back to work, and the answer to its real outcome, addressed to a client, stayed in Topics.
/// The broken wake, already handed over by the round, is not said again when Topics ends its answer late.
#[tokio::test]
async fn an_agent_whose_job_was_closed_without_a_wake_still_brings_its_later_outcome_to_the_chat() {
    let h = Harness::new("later-no-wake", "printf '%s' 'Si era fermato, lo faccio ripartire.'");
    let id = h.job("1", "dm", &owner_dm(), "agent", "ag1", "Firma dei documenti");
    set_live(&h, vec![live_agent("ag1", "Firma dei documenti", "ended", day(), Some(day() + 5 * MIN))]);
    let mut rows = vec![
        wake_result("w1", "ag1", "failed", "Parto dalle foto di prova.", day() + 6 * MIN),
        answer("a1", "w1", Some("error"), "⚠️ Il servizio non risponde: riprova tra poco.", day() + 6 * MIN),
    ];
    h.set_messages(rows.clone());
    h.tick(day() + 7 * MIN).await;
    assert_eq!(h.state(id), ("closed".into(), None), "{:?}", h.calls());
    let said = h.texts();
    rows[1] = answer("a1", "w1", Some("done"), "Lo riprendo.", day() + 6 * MIN);
    h.set_messages(rows.clone());
    h.tick(day() + 10 * MIN).await;
    assert_eq!(h.texts(), said);
    rows.extend([wake_result("w2", "ag1", "completed", "Funziona su due telefoni.", day() + 90 * MIN), answer("a2", "w2", Some("done"), "Il timbro ora funziona.", day() + 90 * MIN)]);
    h.set_messages(rows);
    for m in [91, 94, 97] {
        h.tick(day() + m * MIN).await;
    }
    assert_eq!(h.texts().len(), said.len() + 1, "{:?}", h.texts());
    assert_eq!(h.texts().last().unwrap(), "Il timbro ora funziona.");
    assert_eq!(h.state(id), ("closed".into(), Some("w2".into())));
    h.done();
}

/// 26/12, job 3543: at night, with its job already closed, an agent came back and the parent answered NO_REPLY while it
/// launched two new agents. Nobody registered them, and what they brought all day, addressed to the person, stayed in Topics.
#[tokio::test]
async fn an_agent_launched_by_a_quiet_later_wake_at_night_is_registered_and_its_outcome_reaches_the_chat() {
    let h = Harness::new("wake-launch-closed", "printf mai");
    let group = Meta { agent: "main".into(), owner: true, ..Default::default() };
    let id = h.job("7", "group", &group, "agent", "ag1", "Primo pezzo");
    let night = utc(23, 0);
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET state = 'closed', ended = ?2, wake_msg = 'w1' WHERE id = ?1", (id, night - 60 * MIN)).unwrap();
    let mut rows = vec![
        wake_agents("w1", &["ag1"], night - 60 * MIN),
        answer("a1", "w1", Some("done"), "NO_REPLY", night - 60 * MIN),
        wake_agents("w2", &["ag1"], night),
        answer("a2", "w2", Some("done"), "Lancio il secondo. NO_REPLY", night),
    ];
    h.set_messages(rows.clone());
    set_live(&h, vec![live_agent("ag2", "Secondo pezzo", "working", night + 10_000, None)]);
    h.tick(night + 2 * MIN).await;
    assert_eq!(jobs_of(&h, "ag2").len(), 1, "registered at once, not in the morning");
    assert!(h.texts().is_empty());
    let morning = night + 11 * 60 * MIN;
    set_live(&h, vec![live_agent("ag2", "Secondo pezzo", "ended", night + 10_000, Some(morning))]);
    rows.extend([wake_agents("w3", &["ag2"], morning), answer("a3", "w3", Some("done"), "Il secondo pezzo è pronto.", morning)]);
    h.set_messages(rows);
    for m in [2, 5, 8] {
        h.tick(morning + m * MIN).await;
    }
    assert_eq!(h.texts().iter().filter(|t| *t == "Il secondo pezzo è pronto.").count(), 1, "{:?}", h.lines());
    assert!(h.lines().iter().all(|l| l.1 == "7" && l.2.as_deref() == Some("th1")), "{:?}", h.lines());
    h.done();
}

/// The same night, but the answer speaks, gives the closed agent an extra task and launches another one. The extra task used to
/// take the place of the closed row, which is what brings those words to the chat in the morning: they were never said.
#[tokio::test]
async fn words_said_at_night_while_giving_the_closed_agent_an_extra_task_reach_the_chat_in_the_morning() {
    let h = Harness::new("wake-launch-extra-task", "printf mai");
    let group = Meta { agent: "main".into(), owner: true, ..Default::default() };
    let id = h.job("7", "group", &group, "agent", "ag1", "Primo pezzo");
    let night = utc(23, 0);
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET state = 'closed', ended = ?2, wake_msg = 'w1' WHERE id = ?1", (id, night - 60 * MIN)).unwrap();
    let said = "Il primo pezzo è pronto, ora lo rifinisco.";
    let mut rows = vec![
        wake_agents("w1", &["ag1"], night - 60 * MIN),
        answer("a1", "w1", Some("done"), "NO_REPLY", night - 60 * MIN),
        wake_agents("w2", &["ag1"], night),
        assistant_with("a2", "w2", vec![send_to_agent_block("ag1", night + 5_000, true)], said, night),
    ];
    h.set_messages(rows.clone());
    let first = live_agent("ag1", "Primo pezzo", "working", night - 90 * MIN, None);
    set_live(&h, vec![first.clone(), live_agent("ag2", "Secondo pezzo", "working", night + 10_000, None)]);
    h.tick(night + 2 * MIN).await;
    assert_eq!(jobs_of(&h, "ag2").len(), 1, "the launch is registered at once");
    assert_eq!(h.state(id), ("closed".into(), Some("w1".into())), "the row that owes the words is still there");
    assert!(h.texts().is_empty(), "a group waits for the morning");
    let morning = night + 11 * 60 * MIN;
    set_live(&h, vec![first, live_agent("ag2", "Secondo pezzo", "ended", night + 10_000, Some(morning))]);
    rows.extend([wake_agents("w3", &["ag2"], morning), answer("a3", "w3", Some("done"), "Il secondo pezzo è pronto.", morning)]);
    h.set_messages(rows);
    h.tick(morning + 2 * MIN).await;
    assert_eq!(h.texts().iter().filter(|t| *t == said).count(), 1, "{:?}", h.lines());
    assert_eq!(jobs_of(&h, "ag1").last().map(|j| j.1.clone()).as_deref(), Some("running"), "read the words, the extra task is followed");
    h.done();
}

/// 17/12, job 3038: the agent comes back in the middle of its job, still running, and the parent launches another one.
#[tokio::test]
async fn an_agent_launched_by_a_wake_in_the_middle_of_a_running_job_is_registered() {
    let h = Harness::new("wake-launch-running", "printf mai");
    h.job("1", "dm", &owner_dm(), "agent", "ag1", "Proposta");
    let working = live_agent("ag1", "Proposta", "working", day(), None);
    set_live(&h, vec![working.clone(), live_agent("ag2", "Causa del guasto", "working", day() + 20 * MIN + 5_000, None)]);
    // the answer that launched it is still in flight: waited for, not given up
    h.set_messages(vec![wake_agents("w1", &["ag1"], day() + 20 * MIN), answer("a1", "w1", None, "", day() + 20 * MIN)]);
    h.tick(day() + 21 * MIN).await;
    assert!(jobs_of(&h, "ag2").is_empty());
    h.set_messages(vec![wake_agents("w1", &["ag1"], day() + 20 * MIN), answer("a1", "w1", Some("done"), "NO_REPLY", day() + 20 * MIN)]);
    h.tick(day() + 24 * MIN).await;
    assert_eq!(jobs_of(&h, "ag2").len(), 1);
    let reads = h.probe.calls("messages");
    h.tick(day() + 25 * MIN).await;
    assert_eq!(h.probe.calls("messages"), reads, "between two looks the heavy read does not happen");
    h.done();
}

/// The row of a round opened by a check at the end of a turn, as Topics serves it.
fn nudge(id: &str, parent: &str, at: i64) -> Value {
    json!({"id": id, "role": "user", "parentId": parent, "clientMessageId": format!("held-{id}"), "content": "Chiudi con l'ora.", "timestamp": iso(at),
        "blocks": [{"kind": "hook-nudge", "attempt": 1, "hook": "eta-guard.py"}]})
}

/// 1/1, turn 1003887: the turn had answered and registered its launches, a check sent the agent back to work, and the command
/// launched there was in no registry. Neither was the one launched on its return, and «it is online» stayed in Topics.
#[tokio::test]
async fn a_command_launched_after_a_check_at_the_end_of_the_turn_is_followed_with_all_its_chain() {
    let h = Harness::new("nudge-launch", "printf mai");
    let turn = {
        let c = h.db.lock().unwrap();
        let meta = serde_json::to_string(&Meta { agent: "main".into(), owner: true, ..Default::default() }).unwrap();
        c.execute("INSERT INTO turns (key, channel, chat, thread, chat_type, text, status, created, meta) VALUES ('whatsapp:7:th1', 'whatsapp', '7', 'th1', 'group', '', 'done', ?1, ?2)", (day(), meta)).unwrap();
        c.last_insert_rowid()
    };
    let scripts = |v: Vec<Value>| *h.probe.scripts.lock().unwrap() = json!({"scripts": v});
    let mut rows = vec![
        json!({"id": "t1", "role": "user", "clientMessageId": format!("channels-turn-{turn}-9e2e"), "content": "(turno)", "timestamp": iso(day()), "blocks": [{"kind": "dispatched-envelope"}]}),
        answer("a0", "t1", Some("done"), "NO_REPLY", day()),
        nudge("n1", "a0", day() + MIN),
        answer("a1", "n1", None, "", day() + MIN),
    ];
    h.set_messages(rows.clone());
    scripts(vec![script("c1", "running", None, day() + MIN + 5_000)]);
    h.tick(day() + 2 * MIN).await;
    assert!(jobs_of(&h, "c1").is_empty(), "the answer still in flight is waited for");
    rows[3] = answer("a1", "n1", Some("done"), "NO_REPLY", day() + MIN);
    h.set_messages(rows.clone());
    h.tick(day() + 5 * MIN).await;
    assert_eq!(jobs_of(&h, "c1").len(), 1);
    // c1 ends, and its answer launches c2
    rows.extend([wake_exit("w1", "c1", day() + 7 * MIN), answer("a2", "w1", Some("done"), "NO_REPLY", day() + 7 * MIN)]);
    h.set_messages(rows.clone());
    scripts(vec![script("c1", "done", Some(0), day() + MIN + 5_000), script("c2", "running", None, day() + 7 * MIN + 5_000)]);
    h.tick(day() + 8 * MIN).await;
    assert_eq!(jobs_of(&h, "c2").len(), 1);
    rows.extend([wake_exit("w2", "c2", day() + 13 * MIN), answer("a3", "w2", Some("done"), "La protezione è online.", day() + 13 * MIN)]);
    h.set_messages(rows);
    scripts(vec![script("c2", "done", Some(0), day() + 7 * MIN + 5_000)]);
    for m in [14, 17] {
        h.tick(day() + m * MIN).await;
    }
    assert_eq!(h.texts().iter().filter(|t| *t == "La protezione è online.").count(), 1, "{:?}", h.lines());
    assert!(h.lines().iter().all(|l| l.1 == "7" && l.2.as_deref() == Some("th1")), "{:?}", h.lines());
    h.done();
}

/// 2/1, turn 1003978: the pull request the chat waited for was merged, and the command launched in that round was in no
/// registry: «the two fixes are online» stayed in Topics.
#[tokio::test]
async fn a_command_launched_when_a_wait_is_over_is_followed_for_the_chat_of_the_work_before_it() {
    let h = Harness::new("wait-launch", "printf mai");
    h.job("1", "dm", &owner_dm(), "agent", "ag1", "Correzioni");
    set_live(&h, vec![live_agent("ag1", "Correzioni", "working", day(), None)]);
    let scripts = |v: Vec<Value>| *h.probe.scripts.lock().unwrap() = json!({"scripts": v});
    let mut rows = vec![
        wake_agents("w0", &["ag1"], day() + MIN),
        answer("a0", "w0", Some("done"), "NO_REPLY", day() + MIN),
        json!({"id": "p1", "role": "user", "parentId": "a0", "clientMessageId": "mail-wait:9dfb8175", "content": "Pull request a/b#1: merged (wait 9dfb8175). You decide what to do now.",
            "timestamp": iso(day() + 5 * MIN), "blocks": [{"kind": "dispatched-envelope", "wake": true}]}),
        answer("a1", "p1", Some("done"), "NO_REPLY", day() + 5 * MIN),
    ];
    h.set_messages(rows.clone());
    scripts(vec![script("c1", "running", None, day() + 5 * MIN + 5_000)]);
    h.tick(day() + 7 * MIN).await;
    assert_eq!(jobs_of(&h, "c1").len(), 1);
    rows.extend([wake_exit("w1", "c1", day() + 10 * MIN), answer("a2", "w1", Some("done"), "Le due correzioni sono online.", day() + 10 * MIN)]);
    h.set_messages(rows);
    scripts(vec![script("c1", "done", Some(0), day() + 5 * MIN + 5_000)]);
    for m in [12, 15] {
        h.tick(day() + m * MIN).await;
    }
    assert_eq!(h.texts().iter().filter(|t| *t == "Le due correzioni sono online.").count(), 1, "{:?}", h.lines());
    h.done();
}

/// 2/1: the checks the owner was waiting for were done, and what the agent wrote to him about it stayed in Topics.
#[tokio::test]
async fn the_words_written_when_a_wait_is_over_reach_the_chat_once() {
    let h = Harness::new("wait-words", "printf mai");
    h.job("1", "dm", &owner_dm(), "agent", "ag1", "Chiamate");
    set_live(&h, vec![live_agent("ag1", "Chiamate", "working", day(), None)]);
    let mut rows = vec![
        wake_agents("w0", &["ag1"], day() + MIN),
        answer("a0", "w0", Some("done"), "NO_REPLY", day() + MIN),
        json!({"id": "p1", "role": "user", "parentId": "a0", "clientMessageId": "mail-wait:348596a3", "content": "Pull request a/b#1: checks done (SUCCESS) (wait 348596a3). You decide what to do now.",
            "timestamp": iso(day() + 5 * MIN), "blocks": [{"kind": "dispatched-envelope", "wake": true}]}),
        answer("a1", "p1", None, "", day() + 5 * MIN),
    ];
    h.set_messages(rows.clone());
    *h.probe.activity.lock().unwrap() = Ok(Some(day() + 5 * MIN));
    h.tick(day() + 6 * MIN).await;
    let said = || h.all_outbox_text().matches("Chiamate: non ancora").count();
    assert_eq!(said(), 0, "the answer still in flight is waited for");
    rows[3] = answer("a1", "p1", Some("done"), "Chiamate: non ancora, circa un'ora.", day() + 5 * MIN);
    h.set_messages(rows);
    h.tick(day() + 9 * MIN).await;
    let reads = h.probe.calls("messages");
    for m in [12, 15] {
        h.tick(day() + m * MIN).await;
    }
    assert_eq!(said(), 1, "{}", h.all_outbox_text());
    assert!(h.probe.calls("messages") <= reads + 2, "nothing new was written: only the road of the running agent reads");
    h.done();
}

/// 2/1, jobs 3802 and 3842: on a full machine the wake of a finished command came after the ten minutes it is waited for. The
/// chat had the neutral line, and the words answered to the late wake stayed in Topics.
#[tokio::test]
async fn words_answered_to_the_late_wake_of_a_command_already_closed_reach_the_chat_once() {
    let h = Harness::new("late-exit", "printf mai");
    let id = h.job("1", "dm", &owner_dm(), "command", "p1", "Controlli");
    let started = h.db.lock().unwrap().query_row("SELECT started FROM bg_jobs WHERE id = ?1", [id], |r| r.get::<_, i64>(0)).unwrap();
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [script("p1", "done", Some(0), started)]});
    h.set_messages(vec![]);
    for m in [5, 20, 32] {
        h.tick(day() + m * MIN).await;
    }
    assert_eq!(h.state(id).0, "closed");
    let before = h.texts();
    let late = vec![wake_exit("w1", "p1", day() + 35 * MIN), answer("a1", "w1", Some("done"), "I controlli sono verdi, pubblico alle 19.", day() + 35 * MIN)];
    h.set_messages(late);
    for m in [37, 40, 43] {
        h.tick(day() + m * MIN).await;
    }
    let after = h.texts();
    assert_eq!(after.len(), before.len() + 1, "{after:?}");
    assert_eq!(after.iter().filter(|t| *t == "I controlli sono verdi, pubblico alle 19.").count(), 1);
    h.done();
}

/// The same check after a message a person wrote in Topics: what it launches answers there, never in the channel.
#[tokio::test]
async fn a_command_launched_after_a_check_in_a_conversation_opened_in_topics_stays_there() {
    let h = Harness::new("nudge-launch-person", "printf mai");
    h.job("1", "dm", &owner_dm(), "agent", "ag1", "Proposta");
    h.set_messages(vec![
        json!({"id": "p1", "role": "user", "content": "guarda qui", "timestamp": iso(day() + MIN)}),
        answer("a0", "p1", Some("done"), "Guardo.", day() + MIN),
        nudge("n1", "a0", day() + 2 * MIN),
        answer("a1", "n1", Some("done"), "Lancio.", day() + 2 * MIN),
    ]);
    set_live(&h, vec![live_agent("ag1", "Proposta", "working", day(), None)]);
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [script("c1", "running", None, day() + 2 * MIN + 5_000)]});
    h.tick(day() + 4 * MIN).await;
    assert!(jobs_of(&h, "c1").is_empty());
    h.done();
}

/// 31/12, job 3731: the agent died on the network and the parent put it back to work in 23 seconds, before a tick saw it
/// stopped. The job never left `running`, and what the parent wrote to the owner stayed in Topics. It goes once, the job
/// stays open, and the outcome that follows is not taken for a copy of it.
#[tokio::test]
async fn words_answered_to_an_agent_put_back_to_work_between_two_ticks_reach_the_chat_and_so_does_the_outcome() {
    let h = Harness::new("mid-job-words", "printf mai");
    let id = h.job("1", "dm", &owner_dm(), "agent", "ag1", "Sito nuovo");
    let working = live_agent("ag1", "Sito nuovo", "working", day(), None);
    set_live(&h, vec![working.clone()]);
    let mut rows = vec![wake_result("w1", "ag1", "failed", "Ultima riga vista.", day() + 5 * MIN), answer("a1", "w1", None, "", day() + 5 * MIN)];
    h.set_messages(rows.clone());
    h.tick(day() + 6 * MIN).await;
    assert_eq!(h.state(id), ("running".into(), None), "the answer still in flight is waited for");
    rows[1] = answer("a1", "w1", Some("done"), "Si è interrotto per la rete, è già ripartito.", day() + 5 * MIN);
    h.set_messages(rows.clone());
    for m in [9, 12] {
        h.tick(day() + m * MIN).await;
    }
    let words = |h: &Harness| h.texts().into_iter().filter(|t| !t.starts_with('⏳')).collect::<Vec<_>>();
    assert_eq!(words(&h), ["Si è interrotto per la rete, è già ripartito."]);
    assert_eq!(h.state(id), ("running".into(), Some("w1".into())));
    // a result kept quiet says nothing and closes nothing
    rows.extend([wake_result("w2", "ag1", "completed", "Primo pezzo.", day() + 12 * MIN), answer("a2", "w2", Some("done"), "NO_REPLY", day() + 12 * MIN)]);
    h.set_messages(rows.clone());
    let told = words(&h);
    h.tick(day() + 14 * MIN).await;
    assert_eq!((words(&h).len(), h.state(id)), (told.len(), ("running".into(), Some("w1".into()))));
    set_live(&h, vec![live_agent("ag1", "Sito nuovo", "ended", day(), Some(day() + 14 * MIN + 30_000))]);
    rows.extend([wake_result("w3", "ag1", "completed", "Online.", day() + 14 * MIN + 31_000), answer("a3", "w3", Some("done"), "Il sito nuovo è online.", day() + 14 * MIN + 31_000)]);
    h.set_messages(rows);
    for m in [15, 18] {
        h.tick(day() + m * MIN).await;
    }
    assert_eq!(words(&h), ["Si è interrotto per la rete, è già ripartito.", "Il sito nuovo è online."]);
    assert_eq!(h.state(id), ("closed".into(), Some("w3".into())));
    h.done();
}

/// The same, seen by a tick while the agent was stopped: the words on the step went out under the mark of the outcome, and
/// the real outcome was then dropped as a copy (12 times between 03/12 and 22/12, `gia_in_coda`).
#[tokio::test]
async fn the_outcome_after_a_step_told_in_words_is_not_dropped_as_a_copy() {
    let h = Harness::new("step-then-outcome", "printf mai");
    let id = h.job("1", "dm", &owner_dm(), "agent", "ag1", "Sito nuovo");
    set_live(&h, vec![live_agent("ag1", "Sito nuovo", "ended", day(), Some(day() + 5 * MIN))]);
    let mut rows = vec![wake_result("w1", "ag1", "failed", "Ultima riga vista.", day() + 5 * MIN), answer("a1", "w1", Some("done"), "Si è interrotto, lo riprendo.", day() + 5 * MIN)];
    h.set_messages(rows.clone());
    h.tick(day() + 6 * MIN).await;
    set_live(&h, vec![live_agent("ag1", "Sito nuovo", "working", day(), None)]);
    h.tick(day() + 7 * MIN).await;
    set_live(&h, vec![live_agent("ag1", "Sito nuovo", "ended", day(), Some(day() + 12 * MIN))]);
    rows.extend([wake_result("w2", "ag1", "completed", "Online.", day() + 12 * MIN), answer("a2", "w2", Some("done"), "Il sito nuovo è online.", day() + 12 * MIN)]);
    h.set_messages(rows);
    h.tick(day() + 13 * MIN).await;
    let words: Vec<String> = h.texts().into_iter().filter(|t| !t.starts_with('⏳')).collect();
    assert_eq!(words, ["Si è interrotto, lo riprendo.", "Il sito nuovo è online."]);
    assert_eq!(h.state(id), ("closed".into(), Some("w2".into())));
    h.done();
}

/// Work launched by a message written in Topics has no chat to answer to: never registered, and asked about only once.
#[tokio::test]
async fn an_agent_born_outside_a_wake_of_the_chat_is_not_registered() {
    let h = Harness::new("wake-launch-other", "printf mai");
    h.job("1", "dm", &owner_dm(), "agent", "ag1", "Proposta");
    set_live(&h, vec![live_agent("ag1", "Proposta", "working", day(), None), live_agent("ag2", "Altro", "working", day() + 30 * MIN, None)]);
    h.set_messages(vec![wake_agents("w1", &["ag1"], day() + 20 * MIN), answer("a1", "w1", Some("done"), "NO_REPLY", day() + 20 * MIN)]);
    h.tick(day() + 31 * MIN).await;
    let reads = h.probe.calls("messages");
    h.tick(day() + 34 * MIN).await;
    assert!(jobs_of(&h, "ag2").is_empty());
    assert_eq!(h.probe.calls("messages"), reads + 1, "one look at the running job, none for the work that is not ours");
    h.done();
}
