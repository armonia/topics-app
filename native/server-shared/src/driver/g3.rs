//! Parity entry points of group g3. The ports are answered by fakes that read
//! their answers from the request; nothing here reaches a file or the network
//! except the databases the test names (opened read-only).

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use topics_gate::{Headers, Principal};
use topics_server_core::rusqlite::{Connection, OpenFlags};
use topics_server_core::Db;

use super::FakeClock;
use crate::ports::*;
use crate::server::ask_user_bridge::{AskUserBridge, AskUserBridgeOptions};
use crate::server::human_hold_events::HumanHoldEvents;
use crate::server::{agent_auth, front_channel, orgs, outbound_gate, path_containment, person_signature, principals, request_signer};
use crate::shared::*;

type Answer = Result<Value, String>;

fn s<'a>(v: &'a Value, what: &str) -> Result<&'a str, String> {
    v.as_str().ok_or_else(|| format!("driver: {what} is not a string"))
}

fn headers(v: &Value) -> Headers {
    let mut out = Headers::default();
    for (name, value) in v.as_object().into_iter().flatten() {
        out.add(name, value.as_str().unwrap_or_default());
    }
    out
}

fn pairs(v: &Value) -> Vec<(String, String)> {
    serde_json::from_value(v.clone()).unwrap_or_default()
}

fn db(path: &Value) -> Result<Connection, String> {
    Connection::open_with_flags(s(path, "db")?, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(|e| e.to_string())
}

fn block_on<T>(future: impl std::future::Future<Output = T>) -> Result<T, String> {
    let runtime = tokio::runtime::Builder::new_current_thread().enable_time().build().map_err(|e| e.to_string())?;
    Ok(runtime.block_on(future))
}

/// The fake host of the signature: every answer is in `0`.
struct Fake<'a>(&'a Value, Mutex<Vec<Value>>);

impl Fake<'_> {
    fn log(&self, entry: Value) {
        if let Ok(mut log) = self.1.lock() {
            log.push(entry);
        }
    }
}

impl RequestSignerPort for Fake<'_> {
    fn carries_agent_credential(&self, headers: &Headers) -> bool {
        ["authorization", "x-daemon-token", "x-gateway-token", "x-agent-token"]
            .iter()
            .any(|n| headers.get(n).is_some_and(|v| !relay_http::js_trim(v).is_empty()))
    }
    fn has_session_token(&self, headers: &Headers) -> bool {
        headers.get("x-topics-session-token").is_some_and(|v| !relay_http::js_trim(v).is_empty())
    }
    fn claimed_session_key(&self, _: &Headers) -> Option<String> {
        self.0["sessionKey"].as_str().map(str::to_string)
    }
    fn session_proof_valid(&self, _: &Headers, _: &str, _: &str) -> bool {
        self.0["sessionValid"].as_bool().unwrap_or(false)
    }
}

impl PersonPort for Fake<'_> {
    fn resolve_identity(&self, _: Option<&str>) -> Option<DeviceIdentity> {
        let i = self.0.get("identity").filter(|i| i.is_object())?;
        let flag = |n: &str| i[n].as_bool().unwrap_or(false);
        Some(DeviceIdentity { device: flag("device"), confined: flag("confined"), screen: flag("screen"), node: flag("node") })
    }
    fn root_anchored(&self) -> bool {
        self.0["anchored"].as_bool().unwrap_or(false)
    }
    async fn current_person_key(&self, _: &str) -> Option<String> {
        self.0["key"].as_str().map(str::to_string)
    }
    async fn write_person_key(&self, _: &str, raw: &str, replace: bool) -> Result<(), Option<String>> {
        self.log(json!(["write", raw, replace]));
        if self.0["writeFails"].as_bool().unwrap_or(false) { Err(None) } else { Ok(()) }
    }
    fn observe_person_key(&self, _: &str) {}
    fn has_passkeys(&self) -> bool {
        self.0["passkeys"].as_bool().unwrap_or(true)
    }
    fn passkey_header(&self, headers: &Headers) -> Option<String> {
        headers.get("x-topics-passkey").map(str::to_string)
    }
    /// Valid for the one payload the assertion was made over.
    fn passkey_assertion_is_valid(&self, _: &str, payload: &str, _: f64, _: f64) -> bool {
        self.0["passkeyPayload"] == payload
    }
    fn code_channel_configured(&self) -> bool {
        self.0["codeChannel"].as_bool().unwrap_or(false)
    }
    fn consume_person_key_code(&self, code: &Value) -> bool {
        code.as_str().is_some() && self.0["goodCode"] == *code
    }
    fn consume_person_key_approval(&self, _: &str, _: f64) -> bool {
        self.0["approved"].as_bool().unwrap_or(false)
    }
    fn may_announce_enroll_request(&self, _: f64) -> bool {
        true
    }
    fn announce_enroll_request(&self, fingerprint: &str) {
        self.log(json!(["announce", fingerprint]));
    }
}

/// The fake host of the outbound gate: one script per leg.
struct Gate<'a> {
    step: &'a Value,
    rows: Mutex<VecDeque<Value>>,
    trace: Trace,
    ticks: Mutex<f64>,
}

impl Gate<'_> {
    fn log(&self, entry: Value) {
        note(&self.trace, entry);
    }
}

type Trace = Arc<Mutex<Vec<Value>>>;

fn note(trace: &Trace, entry: Value) {
    if let Ok(mut trace) = trace.lock() {
        trace.push(entry);
    }
}

/// The board the gate reads: every session of a step belongs to the card
/// `step.card`; `cardThrows` is a database with no tables.
struct Board(PathBuf);

impl Board {
    fn new(step: &Value) -> Result<Self, String> {
        let path = std::env::temp_dir().join(format!("topics-gate-{}.db", std::process::id()));
        let board = Board(path);
        let _ = std::fs::remove_file(&board.0);
        let db = Connection::open(&board.0).map_err(|e| e.to_string())?;
        if step["cardThrows"].as_bool() != Some(true) {
            db.execute_batch(
                "CREATE TABLE tasks (id TEXT, project_id TEXT, assigned_topic_id TEXT, archived INTEGER);
                 CREATE TABLE terminal_sessions (id TEXT, parent_session_key TEXT);",
            )
            .map_err(|e| e.to_string())?;
            if let Some(card) = step["card"].as_str() {
                db.execute("INSERT INTO tasks VALUES (?, 'p', 'abc', 0)", [card]).map_err(|e| e.to_string())?;
                let session = step["request"]["sessionKey"].as_str().unwrap_or_default();
                db.execute("INSERT INTO terminal_sessions VALUES (?, 'topic:abc')", [session]).map_err(|e| e.to_string())?;
            }
        }
        Ok(board)
    }
}

impl Drop for Board {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// What the person, or time, does to the question the leg is waiting on, as
/// `step.wait` scripts it.
fn answer_ask(asks: &AskUserBridge, clock: &FakeClock, session: &str, step: &Value) {
    let w = &step["wait"];
    let message = w["message"].as_str().unwrap_or_default();
    match w["code"].as_str() {
        Some("timeout") => {
            clock.advance(step["request"]["legMs"].as_i64().unwrap_or(0));
            asks.run_due();
        }
        Some("superseded") => asks.wait_for_answer(session, AskUserBridgeOptions::default(), |_| {}),
        Some(_) => asks.cancel_ask(session, Some(message.trim_start_matches("ask_user_question: "))),
        None => {
            let answers = w.get("answers").cloned().unwrap_or_else(|| json!({}));
            asks.deliver_answer(session, answers, AskUserBridgeOptions::default());
        }
    }
}

/// One leg over the real rendez-vous; the trace records what reached it.
async fn outbound_leg(gate: &Gate<'_>, request: &outbound_gate::ConfirmRequest) -> Result<Result<outbound_gate::ConfirmOutcome, String>, String> {
    let board = Board::new(gate.step)?;
    let db = Db::new(Some(board.0.clone()), []);
    let clock = Arc::new(FakeClock::default());
    let events = Arc::new(HumanHoldEvents::new(clock.clone()));
    let trace = gate.trace.clone();
    events.on_human_hold_change(move |change| {
        if change.phase == "held" {
            note(&trace, json!(["begin"]));
        }
    });
    let asks = AskUserBridge::new(clock.clone(), events);
    let session = request.session_key.as_str();

    // A poll an earlier leg left behind: a cancel reaches it, a new wait
    // supersedes it.
    let superseded = Arc::new(AtomicBool::new(false));
    let (seen, trace) = (superseded.clone(), gate.trace.clone());
    asks.wait_for_answer(session, AskUserBridgeOptions::default(), move |settled| match settled {
        Err(e) if e.code == "superseded" => seen.store(true, Ordering::SeqCst),
        Err(e) if e.code == "cancelled" => note(&trace, json!(["cancel", e.message.trim_start_matches("ask_user_question: ")])),
        _ => {}
    });

    let mut leg = std::pin::pin!(outbound_gate::confirm_outbound(gate, &asks, &db, request));
    let mut answered = false;
    loop {
        tokio::select! {
            biased;
            outcome = &mut leg => return Ok(outcome),
            () = tokio::task::yield_now() => {
                if !answered && superseded.load(Ordering::SeqCst) {
                    answered = true;
                    let identity = asks.open_ask_identity(session).unwrap_or_default();
                    note(&gate.trace, json!(["wait", identity.tool_call_id]));
                    answer_ask(&asks, &clock, session, gate.step);
                }
            }
        }
    }
}

impl OutboundGatePort for Gate<'_> {
    fn route_ask_to_task_thread(&self, _: &str, question: &Value) -> Result<Option<RoutedAsk>, String> {
        self.log(json!(["route", question]));
        if self.step["routeThrows"].as_bool() == Some(true) {
            return Err("thread".into());
        }
        let r = &self.step["routed"];
        Ok(r.is_object().then(|| RoutedAsk {
            shown: r["shown"].as_bool().unwrap_or(false),
            ask_id: r["askId"].as_str().map(str::to_string),
            created: r["created"].as_bool().unwrap_or(false),
            busy: r["busy"].is_object(),
        }))
    }
    fn close_routed_ask(&self, ask_id: &str, line: &str) {
        self.log(json!(["close", ask_id, line]));
    }
    fn last_tool_row(&self, _: &str, _: &str) -> Result<Option<outbound_gate::ToolRowColumns>, String> {
        let row = match self.rows.lock() {
            Ok(mut rows) if rows.len() > 1 => rows.pop_front(),
            Ok(rows) => rows.front().cloned(),
            Err(_) => None,
        };
        Ok(row.and_then(|r| serde_json::from_value(r).ok()))
    }
    fn paint(&self, _: &str, tool_call_id: &str, schema: &Value, row_id: Option<&str>) -> Result<(), String> {
        self.log(json!(["paint", tool_call_id, schema, row_id]));
        if self.step["paintThrows"].as_bool() == Some(true) {
            return Err("paint failed".into());
        }
        Ok(())
    }
    fn unattended(&self, _: &str) -> bool {
        self.step["unattended"].as_bool().unwrap_or(false)
    }
    fn now(&self) -> f64 {
        self.step["now"].as_f64().unwrap_or(0.0)
    }
    fn clock(&self) -> f64 {
        self.ticks.lock().map(|t| *t).unwrap_or(0.0)
    }
    async fn sleep(&self, ms: u64) {
        if let Ok(mut ticks) = self.ticks.lock() {
            *ticks += ms as f64;
        }
    }
}

/// The legs of one scenario, in order, sharing the holds. A leg's `request.hold`
/// written `"@n"` is the token leg `n` was given.
fn outbound_scenario(steps: &[Value]) -> Answer {
    outbound_gate::reset_outbound_holds();
    let mut tokens: Vec<String> = Vec::new();
    let mut out = Vec::new();
    for step in steps {
        if let Some(session) = step["holdOf"].as_str() {
            out.push(json!(outbound_gate::outbound_hold_of_session(session, step["now"].as_f64().unwrap_or(0.0))));
            tokens.push(String::new());
            continue;
        }
        let mut request: outbound_gate::ConfirmRequest = serde_json::from_value(step["request"].clone()).map_err(|e| e.to_string())?;
        if let Some(n) = request.hold.as_deref().and_then(|h| h.strip_prefix('@')).and_then(|n| n.parse::<usize>().ok()) {
            request.hold = tokens.get(n).cloned();
        }
        let gate = Gate {
            step,
            rows: Mutex::new(step["rows"].as_array().cloned().unwrap_or_default().into()),
            trace: Trace::default(),
            ticks: Mutex::new(0.0),
        };
        let outcome = block_on(outbound_leg(&gate, &request))??;
        let mut answer = match outcome {
            Ok(o) => serde_json::to_value(o).map_err(|e| e.to_string())?,
            Err(e) => json!({ "threw": e }),
        };
        let token = answer["hold"].as_str().unwrap_or_default().to_string();
        if !token.is_empty() {
            answer["hold"] = json!("TOKEN");
        }
        tokens.push(token);
        let trace = gate.trace.lock().map(|t| t.clone()).unwrap_or_default();
        out.push(json!({ "outcome": answer, "trace": trace }));
    }
    Ok(Value::Array(out))
}

/// `(principals list, confined, person, rev)` in Bun's shape.
fn principals_value(p: principals::Principals) -> Value {
    let list: Vec<Value> = p.list.iter().map(|Principal { kind, id }| json!({ "kind": kind.as_str(), "id": id })).collect();
    json!({ "list": list, "personId": p.person_id, "confined": p.confined, "rev": p.rev })
}

fn opt<T: serde::Serialize>(v: Option<T>) -> Answer {
    serde_json::to_value(v).map_err(|e| e.to_string())
}

pub fn call(name: &str, a: &[Value]) -> Option<Answer> {
    if !name.split('.').next().is_some_and(|m| MODULES.contains(&m)) {
        return None;
    }
    let arg = |i: usize| a.get(i).cloned().unwrap_or(Value::Null);
    Some(run(name, a, &arg))
}

const MODULES: [&str; 24] = [
    "agent_auth", "front_channel", "orgs", "outbound_gate", "path_containment", "person_signature", "principals",
    "request_signer", "ask_class", "ask_images", "auth_codes", "browser_ws_chunks", "channel_origin",
    "gate_slowdown", "hub_live", "licenza_motivi", "person_copy", "presence_phrase", "relay_crypto", "relay_http",
    "relay_identita", "relay_ws", "base64", "lists",
];

fn run(name: &str, a: &[Value], arg: &dyn Fn(usize) -> Value) -> Answer {
    let text = |i: usize| -> Result<String, String> { Ok(s(&arg(i), "argument")?.to_string()) };
    let number = |i: usize| arg(i).as_f64().unwrap_or(f64::NAN);
    let flag = |i: usize| arg(i).as_bool().unwrap_or(false);
    let platform = |v: Value| if v == "win32" { path_containment::Platform::Win32 } else { path_containment::Platform::Posix };
    Ok(match name {
        "base64.node" => json!(relay_crypto::node_base64(&text(0)?)),
        "base64.atob" => relay_crypto::atob(&text(0)?).map_or(Value::Null, |b| json!(b)),
        "base64.number" => json!(topics_server_core::js::number(relay_http::js_number(&text(0)?))),
        "lists.all" => json!({
            "auth": auth_codes::CODICI_AUTH.to_vec(), "licence": licenza_motivi::MOTIVI_LICENZA, "hub": hub_live::HUB_LIVE_TOPICS,
            "classes": ask_class::ASK_CLASSES, "schema": ask_class::human_ask_class_schema(), "roles": orgs::ORG_ROLES,
        }),
        "auth_codes.isCodiceAuth" => json!(arg(0).as_str().is_some_and(auth_codes::is_codice_auth)),

        "relay_crypto.aB64u" => json!(relay_crypto::a_b64u(&serde_json::from_value::<Vec<u8>>(arg(0)).map_err(|e| e.to_string())?)),
        "relay_crypto.daB64u" => relay_crypto::da_b64u(&text(0)?).map_or(Err("throws".to_string()), |b| Ok(json!(b)))?,
        "relay_crypto.nuovaChiave" => opt(relay_crypto::nuova_chiave())?,
        "relay_crypto.sigilla" => json!(relay_crypto::sigilla(&text(0)?, &text(1)?).ok_or("throws")?),
        "relay_crypto.apri" => opt(relay_crypto::apri(&text(0)?, &text(1)?))?,
        "relay_crypto.componiLink" => json!(relay_crypto::componi_link(&text(0)?, &text(1)?, &text(2)?, &text(3)?).ok_or("throws")?),

        "relay_http.intestazioniRichiesta" => json!(relay_http::intestazioni_richiesta(&pairs(&arg(0)))),
        "relay_http.intestazioniRisposta" => json!(relay_http::intestazioni_risposta(&pairs(&arg(0)))),
        "relay_http.ipAccettabile" => json!(arg(0).as_str().is_some_and(relay_http::ip_accettabile)),
        "relay_http.risolviUrlLocale" => opt(relay_http::risolvi_url_locale(number(0), &text(1)?, flag(2)).map(|u| u.to_string()))?,
        "relay_http.leggiTestaRichiesta" => opt(arg(0).as_str().and_then(relay_http::leggi_testa_richiesta).map(|t| t.to_value()))?,
        "relay_http.leggiTestaRisposta" => opt(arg(0).as_str().and_then(relay_http::leggi_testa_risposta).map(|t| t.to_value()))?,
        "relay_http.scriviTesta" => json!(relay_http::scrivi_testa(&arg(0))),

        "relay_ws.leggiTestaWs" => opt(arg(0).as_str().and_then(relay_ws::leggi_testa_ws).map(|t| t.to_value()))?,
        "relay_ws.leggiTestaWsAperto" => opt(arg(0).as_str().and_then(relay_ws::leggi_testa_ws_aperto).map(|t| t.to_value()))?,
        "relay_ws.leggiTestaWsChiuso" => opt(arg(0).as_str().and_then(relay_ws::leggi_testa_ws_chiuso).map(|t| json!({ "w": t.w })))?,
        "relay_ws.leggiChiusuraWs" => {
            let close = match arg(0) {
                Value::String(t) => relay_ws::leggi_chiusura_ws(&t),
                Value::Array(bytes) => relay_ws::leggi_chiusura_ws_bytes(&serde_json::from_value::<Vec<u8>>(Value::Array(bytes)).map_err(|e| e.to_string())?),
                _ => None,
            };
            opt(close.map(|c| json!({ "c": c.c, "r": c.r })))?
        }
        "relay_ws.scriviTestaWs" => json!(relay_ws::scrivi_testa_ws(&arg(0))),
        "relay_ws.scriviChiusuraWs" => json!(relay_ws::scrivi_chiusura_ws(&relay_ws::ChiusuraWs { c: number(0) as u16, r: text(1)? })),
        "relay_ws.intestazioniUpgrade" => json!(relay_ws::intestazioni_upgrade(&pairs(&arg(0)))),
        "relay_ws.codiceInviabile" => json!(relay_ws::codice_inviabile(number(0))),

        "relay_identita.createRelayIdentity" => {
            let (relay_id, segreto) = relay_identita::create_relay_identity().ok_or("throws")?;
            json!({ "relayId": relay_id, "segreto": segreto })
        }
        "relay_identita.verifyHostProof" => json!(arg(0).as_str().is_some_and(|p| relay_identita::verify_host_proof(p, arg(1).as_str().unwrap_or_default(), number(2)))),
        "relay_identita.hostProofPayload" => json!(String::from_utf8_lossy(&relay_identita::host_proof_payload(&text(0)?, number(1)))),

        "ask_class.parseAskClass" => opt(ask_class::parse_ask_class(&arg(0)))?,
        "ask_class.askClassNeedsPerson" => opt(ask_class::ask_class_needs_person(&text(0)?))?,
        "ask_class.parseReservedAskClasses" => json!(ask_class::parse_reserved_ask_classes(&arg(0))),
        "ask_class.askClassRefusal" => {
            let reserved = ask_class::parse_reserved_ask_classes(&arg(2));
            opt(ask_class::ask_class_refusal(&arg(0), &arg(1), &reserved))?
        }
        "ask_class.restartAskRefusal" => opt(ask_class::restart_ask_refusal(&arg(0)))?,

        "ask_images.askImagePath" => json!(ask_images::ask_image_path(&text(0)?)?),
        "ask_images.cleanImageRef" => opt(ask_images::clean_image_ref(&arg(0)))?,
        "ask_images.cleanImageRefs" => json!(ask_images::clean_image_refs(&arg(0))),
        "ask_images.questionImageRefs" => json!(ask_images::question_image_refs(arg(0).as_array().map(Vec::as_slice).unwrap_or_default())),
        "ask_images.talksAboutPictures" => json!(ask_images::talks_about_pictures(arg(0).as_array().map(Vec::as_slice).unwrap_or_default())),

        "browser_ws_chunks.chunkText" => json!(browser_ws_chunks::chunk_text(&text(0)?, &text(1)?)),
        "browser_ws_chunks.hostEventFrames" => json!(browser_ws_chunks::host_event_frames(&arg(0), &text(1)?)),
        "browser_ws_chunks.assemble" => {
            let mut assembler = browser_ws_chunks::BrowserWsChunkAssembler::default();
            json!(a.first().and_then(Value::as_array).into_iter().flatten().map(|c| assembler.add(c)).collect::<Vec<_>>())
        }

        "channel_origin.channelKindOfIcon" => opt(channel_origin::channel_kind_of_icon(arg(0).as_str()))?,
        "gate_slowdown.clampSlowdown" => json!(gate_slowdown::clamp_slowdown(number(0))),
        "gate_slowdown.gateSlowdownLine" => json!(gate_slowdown::gate_slowdown_line(number(0), &text(1)?)),
        "gate_slowdown.parseGateSlowdown" => opt(gate_slowdown::parse_gate_slowdown(&text(0)?))?,

        "person_copy.note" => person_note(&text(0)?, &arg(1))?,

        "presence_phrase.presenceLines" => {
            let counts: presence_phrase::PresenceCounts = serde_json::from_value(arg(0)).map_err(|e| e.to_string())?;
            json!({ "lines": presence_phrase::presence_lines(&counts, &text(1)?), "summary": presence_phrase::presence_summary(&counts, &text(1)?) })
        }

        "path_containment.isInsideDir" => json!(path_containment::is_inside_dir(&text(0)?, &text(1)?, platform(arg(2)))),
        "path_containment.anyInsideDir" => {
            let paths: Vec<String> = serde_json::from_value(arg(0)).map_err(|e| e.to_string())?;
            json!(path_containment::any_inside_dir(&paths, &text(1)?, platform(arg(2))))
        }

        "agent_auth.agentAuthOk" => {
            json!(agent_auth::agent_auth_ok(&headers(&arg(0)), &text(1)?))
        }

        "principals.resolvePrincipals" => principals_value(principals::resolve_principals(&db(&arg(0))?, &text(1)?)?),
        "principals.principalsRev" => json!(principals::principals_rev(&db(&arg(0))?)),
        "orgs.all" => {
            let db = db(&arg(0))?;
            let (org, person, device) = (text(1)?, arg(2), arg(3));
            let person = person.as_str();
            json!({
                "installation": orgs::installation_org_id(&db), "alive": orgs::org_alive(&db, &org),
                "members": orgs::live_member_count(&db, &org), "role": orgs::org_role(&db, &org, person),
                "admin": orgs::can_administer_org(&db, &org, person), "owners": orgs::live_owner_count(&db, &org),
                "acting": orgs::acting_person_id(&db, device.as_str()),
            })
        }

        "outbound_gate.findWaitingToolRow" => {
            let row: Option<outbound_gate::ToolRowColumns> = serde_json::from_value(arg(0)).map_err(|e| e.to_string())?;
            opt(outbound_gate::find_waiting_tool_row(row.as_ref(), &text(1)?))?
        }
        "outbound_gate.isConfirmReply" => json!(outbound_gate::is_confirm_reply(&arg(0))),
        "outbound_gate.answersConfirm" => json!(outbound_gate::answers_confirm(&arg(0))),
        "outbound_gate.isOutboundConfirmationTool" => json!(outbound_gate::is_outbound_confirmation_tool(&arg(0))),
        "outbound_gate.scenario" => outbound_scenario(a.first().and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default())?,

        "request_signer.resolveRequestSigner" => {
            let (world, database) = (arg(1), arg(2));
            let database = database.as_str().map(|_| db(&database)).transpose()?;
            let signer = request_signer::resolve_request_signer(&headers(&arg(0)), database.as_ref(), "", &Fake(&world, Mutex::default()));
            json!({ "kind": signer.kind(), "author": signer.author() })
        }

        "person_signature.verify" => person_verify(&arg(0))?,
        "person_signature.enroll" => {
            let world = arg(0);
            let fake = Fake(&world, Mutex::default());
            let outcome = block_on(person_signature::enroll_person_key("", &world["publicKey"], &world["replaceSignature"], &world["code"], world["now"].as_f64().unwrap_or(0.0), &fake))?;
            let status = block_on(person_signature::person_key_status("", &fake))?;
            json!({ "outcome": outcome.to_value(), "status": status, "log": fake.1.into_inner().unwrap_or_default() })
        }
        "person_signature.personOnlyBody" => person_signature::person_only_body(&text(0)?, arg(1).as_str()),

        "front_channel.scenario" => front_scenario(&arg(0))?,
        _ => return Err(format!("unknown function {name}")),
    })
}

/// Several requests against one process memory of nonces and one verdict each.
fn person_verify(world: &Value) -> Answer {
    let database = world["db"].as_str().map(|_| db(&world["db"])).transpose()?;
    let fake = Fake(world, Mutex::default());
    let request = person_signature::PersonRequest::new(
        world["method"].as_str().unwrap_or("GET"),
        world["url"].as_str().unwrap_or_default(),
        headers(&world["headers"]),
        world["body"].as_str().map(|b| b.as_bytes().to_vec()),
        world["internal"].as_bool().unwrap_or(false),
    );
    let ctx = person_signature::PersonContext {
        db: database.as_ref(),
        home: "",
        now: world["now"].as_f64().unwrap_or(0.0),
        require_signature: world["require"].as_str(),
    };
    let verdict = block_on(person_signature::is_verified_person(&request, &ctx, &fake))?;
    let again = block_on(person_signature::is_verified_person(&request, &ctx, &fake))?;
    let by_interface = person_signature::is_person_by_interface(&request.headers, database.as_ref(), "", &fake);
    Ok(json!([verdict, again, by_interface]))
}

fn front_scenario(world: &Value) -> Answer {
    let mut env: crate::api::Env = serde_json::from_value(world["env"].clone()).unwrap_or_default();
    let mut channel = front_channel::FrontChannel::from_env(&mut env);
    let mut secret = String::new();
    let mut stale = String::new();
    let mut out = vec![json!({ "port": channel.front_public_port().map(|p| json!(p)), "left": env })];
    for step in world["steps"].as_array().into_iter().flatten() {
        match step["do"].as_str().unwrap_or_default() {
            "open" => {
                stale = secret;
                secret = channel.open_channel().ok_or("throws")?;
            }
            "close" => channel.close_channel(),
            _ => {
                let list: Vec<(String, String)> = pairs(&step["headers"])
                    .into_iter()
                    .map(|(n, v)| (n, v.replace("$SECRET", &secret).replace("$STALE", &stale)))
                    .collect();
                let mut headers = front_channel::WireHeaders::new(list.iter().map(|(n, v)| (n.as_str(), v.as_str())));
                let url = step["url"].as_str().unwrap_or_default();
                let method = step["method"].as_str().unwrap_or("GET");
                let body = step["body"].as_str().unwrap_or_default();
                let publish = channel.answer_front_publish(method, &headers, url, body.as_bytes());
                let gate = channel.answers_front_gate(&headers, url);
                let ping = channel.answer_front_ping(&headers, url, 7).is_some();
                let adopted = channel.adopt_front_caller(&mut headers);
                let left: Vec<bool> = ["x-topics-front", "x-topics-front-peer", "x-topics-front-gate"].iter().map(|n| headers.get(n).is_some()).collect();
                out.push(json!({
                    "publish": publish.map(|(status, frame)| json!([status, frame])), "gate": gate, "ping": ping,
                    "peer": adopted.peer_address(Some("127.0.0.1")), "tunnel": adopted.via_tunnel,
                    "scheme": adopted.public_url(url).map(|u| u.scheme().to_string()),
                    "verdict": adopted.verdict, "left": left,
                }));
            }
        }
    }
    Ok(Value::Array(out))
}

fn person_note(which: &str, v: &Value) -> Answer {
    use person_copy as p;
    let text = |i: usize| v[i].as_str().unwrap_or_default();
    let number = |i: usize| v[i].as_f64().unwrap_or(f64::NAN);
    let flag = |i: usize| v[i].as_bool().unwrap_or(false);
    Ok(json!(match which {
        "humanTextViolations" => return Ok(json!(p::human_text_violations(text(0)))),
        "duplicatePreviewNote" => p::duplicate_preview_note(text(0)),
        "runsOnNodeNote" => p::runs_on_node_note(text(0)),
        "nodeKeepsOldCopyNote" => p::node_keeps_old_copy_note(text(0)),
        "branchFromNodeNote" => p::branch_from_node_note(text(0), flag(1), v[2].as_str()),
        "noBranchRequeueNote" => p::no_branch_requeue_note(text(0), v[1].as_str()),
        "ciNoVerdictNote" => p::ci_no_verdict_note(),
        "ciNoVerdictLandNote" => p::ci_no_verdict_land_note(),
        "alreadyOnMainNote" => p::already_on_main_note(),
        "realignedMeasuredNote" => p::realigned_measured_note(flag(0)),
        "staleChecksNote" => p::stale_checks_note(flag(0)),
        "autoLandedNote" => p::auto_landed_note(),
        "addedAfterDeliveryNote" => p::added_after_delivery_note(number(0)),
        "deliveryNotOnBranchNote" => p::delivery_not_on_branch_note(),
        "sessionChangedNote" => p::session_changed_note(),
        "checksSummaryGreen" => {
            let skipped: Vec<p::Skipped> = v[0]
                .as_array()
                .into_iter()
                .flatten()
                .map(|s| match s.as_str() {
                    Some(name) => p::Skipped::Name(name),
                    None => p::Skipped::Why { name: s["name"].as_str().unwrap_or_default(), why: s["why"].as_str().unwrap_or_default() },
                })
                .collect();
            p::checks_summary_green(&skipped)
        }
        "nodeBaseMissingReason" => p::node_base_missing_reason(),
        "nodeBranchCreateFailedReason" => p::node_branch_create_failed_reason(),
        "waitNote" => p::wait_note(v[0].as_str(), number(1), number(2)),
        "waitedOutNote" => p::waited_out_note(number(0), number(1), v[2].as_str()),
        other => return Err(format!("unknown note {other}")),
    }))
}
