// T5: i lavori che un turno lancia su Topics entrano in bg_jobs a fine turno. I turni girano per la coda vera
// (TurnQueue) con un Topics finto in locale: la lettura passa dal vero HttpProbe, come in produzione.
use jarvis_channels::channel::Inbound;
use jarvis_channels::launch::{HttpProbe, Probe, launches_from};
use jarvis_channels::outbox::Outbox;
use jarvis_channels::rules::{Group, Rules};
use jarvis_channels::store::{self, Db};
use jarvis_channels::turn::{Meta, Submit, TurnConfig, TurnQueue};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

/// The whole request, body included. The client sends headers and body in two writes: closing with the body still
/// unread resets the connection, and on Linux the client can lose the answer.
fn read_request(c: &mut std::net::TcpStream) -> String {
    let (mut got, mut buf) = (Vec::new(), [0u8; 8192]);
    loop {
        let n = c.read(&mut buf).unwrap_or(0);
        got.extend_from_slice(&buf[..n]);
        let text = String::from_utf8_lossy(&got).to_string();
        let whole = text.split_once("\r\n\r\n").is_some_and(|(head, body)| {
            let want = head.to_lowercase().lines().find_map(|l| l.strip_prefix("content-length:").and_then(|v| v.trim().parse::<usize>().ok())).unwrap_or(0);
            body.len() >= want
        });
        if n == 0 || whole {
            return text;
        }
    }
}

/// Un Topics finto: risponde con ciò che c'è in `scripts` e `live`, e ricorda ogni richiesta (riga e intestazioni).
struct FakeTopics {
    base: String,
    scripts: Arc<Mutex<(u16, String)>>,
    live: Arc<Mutex<(u16, String)>>,
    digest: Arc<Mutex<(u16, String)>>,
    seen: Arc<Mutex<Vec<String>>>,
}

impl FakeTopics {
    fn start() -> FakeTopics {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://127.0.0.1:{}", l.local_addr().unwrap().port());
        let ok = |v: Value| Arc::new(Mutex::new((200u16, v.to_string())));
        let (scripts, live, seen) = (ok(json!({"scripts": []})), ok(json!({"rows": []})), Arc::new(Mutex::new(Vec::<String>::new())));
        let digest = Arc::new(Mutex::new((200u16, json!({"understood": false}).to_string())));
        let (s, lv, sn, dg) = (scripts.clone(), live.clone(), seen.clone(), digest.clone());
        std::thread::spawn(move || {
            for conn in l.incoming() {
                let Ok(mut c) = conn else { continue };
                let req = read_request(&mut c);
                sn.lock().unwrap().push(req.clone());
                let (code, body) = if req.starts_with("GET /api/scripts") {
                    s.lock().unwrap().clone()
                } else if req.contains("/live-work") {
                    lv.lock().unwrap().clone()
                } else if req.starts_with("POST /api/digest/reply") {
                    dg.lock().unwrap().clone()
                } else {
                    (404, "{}".into())
                };
                let _ = write!(c, "HTTP/1.1 {code} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            }
        });
        FakeTopics { base, scripts, live, digest, seen }
    }
    /// The request lines, the digest reading of a private owner message aside (each of those tests asserts only on the launch reads).
    fn requests(&self) -> Vec<String> {
        self.seen.lock().unwrap().iter().map(|r| r.lines().next().unwrap_or("").to_string()).filter(|r| !r.starts_with("POST /api/digest/reply")).collect()
    }
}

fn iso(offset_ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(store::now_ms() + offset_ms).unwrap().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

fn script(id: &str, name: &str, topic: &str, started: &str, status: &str) -> Value {
    json!({"processId": id, "scriptName": name, "command": "cmd interno", "projectPath": "/x", "status": status, "pid": 1, "startedAt": started,
           "completedAt": if status == "running" { Value::Null } else { json!(started) }, "exitCode": if status == "done" { json!(0) } else if status == "error" { json!(3) } else { Value::Null },
           "source": "agent", "topicId": topic, "ports": []})
}

struct Harness {
    db: Db,
    queue: Arc<TurnQueue>,
    dir: PathBuf,
    topics: FakeTopics,
}

impl Harness {
    /// `convs` sono le conversazioni che hanno una chat in Topics (chiave → id).
    fn new(name: &str, convs: &[(&str, &str)]) -> Harness {
        let dir = std::env::temp_dir().join(format!("jc-launch-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let state: HashMap<&str, Value> = convs.iter().map(|(k, id)| (*k, json!({"id": id, "sessionKey": format!("topic:{id}")}))).collect();
        std::fs::write(dir.join("topics.json"), serde_json::to_vec(&state).unwrap()).unwrap();
        let db = store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
        let outbox = Arc::new(Outbox::new(db.clone(), HashMap::new(), None));
        let rules = Rules {
            owners: vec!["whatsapp:7".into()],
            groups: vec![Group { channel: "whatsapp".into(), chat: "g".into(), active: true, ..Default::default() }],
            dm: HashMap::from([("whatsapp".to_string(), vec!["7".to_string()])]),
            ..Default::default()
        };
        let cfg = TurnConfig { cmd: vec!["/bin/sh".into(), "-c".into(), "cat >/dev/null; printf NO_REPLY".into()], max_seconds: 20 };
        let queue = TurnQueue::new(db.clone(), outbox, cfg, rules);
        let topics = FakeTopics::start();
        queue.set_probe(Arc::new(HttpProbe::at(dir.clone(), &topics.base, "tok-di-prova")));
        Harness { db, queue, dir, topics }
    }

    async fn owner_dm(&self) {
        let m = Inbound { channel: "whatsapp".into(), account: "default".into(), chat: "1".into(), user: "7".into(), chat_type: "dm", text: "fai".into(), ..Default::default() };
        assert!(self.queue.receive(&m));
        self.queue.idle().await;
    }

    async fn owner_says(&self, text: &str) {
        let m = Inbound { channel: "whatsapp".into(), account: "default".into(), chat: "1".into(), user: "7".into(), chat_type: "dm", text: text.into(), msg_id: Some("m1".into()), ..Default::default() };
        assert!(self.queue.receive(&m));
        self.queue.idle().await;
    }

    async fn guest_in_group(&self) {
        let m = Inbound { channel: "whatsapp".into(), account: "default".into(), chat: "g".into(), user: "9".into(), chat_type: "group", text: "fai".into(), ..Default::default() };
        assert!(self.queue.receive(&m));
        self.queue.idle().await;
    }

    fn query<T: rusqlite::types::FromSql>(&self, sql: &str) -> T {
        self.db.lock().unwrap().query_row(sql, [], |r| r.get(0)).unwrap()
    }

    fn done(self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[tokio::test]
async fn every_command_of_the_turn_is_registered_even_one_already_finished_and_old_or_foreign_ones_are_not() {
    let h = Harness::new("owner", &[("proprietario:privato", "T1")]);
    let mut server = script("p-srv", "dev", "T1", &iso(60_000), "running");
    server["ports"] = json!([5173]);
    *h.topics.scripts.lock().unwrap() = (
        200,
        json!({"scripts": [
            script("p-fin", "/Users/x/bin/build-sito-3f9a2c1b.sh", "T1", &iso(60_000), "done"),
            script("p-run", "deploy", "T1", &iso(60_000), "running"),
            script("p-err", "test", "T1", &iso(60_000), "error"),
            script("p-old", "vecchio", "T1", &iso(-3_600_000), "running"),
            script("p-other", "altra chat", "T2", &iso(60_000), "running"),
            server,
        ]})
        .to_string(),
    );
    *h.topics.live.lock().unwrap() = (
        200,
        json!({"rows": [
            {"kind": "agent", "id": "a-work", "name": "ricerca", "state": "working", "startedAt": iso(60_000)},
            {"kind": "agent", "id": "a-old", "name": "vecchio", "state": "working", "startedAt": iso(-3_600_000)},
            {"kind": "command", "id": "p-run", "name": "deploy", "command": "x", "startedAt": iso(60_000), "listen": [], "wakes": false},
            {"kind": "command", "id": "p-lis", "name": "api", "command": "x", "startedAt": iso(60_000), "listen": [3000], "wakes": true},
        ]})
        .to_string(),
    );
    // anche p-lis è un server: lo dice live-work (listen), anche se /api/scripts non mostra le porte
    h.topics.scripts.lock().unwrap().1 = {
        let mut v: Value = serde_json::from_str(&h.topics.scripts.lock().unwrap().1).unwrap();
        v["scripts"].as_array_mut().unwrap().push(script("p-lis", "api", "T1", &iso(60_000), "running"));
        v.to_string()
    };
    h.owner_dm().await;
    assert_eq!(h.query::<String>("SELECT status FROM turns"), "done");
    let rows: Vec<(String, String, String, String, i64)> = h
        .db
        .lock()
        .unwrap()
        .prepare("SELECT ref, kind, state, label, wakes FROM bg_jobs ORDER BY ref")
        .unwrap()
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    let want = [
        ("a-work", "agent", "running", "ricerca", 1),
        ("p-err", "command", "failed", "test", 1),
        ("p-fin", "command", "ended", "build sito", 1),
        ("p-run", "command", "running", "deploy", 0),
    ];
    let got: Vec<(&str, &str, &str, &str, i64)> = rows.iter().map(|(a, b, c, d, e)| (a.as_str(), b.as_str(), c.as_str(), d.as_str(), *e)).collect();
    assert_eq!(got, want);
    // il finito porta già come è andata; il guasto il suo codice
    assert_eq!(h.query::<i64>("SELECT exit_code FROM bg_jobs WHERE ref = 'p-err'"), 3);
    assert_eq!(h.query::<i64>("SELECT exit_code FROM bg_jobs WHERE ref = 'p-fin'"), 0);
    assert!(h.query::<i64>("SELECT ended FROM bg_jobs WHERE ref = 'p-fin'") > 0);
    // destinazione e Meta del turno: l'account che ha ricevuto, la chat, il tipo; il topic è quello della conversazione unica
    let (key, channel, chat, chat_type, topic): (String, String, String, String, String) = h
        .db
        .lock()
        .unwrap()
        .query_row("SELECT key, channel, chat, chat_type, topic_id FROM bg_jobs WHERE ref = 'p-fin'", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))
        .unwrap();
    assert_eq!((channel.as_str(), chat.as_str(), chat_type.as_str(), topic.as_str()), ("whatsapp", "1", "dm", "T1"));
    assert_eq!(key, h.query::<String>("SELECT key FROM turns"));
    assert_eq!(h.query::<String>("SELECT meta FROM bg_jobs WHERE ref = 'p-fin'"), serde_json::to_string(&serde_json::from_str::<Meta>(&h.query::<String>("SELECT meta FROM turns")).unwrap()).unwrap());
    // nessun testo interno nel registro: né il comando né il percorso
    let all = h.query::<String>("SELECT group_concat(label || meta, '|') FROM bg_jobs");
    assert!(!all.contains("cmd interno") && !all.contains("/Users/x"), "{all}");
    // la lettura è un GET e basta: mai /wait; il token dell'agente solo dove serve
    let reqs = h.topics.requests();
    assert!(reqs.iter().all(|r| r.starts_with("GET ") && !r.contains("/wait")), "{reqs:?}");
    assert!(h.topics.seen.lock().unwrap().iter().any(|r| r.contains("/live-work") && r.to_lowercase().contains("x-agent-token: tok-di-prova") && r.contains("Bearer tok-di-prova")));
    h.done();
}

#[tokio::test]
async fn a_second_turn_does_not_register_the_same_commands_again() {
    let h = Harness::new("twice", &[("proprietario:privato", "T1")]);
    *h.topics.scripts.lock().unwrap() = (200, json!({"scripts": [script("p1", "build", "T1", &iso(60_000), "running")]}).to_string());
    h.owner_dm().await;
    h.owner_dm().await;
    assert_eq!(h.query::<i64>("SELECT COUNT(*) FROM turns"), 2);
    assert_eq!(h.query::<i64>("SELECT COUNT(*) FROM bg_jobs"), 1, "stesso topic e stesso processo = una riga");
    assert_eq!(h.query::<i64>("SELECT turn_id FROM bg_jobs"), h.query::<i64>("SELECT MIN(id) FROM turns"), "resta del turno che l'ha lanciato");
    h.done();
}

#[tokio::test]
async fn a_work_turn_for_a_group_registers_its_jobs_in_the_group_chat_without_being_the_owner() {
    let h = Harness::new("jarvis", &[("jarvis:whatsapp:g:", "T9")]);
    *h.topics.scripts.lock().unwrap() = (200, json!({"scripts": [script("pj", "report", "T9", &iso(60_000), "running")]}).to_string());
    h.queue.submit(Submit {
        key: "jarvis:whatsapp:g:".into(),
        channel: "whatsapp",
        chat: "g",
        thread: Some("th1"),
        chat_type: "group",
        text: "fai",
        meta: Meta { agent: "main".into(), owner: false, walled: false, explicit_send_only: false, sender_id: "9".into(), ..Default::default() },
    });
    h.queue.idle().await;
    let (chat, thread, chat_type, topic): (String, Option<String>, String, String) =
        h.db.lock().unwrap().query_row("SELECT chat, thread, chat_type, topic_id FROM bg_jobs", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).unwrap();
    assert_eq!((chat.as_str(), thread.as_deref(), chat_type.as_str(), topic.as_str()), ("g", Some("th1"), "group", "T9"));
    assert_eq!(h.query::<String>("SELECT key FROM bg_jobs"), "jarvis:whatsapp:g:");
    h.done();
}

#[tokio::test]
async fn a_guest_turn_inside_the_wall_never_touches_topics() {
    let h = Harness::new("guest", &[("whatsapp:g:", "T3")]);
    *h.topics.scripts.lock().unwrap() = (200, json!({"scripts": [script("pg", "x", "T3", &iso(60_000), "running")]}).to_string());
    h.guest_in_group().await;
    assert_eq!(h.query::<String>("SELECT status FROM turns"), "done");
    assert_eq!(h.query::<i64>("SELECT COUNT(*) FROM bg_jobs"), 0);
    assert!(h.topics.requests().is_empty(), "{:?}", h.topics.requests());
    h.done();
}

#[tokio::test]
async fn a_topics_error_never_fails_the_turn_and_leaves_a_note() {
    let h = Harness::new("err", &[("proprietario:privato", "T1")]);
    *h.topics.scripts.lock().unwrap() = (500, "{}".into());
    *h.topics.live.lock().unwrap() = (500, "{}".into());
    h.owner_dm().await;
    assert_eq!(h.query::<String>("SELECT status FROM turns"), "done");
    assert_eq!(h.query::<i64>("SELECT COUNT(*) FROM bg_jobs"), 0);
    assert_eq!(h.query::<i64>("SELECT COUNT(*) FROM log WHERE what = 'bg_non_letto'"), 1);
    h.done();
}

#[tokio::test]
async fn when_only_live_work_fails_the_commands_are_still_registered() {
    let h = Harness::new("half", &[("proprietario:privato", "T1")]);
    *h.topics.scripts.lock().unwrap() = (200, json!({"scripts": [script("p1", "build", "T1", &iso(60_000), "running")]}).to_string());
    *h.topics.live.lock().unwrap() = (401, "{}".into());
    h.owner_dm().await;
    assert_eq!(h.query::<String>("SELECT status FROM turns"), "done");
    assert_eq!(h.query::<i64>("SELECT COUNT(*) FROM bg_jobs"), 1);
    assert_eq!(h.query::<i64>("SELECT COUNT(*) FROM log WHERE what = 'bg_non_letto'"), 1, "il pezzo mancante si dice");
    h.done();
}

#[tokio::test]
async fn a_chat_without_a_topic_leaves_a_note_and_no_job() {
    let h = Harness::new("notopic", &[]);
    h.owner_dm().await;
    assert_eq!(h.query::<String>("SELECT status FROM turns"), "done");
    assert_eq!(h.query::<i64>("SELECT COUNT(*) FROM log WHERE what = 'bg_non_letto'"), 1);
    assert!(h.topics.requests().is_empty());
    h.done();
}

// ---- le funzioni pure, con i nomi di campo veri di Topics ----

fn at(iso: &str) -> i64 {
    chrono::DateTime::parse_from_rfc3339(iso).unwrap().timestamp_millis()
}

#[test]
fn the_window_picks_what_started_between_a_wake_message_and_the_end_of_its_reply() {
    // la catena: ciò che un agente risvegliato lancia, e solo quello
    let scripts = json!({"scripts": [
        script("prima", "a", "T1", "2026-11-05T10:00:00.000Z", "done"),
        script("dentro", "b", "T1", "2026-11-05T10:27:18.077Z", "running"),
        script("dopo", "c", "T1", "2026-11-05T10:40:00.000Z", "running"),
    ]});
    let live = json!({"rows": [
        {"kind": "agent", "id": "ag-in", "name": "scavo", "state": "ended", "startedAt": at("2026-11-05T10:28:00.000Z"), "endedAt": at("2026-11-05T10:29:00.000Z")},
        {"kind": "agent", "id": "ag-fuori", "name": "altro", "state": "working", "startedAt": at("2026-11-05T11:00:00.000Z")},
    ]});
    let got = launches_from(&scripts, &live, "T1", at("2026-11-05T10:20:00.000Z"), Some(at("2026-11-05T10:30:00.000Z")));
    let ids: Vec<&str> = got.iter().map(|l| l.reference.as_str()).collect();
    assert_eq!(ids, ["dentro", "ag-in"]);
    assert_eq!(got[0].started, at("2026-11-05T10:27:18.077Z"), "startedAt ISO, non millisecondi");
    assert_eq!(got[1].end.as_ref().map(|e| (e.state, e.at)), Some(("ended", at("2026-11-05T10:29:00.000Z"))));
}

#[test]
fn a_stop_by_a_person_is_closed_and_a_minus_one_exit_is_a_failure() {
    let mut stopped = script("fermo", "x", "T1", "2026-11-05T10:00:00.000Z", "error");
    stopped["stopped"] = json!(true);
    stopped["exitCode"] = json!(-1);
    let mut died = script("morto", "y", "T1", "2026-11-05T10:00:00.000Z", "error");
    died["exitCode"] = json!(-1);
    let got = launches_from(&json!({"scripts": [stopped, died]}), &Value::Null, "T1", 0, None);
    let state = |id: &str| got.iter().find(|l| l.reference == id).and_then(|l| l.end.as_ref()).map(|e| (e.state, e.exit_code));
    assert_eq!(state("fermo"), Some(("closed", Some(-1))));
    assert_eq!(state("morto"), Some(("failed", Some(-1))));
}

#[test]
fn a_label_is_readable_or_generic_never_a_path_or_an_id() {
    use jarvis_channels::launch::clean_label;
    assert_eq!(clean_label("/Users/x/bin/build-sito-3f9a2c1b.sh"), "build sito");
    assert_eq!(clean_label("resoconto_del_giorno"), "resoconto del giorno");
    for generic in ["", "  ", "proc-9f3a21c4", "1234567", "3f9a2c1b-77aa", "agent"] {
        assert_eq!(clean_label(generic), "il lavoro lanciato", "{generic:?}");
    }
}

/// Il legame di un rilancio col guasto che rimedia sta solo negli argomenti della chiamata: `retry_of` e l'id che il risultato
/// dichiara (`processId=` per i comandi, `agentId=` per i sottoagenti). Senza `retry_of`, o senza risultato, non lega niente.
#[test]
fn a_retry_is_read_from_the_tool_call_arguments_and_nothing_else() {
    let call = |args: Value, result: Option<&str>| {
        let mut tool = json!({"name": "run_command", "args": args});
        if let Some(r) = result {
            tool["result"] = json!(r);
        }
        json!({"id": "m", "role": "assistant", "blocks": [{"kind": "tool", "toolCall": tool}, {"kind": "text", "text": "retry_of=zzz processId=zzz"}]})
    };
    let messages = json!({"messages": [
        call(json!({"command": "x", "retry_of": "p1"}), Some("started · processId=p2 · pid=7 · this topic gets a message")),
        call(json!({"prompt": "y", "retry_of": " ag1 "}), Some("spawned sub-agent \"x\" · agentId=ag2 · cwd=/x")),
        call(json!({"command": "x", "retry_of": 17}), Some("started · processId=p3 · pid=8")),
        call(json!({"command": "x"}), Some("started · processId=p4 · pid=9")),
        call(json!({"command": "x", "retry_of": "p1"}), None),
        call(json!({"command": "x", "retry_of": ""}), Some("started · processId=p5 · pid=9")),
        {"id": "u", "role": "user", "blocks": [{"kind": "tool", "toolCall": {"args": {"retry_of": "p9"}, "result": "processId=p6"}}]},
    ]});
    let got = jarvis_channels::launch::retries_in(&messages);
    let want: HashMap<String, String> = [("p2", "p1"), ("ag2", "ag1"), ("p3", "17")].iter().map(|(a, b)| (a.to_string(), b.to_string())).collect();
    assert_eq!(got, want);
}

/// The relaunch as `GET /api/topics/<id>/messages` really serves it (keys read from a live topic, 21/12): name
/// `run_command`, shell detail with the text in `detail.output`, no `toolCall.result` (`leanToolCall` drops it). On
/// this shape the reader found nothing: 4 relaunches out of 4 with `retry_of` stayed at attempt 1.
#[test]
fn a_retry_is_read_from_run_command_as_topics_serves_it() {
    let messages = json!({"messages": [{"id": "m1", "role": "assistant", "timestamp": "2026-12-20T17:50:00.000Z", "blocks": [
        {"kind": "text", "text": "Lo rilancio."},
        {"kind": "tool", "toolCall": {"id": "toolu_1", "name": "run_command", "status": "success", "contentOffset": 12, "inputStreaming": false,
            "startedAt": 1_797_000_000_000_i64, "endedAt": 1_797_000_000_900_i64,
            "args": {"command": "rsync -a a/ b/", "description": "copy again", "retry_of": "p-lost"},
            "detail": {"type": "shell", "command": "rsync -a a/ b/", "description": "copy again",
                "output": "started · processId=p-new · pid=4976 · this topic gets a message with the outcome when it ends, so you can end your turn"}}},
    ]}]});
    let got = jarvis_channels::launch::retries_in(&messages);
    assert_eq!(got.get("p-new").map(String::as_str), Some("p-lost"), "{got:?}");
}

/// `spawn_agent` has no `retry_of`: the one new agent born in the answer to a lost agent is its relaunch; two, or one
/// already linked, link nothing.
#[test]
fn the_only_new_agent_in_the_answer_to_a_lost_agent_is_its_relaunch() {
    use jarvis_channels::launch::{Launch, attach_lone_agent};
    let agent = |r: &str| Launch { kind: "agent", reference: r.into(), label: "x".into(), started: 1, wakes: true, end: None, retry_of: None };
    let cmd = Launch { kind: "command", ..agent("p1") };
    let mut one = vec![agent("a2"), cmd.clone()];
    attach_lone_agent(&mut one, "a1");
    assert_eq!(one[0].retry_of.as_deref(), Some("a1"));
    assert_eq!(one[1].retry_of, None, "a command is not an agent relaunch");
    let mut two = vec![agent("a2"), agent("a3")];
    attach_lone_agent(&mut two, "a1");
    assert!(two.iter().all(|l| l.retry_of.is_none()), "two candidates: no guess");
    let mut itself = vec![agent("a1")];
    attach_lone_agent(&mut itself, "a1");
    assert_eq!(itself[0].retry_of, None, "the lost agent seen again is not its own relaunch");
}

/// Il segno di vita di un sottoagente: l'ora del suo ultimo messaggio (forma vera di `messages?limit=1`, `timestamp` ISO),
/// e un comando in corso della sua chat in `/api/scripts`.
#[test]
fn the_agent_activity_is_its_last_message_time_or_a_running_command() {
    use jarvis_channels::launch::{last_activity, running_in};
    let one = serde_json::json!({"messages": [{"role": "assistant", "timestamp": "2026-11-24T02:08:57.179Z", "endReason": "done"}], "total": 80});
    assert_eq!(last_activity(&one), Some(1_795_486_137_179));
    assert_eq!(last_activity(&serde_json::json!({"messages": []})), None);
    let scripts = serde_json::json!({"scripts": [{"topicId": "a1", "status": "running"}, {"topicId": "a2", "status": "completed"}]});
    assert!(running_in(&scripts, "a1"));
    assert!(!running_in(&scripts, "a2") && !running_in(&scripts, "a3"));
}

// ---- 02/12, zeno-growth: la lettura dei lanci che non riesce si ritenta, e un lavoro annunciato perso si dice ----

/// Aspetta (al più 10 s) che la query dia `want`: i nuovi tentativi girano fuori da `idle`.
async fn eventually(h: &Harness, sql: &str, want: i64) -> i64 {
    let mut got = h.query::<i64>(sql);
    for _ in 0..200 {
        if got == want {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        got = h.query::<i64>(sql);
    }
    got
}

#[tokio::test]
async fn a_failed_read_of_the_launches_is_retried_and_registers_the_job() {
    let h = Harness::new("ritenta", &[("proprietario:privato", "T1")]);
    // pause larghe: dopo il primo errore il turno fa ancora i suoi passi (idle li aspetta), poi Topics «torna»
    h.queue.set_launch_retry(vec![std::time::Duration::from_secs(2), std::time::Duration::from_secs(2)]);
    *h.topics.scripts.lock().unwrap() = (500, "{}".into());
    h.owner_dm().await;
    assert_eq!(h.query::<i64>("SELECT COUNT(*) FROM bg_jobs"), 0);
    // Topics torna: il comando lanciato dal turno (fra la sua nascita e il primo errore) entra nel registro
    let created: i64 = h.query("SELECT created FROM turns");
    let started = chrono::DateTime::from_timestamp_millis(created + 1).unwrap().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string();
    *h.topics.scripts.lock().unwrap() = (200, json!({"scripts": [script("p-ritenta", "studio", "T1", &started, "running")]}).to_string());
    assert_eq!(eventually(&h, "SELECT COUNT(*) FROM bg_jobs", 1).await, 1, "il lavoro entra al nuovo tentativo");
    assert_eq!(eventually(&h, "SELECT COUNT(*) FROM log WHERE what = 'bg_letto_al_nuovo_tentativo'", 1).await, 1);
    assert_eq!(h.query::<i64>("SELECT COUNT(*) FROM log WHERE what = 'lavoro_annunciato_non_seguito'"), 0);
    h.done();
}

#[tokio::test]
async fn a_launch_announced_and_never_read_is_noted_and_a_silent_turn_is_not() {
    let h = Harness::new("annunciato", &[("proprietario:privato", "T1")]);
    h.queue.set_launch_retry(vec![std::time::Duration::from_millis(400), std::time::Duration::from_millis(50)]);
    *h.topics.scripts.lock().unwrap() = (500, "{}".into());
    h.owner_dm().await;
    // detto in chat mentre il turno girava (`jc s`): «ho fatto partire lo studio, il confronto te lo porto verso le 23:25»
    store::chat_said(&h.db, "whatsapp", "1", None, "Jarvis", "Ho appena fatto partire lo studio: ti porto il confronto qui verso le 23:25.");
    assert_eq!(eventually(&h, "SELECT COUNT(*) FROM log WHERE what = 'bg_non_letto_definitivo'", 1).await, 1);
    assert_eq!(h.query::<i64>("SELECT COUNT(*) FROM log WHERE what = 'lavoro_annunciato_non_seguito'"), 1);
    h.done();
    // lo stesso guasto senza un annuncio: nessuna nota di lavoro perso
    let h = Harness::new("muto", &[("proprietario:privato", "T1")]);
    h.queue.set_launch_retry(vec![std::time::Duration::from_millis(50)]);
    *h.topics.scripts.lock().unwrap() = (500, "{}".into());
    h.owner_dm().await;
    assert_eq!(eventually(&h, "SELECT COUNT(*) FROM log WHERE what = 'bg_non_letto_definitivo'", 1).await, 1);
    assert_eq!(h.query::<i64>("SELECT COUNT(*) FROM log WHERE what = 'lavoro_annunciato_non_seguito'"), 0);
    h.done();
}

/// 29/12: 100 messages of a long chat weighed 13 MB, over the 10 MB ureq reads by default.
///
/// @covers CHANNELS-LAUNCH-READ-01
#[test]
fn a_chat_heavier_than_ten_megabytes_is_still_read() {
    let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://127.0.0.1:{}", l.local_addr().unwrap().port());
    let server = std::thread::spawn(move || {
        let mut c = l.accept().unwrap().0;
        read_request(&mut c);
        let body = json!({"messages": [{"role": "assistant", "content": "x".repeat(13 * 1024 * 1024)}]}).to_string();
        let _ = write!(c, "HTTP/1.1 200 X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
    });
    let got = HttpProbe::at(std::env::temp_dir(), &base, "tok-di-prova").messages("T1").unwrap();
    assert_eq!(got["messages"].as_array().unwrap().len(), 1);
    server.join().unwrap();
}

#[tokio::test]
async fn a_job_launched_in_a_beat_round_is_registered() {
    let h = Harness::new("battito", &[("proprietario:privato", "T1")]);
    let day = chrono::Utc::now().date_naive().and_hms_opt(10, 0, 0).unwrap().and_utc().timestamp_millis();
    let meta = serde_json::to_string(&Meta { agent: "main".into(), owner: true, ..Default::default() }).unwrap();
    {
        let c = h.db.lock().unwrap();
        c.execute("INSERT INTO turns (key, channel, chat, thread, chat_type, text, status, created, meta) VALUES ('whatsapp:1', 'whatsapp', '1', NULL, 'dm', '', 'done', ?1, ?2)", (day - 60_000, &meta)).unwrap();
        c.execute("INSERT INTO promises (channel, chat, thread, text, created, owner) VALUES ('whatsapp', '1', NULL, 'te lo scrivo qui appena finisce', ?1, 1)", [day]).unwrap();
    }
    // il comando parte durante il giro del battito (dopo l'avvio del giro, ora vera)
    *h.topics.scripts.lock().unwrap() = (200, json!({"scripts": [script("p-giro", "studio", "T1", &iso(5_000), "running")]}).to_string());
    h.queue.set_clock(Some(day + 31 * 60_000));
    h.queue.bg_tick(day + 31 * 60_000).await;
    h.queue.idle().await;
    assert_eq!(h.query::<i64>("SELECT COUNT(*) FROM log WHERE what = 'promessa_battito'"), 1, "il giro è partito");
    assert_eq!(h.query::<i64>("SELECT COUNT(*) FROM bg_jobs WHERE turn_id = (SELECT id FROM turns)"), 1, "il lavoro del giro entra nel registro");
    h.done();
}

#[test]
fn a_label_with_a_slash_in_its_words_is_not_cut_like_a_path_and_never_ends_in_an_open_parenthesis() {
    use jarvis_channels::launch::clean_label;
    assert_eq!(clean_label("Slide finale (pagine 11/12): invio"), "Slide finale (pagine 11/12): invio");
    assert_eq!(clean_label("Report 2026 dei clienti"), "Report 2026 dei clienti");
    assert_eq!(clean_label("Riavvio canale 9f3a21"), "Riavvio canale");
    let long = format!("{} (dettaglio che non entra nel titolo lungo)", "parole ".repeat(8));
    assert!(!clean_label(&long).contains('('), "{}", clean_label(&long));
}

// @covers HOLD-45
#[tokio::test]
async fn a_reply_to_the_digest_is_answered_from_the_server_and_does_not_become_a_turn() {
    let h = Harness::new("digest-reply", &[("proprietario:privato", "T1")]);
    *h.topics.digest.lock().unwrap() = (200, json!({"understood": true, "applied": [{"n": "1.1", "title": "Ship", "action": "answered", "content": "Land it"}], "errors": []}).to_string());
    h.owner_says("ok").await;
    assert_eq!(h.query::<i64>("SELECT COUNT(*) FROM turns"), 0);
    assert_eq!(h.query::<String>("SELECT text FROM outbox WHERE origin = 'digest_risposta:m1'"), "✓ 1.1 Ship: Land it");
    // the reply went to the probe's server, not to a real one
    assert!(h.topics.seen.lock().unwrap().iter().any(|r| r.starts_with("POST /api/digest/reply")));
    h.done();
}

// @covers HOLD-45
#[tokio::test]
async fn a_text_the_server_does_not_read_as_a_reply_goes_on_as_a_turn() {
    let h = Harness::new("digest-not-reply", &[("proprietario:privato", "T1")]);
    h.owner_says("vai").await;
    assert_eq!(h.query::<String>("SELECT status FROM turns"), "done");
    assert_eq!(h.query::<i64>("SELECT COUNT(*) FROM outbox WHERE origin LIKE 'digest_risposta%'"), 0);
    h.done();
}
