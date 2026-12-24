//! Runs the library on inputs read from stdin, one JSON command per line, one
//! JSON answer per line: the Rust side of `parity.test.ts`. Not a server, and
//! nothing here reaches the network or plays a sound.

use serde_json::{json, Map, Value};
use std::collections::VecDeque;
use std::io::{BufRead, Write};
use std::path::PathBuf;
use topics_server_voice_call as vc;
use vc::gemini::{Cmd, GeminiEvent, Usage, VoiceOptions};
use vc::prompts::{Direction, LastThought, VoicePersona};
use vc::session::SessionOptions;

fn s(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_string()
}
fn f(v: &Value) -> f64 {
    v.as_f64().unwrap_or(0.0)
}
fn b(v: &Value) -> bool {
    v.as_bool().unwrap_or(false)
}
fn strings(v: &Value) -> Vec<String> {
    v.as_array().map(|a| a.iter().map(s).collect()).unwrap_or_default()
}
fn bytes(v: &Value) -> Vec<u8> {
    vc::gemini::decode_base64_lenient(v.as_str().unwrap_or_default())
}
/// base64, or `{"z": n}` for n samples of silence (most of a call).
fn pcm(v: &Value) -> Vec<i16> {
    match v["z"].as_u64() {
        Some(n) => vec![0; n as usize],
        None => vc::pcm::i16_from_le(&bytes(v)),
    }
}
fn b64(data: &[u8]) -> Value {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(data).into()
}
fn samples(p: &[i16]) -> Value {
    b64(&vc::pcm::i16_to_le(p))
}
/// Length and FNV-1a of some audio: enough to compare it without copying it around.
fn hash_bytes(data: &[u8]) -> String {
    let h = data.iter().fold(0x811c_9dc5u32, |h, b| (h ^ u32::from(*b)).wrapping_mul(0x0100_0193));
    format!("{}:{h:08x}", data.len())
}
fn hash(p: &[i16]) -> String {
    hash_bytes(&vc::pcm::i16_to_le(p))
}

fn persona(v: &Value) -> VoicePersona {
    VoicePersona { name: s(&v["name"]), assistant: s(&v["assistant"]), org: s(&v["org"]), channel: s(&v["channel"]), agent_label: s(&v["agentLabel"]) }
}
fn direction(v: &Value) -> Direction {
    match v["kind"].as_str() {
        Some("outgoing") => Direction::Outgoing { reason: s(&v["reason"]) },
        Some("on_behalf") => Direction::OnBehalf { callee: s(&v["callee"]), message: s(&v["message"]), callback: b(&v["callback"]) },
        _ => Direction::Incoming,
    }
}
fn voice_options(v: &Value) -> VoiceOptions {
    VoiceOptions { voice: s(&v["voice"]), vocabulary: strings(&v["vocabulary"]), thinking_level: s(&v["thinkingLevel"]) }
}
fn usage(v: &Value) -> Usage {
    Usage { in_audio: f(&v["inAudio"]), in_text: f(&v["inText"]), out_audio: f(&v["outAudio"]), out_text: f(&v["outText"]) }
}
fn event(v: &Value) -> GeminiEvent {
    match v["type"].as_str().unwrap_or_default() {
        "ready" => GeminiEvent::Ready { resumed: b(&v["resumed"]) },
        "audio" => GeminiEvent::Audio(pcm(&v["pcm"])),
        "interrupted" => GeminiEvent::Interrupted,
        "generationDone" => GeminiEvent::GenerationDone,
        "turnComplete" => GeminiEvent::TurnComplete,
        "toolCall" => GeminiEvent::ToolCall { id: s(&v["id"]), name: s(&v["name"]), args: v["args"].as_object().cloned().unwrap_or_default() },
        "heard" => GeminiEvent::Heard(s(&v["text"])),
        "said" => GeminiEvent::Said(s(&v["text"])),
        "usage" => GeminiEvent::Usage(usage(&v["usage"])),
        _ => GeminiEvent::Gone { why: s(&v["why"]) },
    }
}
fn event_json(e: &GeminiEvent) -> Value {
    match e {
        GeminiEvent::Audio(p) => json!({ "type": "audio", "pcm": samples(p) }),
        other => other.to_json(),
    }
}
fn cmd_json(c: &Cmd) -> Value {
    match c {
        Cmd::Audio(p) => json!({ "type": "audio", "pcm": hash(p) }),
        Cmd::StreamEnd => json!({ "type": "streamEnd" }),
        Cmd::Text(t) => json!({ "type": "text", "text": t }),
        Cmd::Note(t) => json!({ "type": "note", "text": t }),
        Cmd::ToolResponse { id, name, result } => json!({ "type": "toolResponse", "id": id, "name": name, "result": result }),
    }
}
fn line_name(l: vc::Line) -> &'static str {
    match l {
        vc::Line::Main => "main",
        vc::Line::Mouth => "mouth",
    }
}
fn open_json(line: vc::Line, o: &SessionOptions) -> Value {
    json!({ "out": "open", "line": line_name(line), "key": o.key, "model": o.model, "system": o.system, "tools": o.tools,
        "voice": o.voice.voice, "vocabulary": o.voice.vocabulary, "thinkingLevel": o.voice.thinking_level, "speaksWhileThinking": o.speaks_while_thinking })
}

// ─── a recorded call ──────────────────────────────────────────────────────

#[derive(Default)]
struct Tape {
    t: f64,
    out: Vec<Value>,
    peer: VecDeque<bool>,
    backlogged: Option<VecDeque<bool>>,
}

impl vc::CallPort for Tape {
    fn now(&self) -> f64 {
        self.t
    }
    fn open(&mut self, line: vc::Line, o: SessionOptions) {
        self.out.push(open_json(line, &o));
    }
    fn send(&mut self, line: vc::Line, cmd: Cmd) {
        self.out.push(json!({ "out": "send", "line": line_name(line), "cmd": cmd_json(&cmd) }));
    }
    fn close(&mut self, line: vc::Line) {
        self.out.push(json!({ "out": "close", "line": line_name(line) }));
    }
    fn whisper(&mut self, job: u64, p: Vec<i16>) {
        self.out.push(json!({ "out": "whisper", "job": job, "pcm": hash(&p) }));
    }
    fn quick(&mut self, job: u64, system: String, user: String) {
        self.out.push(json!({ "out": "quick", "job": job, "system": system, "user": user }));
    }
    fn think(&mut self, job: u64, system: String, user: String) {
        self.out.push(json!({ "out": "think", "job": job, "system": system, "user": user }));
    }
    fn handoff(&mut self, job: u64, task: String) {
        self.out.push(json!({ "out": "handoff", "job": job, "task": task }));
    }
    fn to_peer(&mut self, chunk: &[i16]) -> bool {
        let ok = self.peer.pop_front().unwrap_or(true);
        self.out.push(json!({ "out": "peer", "pcm": hash(chunk), "ok": ok }));
        ok
    }
    fn backlogged(&mut self) -> bool {
        let Some(queue) = self.backlogged.as_mut() else { return false };
        let v = queue.pop_front().unwrap_or(false);
        self.out.push(json!({ "out": "backlogged", "v": v }));
        v
    }
    fn log(&mut self, event: &str, data: Value) {
        self.out.push(json!({ "out": "log", "event": event, "data": data }));
    }
}

fn call_spec(v: &Value, record: Option<String>) -> vc::CallSpec {
    vc::CallSpec {
        id: s(&v["id"]),
        persona: persona(&v["persona"]),
        direction: direction(&v["direction"]),
        record,
        group: b(&v["group"]),
        speed: f(&v["speed"]),
        fillers: v["fillers"].as_array().map(|a| a.iter().map(pcm).collect()).unwrap_or_default(),
        previous: v["previous"].as_object().map(|p| vc::memory::PreviousCall {
            lines: strings(&p["lines"]),
            dropped: b(&p["dropped"]),
            ago_min: f(&p["agoMin"]),
        }),
    }
}

fn call_config(v: &Value) -> vc::CallConfig {
    vc::CallConfig {
        key: s(&v["key"]),
        model: s(&v["model"]),
        voice: voice_options(v),
        speaks_while_thinking: b(&v["speaksWhileThinking"]),
        whisper: b(&v["whisper"]),
        quick: b(&v["quick"]),
        think: b(&v["think"]),
        spoken_now: s(&v["spokenNow"]),
        debug: b(&v["debug"]),
    }
}

fn whisper_result(v: &Value) -> vc::whisper::WhisperResult {
    if b(&v["ok"]) {
        vc::whisper::WhisperResult::Words(v["text"].as_str().map(str::to_string))
    } else {
        vc::whisper::WhisperResult::Failed
    }
}

fn think_result(v: &Value) -> Result<vc::brain::Thought, String> {
    if b(&v["ok"]) {
        let t = &v["thought"];
        Ok(vc::brain::Thought { say: s(&t["say"]), task: s(&t["task"]), close: b(&t["close"]) })
    } else {
        Err(s(&v["error"]))
    }
}

/// An input the call itself takes, whoever hosts it.
fn call_input<P: vc::CallPort>(call: &mut vc::Call<P>, i: &Value) {
    match i["op"].as_str().unwrap_or_default() {
        "tick" => call.tick(),
        "gemini" => call.on_gemini(event(&i["event"])),
        "mouth" => call.on_mouth(event(&i["event"])),
        "reinjected" => {
            call.run_reinjected();
        }
        "whisper_done" => call.whisper_done(i["job"].as_u64().unwrap_or(0), whisper_result(&i["result"])),
        "quick_done" => call.quick_done(i["job"].as_u64().unwrap_or(0), i["line"].as_str().map(str::to_string)),
        "think_done" => call.think_done(i["job"].as_u64().unwrap_or(0), think_result(&i["result"])),
        "epilogue_timeout" => call.epilogue_timeout(),
        "peer" => call.peer_audio(&pcm(&i["pcm"])),
        "answered" => call.answered(),
        "reply" => call.reply(&s(&i["text"])),
        "progress" => call.progress(&strings(&i["steps"])),
        "endedByPeer" => call.ended_by_peer(&s(&i["why"])),
        "shutdown" => call.shutdown(),
        "handoff_done" => {
            let result = if b(&i["ok"]) { Ok(()) } else { Err(s(&i["error"])) };
            call.handoff_done(i["job"].as_u64().unwrap_or(0), result);
        }
        _ => {}
    }
}

fn outcome_json(o: &vc::CallOutcome) -> Value {
    let recorded = o.recording.as_ref().and_then(|p| std::fs::read(p).ok()).map(|d| hash_bytes(&d));
    json!({ "reason": o.reason, "ours": o.ours, "answered": o.answered, "talkS": vc::js::num(o.talk_s), "turns": o.turns,
        "handoffs": o.handoffs, "usage": o.usage.to_json(), "report": o.report, "heard": o.heard, "recording": recorded, "speed": vc::js::num(o.speed) })
}

fn replay_call(tape: &Value, scratch: &str) -> Value {
    let entries = tape["entries"].as_array().cloned().unwrap_or_default();
    let answers = |kind: &str, field: &str| -> VecDeque<bool> { entries.iter().filter(|e| e["out"] == kind).map(|e| b(&e[field])).collect() };
    let port = Tape {
        t: f(&tape["t"]),
        out: Vec::new(),
        peer: answers("peer", "ok"),
        backlogged: b(&tape["hasBacklogged"]).then(|| answers("backlogged", "v")),
    };
    let record = tape["spec"]["record"].as_str().map(|_| {
        if b(&tape["recordFails"]) {
            let blocked = format!("{scratch}/blocked");
            let _ = std::fs::write(&blocked, "");
            format!("{blocked}/call.wav")
        } else {
            format!("{scratch}/call.wav")
        }
    });
    let mut call = vc::Call::new(call_spec(&tape["spec"], record), call_config(&tape["cfg"]), port);
    let mut out = std::mem::take(&mut call.port_mut().out);
    for e in &entries {
        let Some(op) = e["in"].as_object() else { continue };
        let input = Value::Object(op.clone());
        out.push(json!({ "in": input }));
        call.port_mut().t = f(&input["t"]);
        if input["op"] == "memory" {
            let (lines, dropped) = call.memory();
            out.push(json!({ "out": "memory", "lines": lines, "dropped": dropped }));
        } else {
            call_input(&mut call, &input);
        }
        out.append(&mut call.port_mut().out);
    }
    json!({ "entries": out, "outcome": call.outcome().map(outcome_json) })
}

// ─── a recorded bridge session ────────────────────────────────────────────

struct Host {
    tape: Tape,
    wall: f64,
    call_id: String,
    buffered: VecDeque<usize>,
    fillers: Vec<Vec<i16>>,
    previous: Option<vc::memory::PreviousCall>,
    compress: Option<String>,
}

impl vc::bridge::BridgeHost for Host {
    fn now(&self) -> f64 {
        self.tape.t
    }
    fn wall_ms(&self) -> f64 {
        self.wall
    }
    fn new_id(&mut self) -> String {
        self.call_id.clone()
    }
    fn send_text(&mut self, text: String) {
        let m: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        self.tape.out.push(json!({ "out": "text", "m": m }));
    }
    fn send_binary(&mut self, bytes: Vec<u8>) -> bool {
        self.tape.out.push(json!({ "out": "binary", "pcm": hash_bytes(&bytes) }));
        true
    }
    fn close_socket(&mut self, code: u16, reason: &str) {
        self.tape.out.push(json!({ "out": "socket_close", "code": code, "reason": reason }));
    }
    fn buffered_amount(&self) -> usize {
        self.buffered.front().copied().unwrap_or(0)
    }
    fn open_line(&mut self, line: vc::Line, o: SessionOptions) {
        self.tape.out.push(open_json(line, &o));
    }
    fn line_send(&mut self, line: vc::Line, cmd: Cmd) {
        vc::CallPort::send(&mut self.tape, line, cmd);
    }
    fn line_close(&mut self, line: vc::Line) {
        vc::CallPort::close(&mut self.tape, line);
    }
    fn whisper(&mut self, job: u64, p: Vec<i16>) {
        vc::CallPort::whisper(&mut self.tape, job, p);
    }
    fn quick(&mut self, job: u64, system: String, user: String) {
        vc::CallPort::quick(&mut self.tape, job, system, user);
    }
    fn think(&mut self, job: u64, system: String, user: String) {
        vc::CallPort::think(&mut self.tape, job, system, user);
    }
    fn arm_handoff_timer(&mut self, _id: &str, _ms: u64) {}
    fn compress(&mut self, wav: String) {
        self.compress = Some(wav);
    }
    fn note(&mut self, line: &str) {
        self.tape.out.push(json!({ "out": "note", "line": line }));
    }
    fn fillers(&mut self, _: &vc::config::VoiceSettings, _: &[String]) -> Vec<Vec<i16>> {
        self.fillers.clone()
    }
    fn previous_call(&mut self, _who: &str, _window_ms: f64) -> Option<vc::memory::PreviousCall> {
        self.previous.take()
    }
    fn remember_call(&mut self, who: &str, lines: Vec<String>, dropped: bool) {
        self.tape.out.push(json!({ "out": "remember", "who": who, "lines": lines, "dropped": dropped }));
    }
}

fn settings(env: &Map<String, Value>) -> vc::config::VoiceSettings {
    vc::config::voice_settings(|k| env.get(k).and_then(Value::as_str).map(str::to_string))
}

/// The settings a recorded bridge was given, already read.
fn recorded_settings(v: &Value) -> vc::config::VoiceSettings {
    vc::config::VoiceSettings {
        model: s(&v["model"]),
        voice: s(&v["voice"]),
        brain_model: s(&v["brainModel"]),
        brain_provider: s(&v["brainProvider"]),
        brain_effort: s(&v["brainEffort"]),
        quick_model: s(&v["quickModel"]),
        assistant: s(&v["assistant"]),
        org: s(&v["org"]),
        agent_label: s(&v["agentLabel"]),
        vocabulary: strings(&v["vocabulary"]),
        time_zone: s(&v["timeZone"]),
        thinking_level: s(&v["thinkingLevel"]),
        speak_while_thinking: b(&v["speakWhileThinking"]),
        debug: b(&v["debug"]),
        resume_min: f(&v["resumeMin"]),
        scenarios: s(&v["scenarios"]),
        gemini_key: s(&v["geminiKey"]),
        groq_key: s(&v["groqKey"]),
    }
}

fn replay_bridge(tape: &Value, scratch: &str) -> Value {
    let entries = tape["entries"].as_array().cloned().unwrap_or_default();
    let setup = vc::bridge::BridgeSetup {
        settings: recorded_settings(&tape["settings"]),
        voice_home: PathBuf::from(scratch),
        brain_available: b(&tape["brain"]),
        device_time_zone: s(&tape["zone"]),
    };
    let previous = tape["previous"].as_object().map(|p| vc::memory::PreviousCall {
        lines: strings(&p["lines"]),
        dropped: b(&p["dropped"]),
        ago_min: f(&p["agoMin"]),
    });
    let host = Host {
        tape: Tape::default(),
        wall: f(&tape["wall"]),
        call_id: s(&tape["callId"]),
        buffered: VecDeque::new(),
        fillers: tape["fillers"].as_array().map(|a| a.iter().map(pcm).collect()).unwrap_or_default(),
        previous,
        compress: None,
    };
    let mut session = vc::bridge::VoiceBridgeSession::new(host);
    let mut out: Vec<Value> = Vec::new();
    for e in &entries {
        let Some(op) = e["in"].as_object() else { continue };
        let input = Value::Object(op.clone());
        out.push(json!({ "in": input }));
        if let Some(h) = session.host_mut() {
            h.tape.t = f(&input["t"]);
        }
        match input["op"].as_str().unwrap_or_default() {
            "text" => session.on_text(&s(&input["raw"]), &setup),
            "binary" => session.on_binary(&bytes(&input["bytes"])),
            "close" => session.on_close(),
            "handoff_timeout" => session.handoff_timeout(&s(&input["id"])),
            _ => {
                if let Some(call) = session.call_mut() {
                    call_input(call, &input);
                }
                session.after_call();
            }
        }
        if let Some(wav) = session.host_mut().and_then(|h| h.compress.take()) {
            session.compressed(wav);
        }
        if let Some(h) = session.host_mut() {
            out.append(&mut h.tape.out);
        }
    }
    json!({ "entries": out })
}

// ─── a Gemini session ─────────────────────────────────────────────────────

type Log = std::rc::Rc<std::cell::RefCell<Vec<Value>>>;

struct Socket {
    conn: u64,
    open: std::rc::Rc<std::cell::Cell<bool>>,
    broken: std::rc::Rc<std::cell::Cell<bool>>,
    log: Log,
}

impl vc::session::LiveSocket for Socket {
    fn send(&mut self, data: &str) -> Result<(), ()> {
        if self.broken.get() {
            return Err(());
        }
        let m: Value = serde_json::from_str(data).unwrap_or(Value::Null);
        self.log.borrow_mut().push(json!({ "out": "send", "conn": self.conn, "m": m }));
        Ok(())
    }
    fn close(&mut self) {
        self.open.set(false);
        self.log.borrow_mut().push(json!({ "out": "socket_close", "conn": self.conn }));
    }
    fn is_open(&self) -> bool {
        self.open.get()
    }
}

struct Connector {
    open: std::collections::HashMap<u64, std::rc::Rc<std::cell::Cell<bool>>>,
    broken: std::rc::Rc<std::cell::Cell<bool>>,
    refuse: std::rc::Rc<std::cell::Cell<bool>>,
    log: Log,
}

impl vc::session::Connector for Connector {
    type Socket = Socket;
    fn connect(&mut self, url: &str, conn: u64) -> Result<Socket, ()> {
        if self.refuse.get() {
            return Err(());
        }
        self.log.borrow_mut().push(json!({ "out": "connect", "url": url }));
        let open = std::rc::Rc::new(std::cell::Cell::new(false));
        self.open.insert(conn, open.clone());
        Ok(Socket { conn, open, broken: self.broken.clone(), log: self.log.clone() })
    }
}

fn effects(log: &Log, list: Vec<vc::session::Effect>) -> Option<u64> {
    let mut retry = None;
    for e in list {
        match e {
            vc::session::Effect::Event(e) => log.borrow_mut().push(json!({ "out": "event", "event": event_json(&e) })),
            vc::session::Effect::Note(line) => log.borrow_mut().push(json!({ "out": "note", "line": line })),
            vc::session::Effect::Retry { delay_ms } => {
                log.borrow_mut().push(json!({ "out": "sleep", "ms": delay_ms }));
                retry = Some(delay_ms);
            }
            vc::session::Effect::ArmOpenTimer { .. } => {}
        }
    }
    retry
}

fn replay_session(v: &Value) -> Value {
    let log: Log = Log::default();
    let broken = std::rc::Rc::new(std::cell::Cell::new(false));
    let refuse = std::rc::Rc::new(std::cell::Cell::new(false));
    let connector = Connector { open: Default::default(), broken: broken.clone(), refuse: refuse.clone(), log: log.clone() };
    let o = &v["options"];
    let options = SessionOptions {
        key: s(&o["key"]),
        model: s(&o["model"]),
        system: s(&o["system"]),
        tools: o["tools"].clone(),
        speaks_while_thinking: b(&o["speaksWhileThinking"]),
        voice: voice_options(o),
    };
    refuse.set(b(&v["refuseFirst"]));
    let (mut session, first) = vc::session::LiveSession::new(options, connector);
    let mut retry = effects(&log, first).is_some();
    for op in v["ops"].as_array().cloned().unwrap_or_default() {
        let conn = op["conn"].as_u64().unwrap_or(0);
        match op["op"].as_str().unwrap_or_default() {
            "send" => session.send(command(&op["cmd"])),
            "close" => session.close(),
            "break" => broken.set(b(&op["v"])),
            "refuse" => refuse.set(b(&op["v"])),
            "slept" => {
                if retry {
                    retry = effects(&log, session.reconnect()).is_some();
                }
            }
            "open" => {
                session_open(&mut session, conn);
                let list = session.socket_open(conn);
                retry |= effects(&log, list).is_some();
            }
            "message" => {
                let list = session.socket_message(conn, &bytes(&op["data"]));
                retry |= effects(&log, list).is_some();
                session.flush_waiting();
            }
            "open_timeout" => {
                let list = session.open_timeout(conn);
                retry |= effects(&log, list).is_some();
            }
            "error" => session.socket_error(conn),
            "closed" => {
                let list = session.socket_closed(conn, f(&op["code"]) as u16, &s(&op["reason"]));
                retry |= effects(&log, list).is_some();
            }
            _ => {}
        }
    }
    let out = log.borrow().iter().filter(|e| e["out"] != "socket_close").cloned().collect::<Vec<_>>();
    json!(out)
}

/// The fake socket turns open when the script says so.
fn session_open(session: &mut vc::session::LiveSession<Connector>, conn: u64) {
    if let Some(open) = session.connector().open.get(&conn) {
        open.set(true);
    }
}

fn command(v: &Value) -> Cmd {
    match v["type"].as_str().unwrap_or_default() {
        "audio" => Cmd::Audio(pcm(&v["pcm"])),
        "streamEnd" => Cmd::StreamEnd,
        "note" => Cmd::Note(s(&v["text"])),
        "toolResponse" => Cmd::ToolResponse { id: s(&v["id"]), name: s(&v["name"]), result: s(&v["result"]) },
        _ => Cmd::Text(s(&v["text"])),
    }
}

// ─── the plain functions ──────────────────────────────────────────────────

fn thought_json(t: &vc::brain::Thought) -> Value {
    json!({ "say": t.say, "task": t.task, "close": t.close })
}

fn doubt(v: &Value) -> vc::brain::Doubt {
    match v.as_str() {
        Some("two") => vc::brain::Doubt::Two,
        Some("partial") => vc::brain::Doubt::Partial,
        _ => vc::brain::Doubt::None,
    }
}

fn run(name: &str, a: &[Value], scratch: &str) -> Value {
    let arg = |i: usize| a.get(i).cloned().unwrap_or(Value::Null);
    let text = |i: usize| s(&arg(i));
    let n = |i: usize| f(&arg(i));
    let audio = |i: usize| pcm(&arg(i));
    let pieces = |i: usize| -> Vec<Vec<i16>> { arg(i).as_array().map(|l| l.iter().map(pcm).collect()).unwrap_or_default() };
    match name {
        // the JavaScript behaviours the port relies on
        "jsTrim" => json!(vc::js::trim(&text(0))),
        "jsWords" => json!(vc::js::words(&text(0))),
        "isSpace" => json!(text(0).chars().next().is_some_and(vc::js::is_space)),
        "jsRound" => vc::js::num(vc::js::round(n(0))),
        "toFixed2" => json!(vc::js::to_fixed2(n(0))),
        "jsNumber" => json!(vc::js::number(arg(0).as_f64().unwrap_or(f64::NAN))),
        "jsNum" => vc::js::num(arg(0).as_f64().unwrap_or(f64::NAN)),
        "jsStringify" => json!(vc::js::stringify(&arg(0))),
        "parseNumber" => json!(vc::js::number(vc::js::parse_number(&text(0)))),
        "sliceUnits" => json!(vc::js::slice_units(&text(0), n(1) as usize)),
        "takeChars" => json!(vc::js::take_chars(&text(0), n(1) as usize)),
        "base64" => b64(&vc::gemini::decode_base64_lenient(&text(0))),
        "liveUrl" => json!(vc::session::live_url(&text(0))),
        "wavHeader" => b64(&vc::natural::wav_header(n(0) as usize)),
        // audio/pcm.ts
        "i16FromLe" => samples(&vc::pcm::i16_from_le(&bytes(&arg(0)))),
        "i16ToLe" => b64(&vc::pcm::i16_to_le(&audio(0))),
        "toI16" => json!(vc::pcm::to_i16(n(0))),
        "resample" => {
            let mut r = vc::pcm::Resampler::new();
            Value::Array(pieces(0).iter().map(|p| samples(&r.push(p))).collect())
        }
        "frames" => {
            let mut b = vc::pcm::FrameBuilder::default();
            Value::Array(pieces(0).iter().map(|p| Value::Array(b.push(p).iter().map(|x| samples(x)).collect())).collect())
        }
        "playback" => {
            let mut q = vc::pcm::PlaybackQueue::default();
            let mut out = Vec::new();
            for op in arg(0).as_array().cloned().unwrap_or_default() {
                out.push(match op[0].as_str().unwrap_or_default() {
                    "push" => {
                        q.push(&pcm(&op[1]));
                        Value::Null
                    }
                    "clear" => json!(q.clear()),
                    "done" => {
                        q.turn_done = true;
                        Value::Null
                    }
                    "next" => q.next_frame().map_or(Value::Null, |x| samples(&x)),
                    _ => json!([q.is_playing(), q.queued_ms()]),
                });
            }
            Value::Array(out)
        }
        "levelDb" => vc::js::num(vc::pcm::level_db(&audio(0))),
        "vad" => {
            let mut v = vc::pcm::Vad::new();
            let mut out = Vec::new();
            for op in arg(0).as_array().cloned().unwrap_or_default() {
                out.push(match op[0].as_str().unwrap_or_default() {
                    "push" => {
                        let gate = match v.push(&pcm(&op[1])) {
                            vc::pcm::Gate::Closed => json!("closed"),
                            vc::pcm::Gate::Send(frames) => json!(["send", frames.iter().map(|x| hash(x)).collect::<Vec<_>>()]),
                            vc::pcm::Gate::End(frame) => json!(["end", hash(&frame)]),
                        };
                        let (db, floor) = v.levels_db();
                        json!([gate, v.is_open(), v.voiced_run, v.quiet(), vc::js::num(db), vc::js::num(floor), v.barges(4), v.barges(0)])
                    }
                    _ => {
                        v.close_gate();
                        Value::Null
                    }
                });
            }
            Value::Array(out)
        }
        // audio/natural.ts
        "clampSpeed" => vc::js::num(vc::natural::clamp_speed(arg(0).as_f64().unwrap_or(f64::NAN))),
        "stretch" => {
            let mut st = vc::natural::Stretch::new(n(0));
            let mut out = Vec::new();
            for op in arg(1).as_array().cloned().unwrap_or_default() {
                out.push(match op[0].as_str().unwrap_or_default() {
                    "push" => samples(&st.push(&pcm(&op[1]))),
                    "rate" => {
                        st.rate = f(&op[1]);
                        Value::Null
                    }
                    "reset" => {
                        st.reset();
                        Value::Null
                    }
                    _ => samples(&st.flush()),
                });
            }
            Value::Array(out)
        }
        "ambience" => {
            let mut amb = vc::natural::Ambience::default();
            Value::Array(arg(0).as_array().cloned().unwrap_or_default().iter().map(|op| samples(&amb.frame(f(&op[0]) as usize, b(&op[1])))).collect())
        }
        "heardWrong" => json!(vc::natural::heard_wrong(&text(0), &text(1))),
        "whisperNoise" => json!(vc::natural::whisper_noise(&text(0))),
        "echoOf" => json!(vc::natural::echo_of(&text(0), &text(1))),
        "wav16k" => b64(&vc::natural::wav16k(&audio(0))),
        // audio/record.ts
        "recorder" => {
            let path = format!("{scratch}/r/c.wav");
            match vc::record::Recorder::create(&path) {
                Err(_) => Value::Null,
                Ok(mut r) => {
                    for op in arg(0).as_array().cloned().unwrap_or_default() {
                        match op[0].as_str() {
                            Some("heard") => r.heard(&pcm(&op[1])),
                            _ => r.said(&pcm(&op[1])),
                        }
                    }
                    r.finish().ok().and_then(|p| std::fs::read(p).ok()).map_or(Value::Null, |d| b64(&d))
                }
            }
        }
        "recorderCreate" => json!(vc::record::Recorder::create(&text(0)).is_ok()),
        "compress" => {
            let wav = text(0);
            let (ok, output, converter) = (b(&arg(1)), arg(2), b(&arg(3)));
            let mut argv = Value::Null;
            let result = vc::record::compress(
                &wav,
                |a| {
                    argv = json!(a);
                    if let (Some(data), Some(path)) = (output.as_str(), a.last()) {
                        let _ = std::fs::write(path, data);
                    }
                    ok
                },
                converter,
            );
            json!({ "result": result, "argv": argv, "wav": std::path::Path::new(&wav).exists() })
        }
        "sweep" => {
            let dir = PathBuf::from(text(0));
            vc::record::sweep(&dir, n(1), n(2));
            let mut left: Vec<String> = std::fs::read_dir(&dir)
                .map(|d| d.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect())
                .unwrap_or_default();
            left.sort();
            json!(left)
        }
        // audio/whisper.ts
        "whisperRequest" => {
            let r = vc::whisper::whisper_request(&text(0), arg(1).as_str(), &audio(2));
            let fields: Map<String, Value> = r.fields.iter().map(|(k, v)| ((*k).to_string(), json!(v))).collect();
            json!({ "url": r.url, "authorization": r.authorization, "fields": fields, "wav": hash_bytes(&r.wav) })
        }
        "whisperResponse" => match vc::whisper::whisper_response(arg(0).as_str().map(str::as_bytes)) {
            vc::whisper::WhisperResult::Words(t) => json!({ "ok": true, "text": t }),
            vc::whisper::WhisperResult::Failed => json!({ "ok": false }),
        },
        // brain.ts
        "dialog" => {
            let mut d = vc::brain::Dialog::default();
            for l in arg(0).as_array().cloned().unwrap_or_default() {
                d.push(&s(&l[0]), &s(&l[1]));
            }
            json!([d.lines, d.render()])
        }
        "system" => json!(vc::brain::system(&persona(&arg(0)), &text(1))),
        "userTurn" => {
            let d = vc::brain::Dialog { lines: strings(&arg(0)) };
            json!(vc::brain::user_turn(&d, &text(1), &text(2), &text(3), doubt(&arg(4))))
        }
        "parse" => thought_json(&vc::brain::parse(&text(0))),
        "think" => {
            let reply = arg(2);
            let r = vc::brain::think_result(if b(&arg(3)) { Err(reply.as_str().unwrap_or_default()) } else { Ok(reply.as_str().unwrap_or_default()) });
            let result = match r {
                Ok(t) => json!({ "ok": true, "thought": thought_json(&t) }),
                Err(e) => json!({ "ok": false, "error": e }),
            };
            json!({ "options": vc::brain::think_options(&text(0), &text(1)), "result": result })
        }
        "ackPrompt" => {
            let (x, y) = vc::brain::ack_prompt(&text(0));
            json!([x, y])
        }
        "progressPrompt" => {
            let (x, y) = vc::brain::progress_prompt(&persona(&arg(0)), &text(1), &strings(&arg(2)));
            json!([x, y])
        }
        "quickRequest" => {
            let r = vc::brain::quick_request(&text(0), &text(1), &text(2), &text(3));
            json!({ "url": r.url, "authorization": r.authorization, "body": r.body })
        }
        "quickResponse" => json!(vc::brain::quick_response(arg(0).as_str().map(str::as_bytes))),
        "cleanQuick" => json!(vc::brain::clean_quick(&text(0))),
        // prompts.ts
        "namesAssistant" => json!(vc::prompts::names_assistant(&text(0), &text(1))),
        "asksToLeave" => json!(vc::prompts::asks_to_leave(&text(0))),
        "groupPrompt" => json!(vc::prompts::group_prompt(&persona(&arg(0)))),
        "systemPrompt" => json!(vc::prompts::system_prompt(&persona(&arg(0)), &direction(&arg(1)), &text(2))),
        "voicePrompt" => json!(vc::prompts::voice_prompt(&persona(&arg(0)), &text(1), b(&arg(2)))),
        "identity" => json!(vc::prompts::identity(&text(0), &persona(&arg(1)))),
        "tools" => vc::prompts::tools(&direction(&arg(0)), &persona(&arg(1))),
        "voiceTools" => vc::prompts::voice_tools(&persona(&arg(0)), b(&arg(1))),
        "opening" => json!(vc::prompts::opening(&persona(&arg(0)), &direction(&arg(1)), b(&arg(2)))),
        "groupOpening" => json!(vc::prompts::group_opening(&persona(&arg(0)))),
        "repeatedQuestion" => {
            let last = arg(0).as_object().map(|l| LastThought { phrase: s(&l["phrase"]), say: s(&l["say"]), at: f(&l["at"]) });
            json!(vc::prompts::repeated_question(last.as_ref(), &text(1), n(2), &text(3)))
        }
        "replyText" => json!(vc::prompts::reply_text(&text(0), &persona(&arg(1)))),
        "recordedNotice" => json!(vc::prompts::recorded_notice(&persona(&arg(0)))),
        // call-rules.ts
        "versoOf" => json!(vc::rules::verso_of(&direction(&arg(0)), b(&arg(1)))),
        "ms" => vc::js::num(vc::rules::ms(n(0))),
        "onlyGreeting" => {
            let names = strings(&arg(1));
            json!(vc::rules::only_greeting(&text(0), &names.iter().map(String::as_str).collect::<Vec<_>>()))
        }
        "onlyListening" => json!(vc::rules::only_listening(&text(0))),
        "readingsDiffer" => json!(vc::rules::readings_differ(&text(0), &text(1))),
        "asksToWait" => json!(vc::rules::asks_to_wait(&text(0))),
        "spokenText" => json!(vc::rules::spoken_text(&text(0))),
        "collapseRepeats" => json!(vc::rules::collapse_repeats(&text(0))),
        "ackFits" => json!(vc::rules::ack_fits(&text(0), &text(1))),
        // gemini.ts
        "usageUsd" => vc::js::num(usage(&arg(0)).usd()),
        "addUsage" => {
            let mut u = usage(&arg(0));
            u.add(&usage(&arg(1)));
            u.to_json()
        }
        "setup" => vc::gemini::setup(&text(0), &text(1), &arg(2), arg(3).as_str(), &voice_options(&arg(4))),
        "audio" => vc::gemini::audio(&audio(0)),
        "streamEnd" => vc::gemini::stream_end(),
        "text" => vc::gemini::text(&text(0)),
        "note" => vc::gemini::note(&text(0)),
        "toolResponse" => vc::gemini::tool_response(&text(0), &text(1), &text(2), b(&arg(3))),
        "cmdJson" => command(&arg(0)).to_wire(b(&arg(1))),
        "geminiParse" => {
            let p = vc::gemini::parse(&text(0));
            json!({ "events": p.events.iter().map(event_json).collect::<Vec<_>>(), "setupComplete": p.setup_complete, "handle": p.handle, "goAway": p.go_away })
        }
        "sayOnce" => {
            let mut say = vc::session::SayOnce::new(&text(0), &voice_options(&arg(1)), &text(2));
            let mut sent = vec![serde_json::from_str::<Value>(&say.hello()).unwrap_or(Value::Null)];
            let mut result = Value::Null;
            'messages: for m in arg(3).as_array().cloned().unwrap_or_default() {
                for step in say.message(s(&m).as_bytes()) {
                    match step {
                        vc::session::SayStep::Send(t) => sent.push(serde_json::from_str(&t).unwrap_or(Value::Null)),
                        vc::session::SayStep::Done(a) => {
                            result = a.map_or(Value::Null, |a| samples(&a));
                            break 'messages;
                        }
                        vc::session::SayStep::Wait => {}
                    }
                }
            }
            json!({ "sent": sent, "result": result })
        }
        // config.ts, call-memory.ts, fillers.ts, bridge.ts, call.ts
        "voiceSettings" => {
            let x = settings(arg(0).as_object().unwrap_or(&Map::new()));
            json!({ "model": x.model, "voice": x.voice, "brainModel": x.brain_model, "brainProvider": x.brain_provider, "brainEffort": x.brain_effort,
                "quickModel": x.quick_model, "assistant": x.assistant, "org": x.org, "agentLabel": x.agent_label, "vocabulary": x.vocabulary,
                "timeZone": x.time_zone, "thinkingLevel": x.thinking_level, "speakWhileThinking": x.speak_while_thinking, "debug": x.debug,
                "resumeMin": vc::js::num(x.resume_min), "scenarios": x.scenarios, "geminiKey": x.gemini_key, "groqKey": x.groq_key })
        }
        "spokenNow" => json!(vc::config::spoken_now(n(0), &text(1), &text(2))),
        "stamp" => json!(vc::config::stamp(n(0), &text(1), &text(2))),
        "memory" => {
            let mut m = vc::memory::CallMemory::default();
            let mut out = Vec::new();
            for op in arg(0).as_array().cloned().unwrap_or_default() {
                if op[0] == "remember" {
                    m.remember(&s(&op[1]), &strings(&op[2]), b(&op[3]), f(&op[4]));
                } else {
                    let p = m.previous(&s(&op[1]), f(&op[2]), op[3].as_f64().unwrap_or(vc::memory::RESUME_WINDOW));
                    out.push(p.map_or(Value::Null, |p| json!({ "lines": p.lines, "dropped": p.dropped, "agoMin": vc::js::num(p.ago_min) })));
                }
            }
            Value::Array(out)
        }
        "fillerDir" => json!(vc::fillers::filler_dir(std::path::Path::new(&text(0)), &text(1)).to_string_lossy()),
        "trimSilence" => samples(&vc::fillers::trim_silence(&audio(0))),
        "makeFillers" => {
            let dir = PathBuf::from(text(0));
            let said = arg(1).as_array().cloned().unwrap_or_default();
            let mut asked = Vec::new();
            let mut notes = Vec::new();
            let ok = vc::fillers::make_fillers(
                &dir,
                |line| {
                    asked.push(line.to_string());
                    said.get(asked.len() - 1).filter(|v| !v.is_null()).map(pcm)
                },
                |l| notes.push(l.to_string()),
            )
            .is_ok();
            let have: Vec<String> = vc::fillers::load_fillers(&dir).iter().map(|x| hash(x)).collect();
            json!({ "ok": ok, "asked": asked, "notes": notes, "have": have })
        }
        "loadFillers" => json!(vc::fillers::load_fillers(&PathBuf::from(text(0))).iter().map(|x| hash(x)).collect::<Vec<_>>()),
        "outcomeMessage" => {
            let o = arg(0);
            vc::bridge::outcome_message(&vc::CallOutcome {
                reason: s(&o["reason"]),
                ours: b(&o["ours"]),
                answered: b(&o["answered"]),
                talk_s: f(&o["talkS"]),
                turns: f(&o["turns"]) as u32,
                handoffs: f(&o["handoffs"]) as u32,
                usage: usage(&o["usage"]),
                report: o["report"].as_str().map(str::to_string),
                heard: s(&o["heard"]),
                recording: o["recording"].as_str().map(str::to_string),
                speed: f(&o["speed"]),
            })
        }
        "callVocabulary" => json!(vc::bridge::call_vocabulary(&settings(arg(0).as_object().unwrap_or(&Map::new())), &text(1))),
        "clock" => {
            let mut c = vc::clock::Clock::new(n(0));
            Value::Array(arg(1).as_array().cloned().unwrap_or_default().iter().map(|t| json!([c.due(f(t)), vc::js::num(c.wait(f(t)))])).collect())
        }
        _ => json!({ "unknown": name }),
    }
}

fn main() {
    let stdout = std::io::stdout();
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let v: Value = serde_json::from_str(&line).unwrap_or(Value::Null);
        let scratch = s(&v["scratch"]);
        let reply = if v["call"].is_object() {
            replay_call(&v["call"], &scratch)
        } else if v["bridge"].is_object() {
            replay_bridge(&v["bridge"], &scratch)
        } else if v["session"].is_object() {
            replay_session(&v["session"])
        } else {
            run(v["fn"].as_str().unwrap_or_default(), v["args"].as_array().map_or(&[], Vec::as_slice), &scratch)
        };
        let mut out = stdout.lock();
        if writeln!(out, "{reply}").and_then(|()| out.flush()).is_err() {
            break;
        }
    }
}
