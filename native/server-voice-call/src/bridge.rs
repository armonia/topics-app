//! The bridge between a channel and Topics (`bridge.ts`, `WS /ws/voice/bridge`,
//! protocol in `openspec/changes/chiamate-vocali/protocollo.md`): one
//! connection per call. Text frames are JSON, binary frames PCM16 at 16 kHz.
//! The socket, the providers and the timers belong to the [`BridgeHost`].

use crate::call::{Call, CallConfig, CallOutcome, CallPort, CallSpec, Line};
use crate::config::{stamp, spoken_now, VoiceSettings, DEFAULT_VOCABULARY};
use crate::gemini::{Cmd, VoiceOptions};
use crate::js;
use crate::memory::PreviousCall;
use crate::natural::{clamp_speed, DEFAULT_SPEED};
use crate::pcm::{i16_from_le, i16_to_le};
use crate::prompts::{Direction, VoicePersona};
use crate::record::{sweep, KEEP_MS};
use crate::rules::verso_of;
use crate::session::SessionOptions;
use serde_json::{json, Map, Value};
use std::path::PathBuf;

/// A handoff the channel does not confirm within this is an error.
pub const HANDOFF_TIMEOUT_MS: u64 = 5000;
/// Over this much audio queued on the socket the phone is behind.
pub const BACKLOG_BYTES: usize = 64 * 1024;

/// What the bridge needs from the server. None of these may call back into the bridge.
pub trait BridgeHost {
    /// monotonic milliseconds, the call's clock
    fn now(&self) -> f64;
    /// milliseconds since the epoch
    fn wall_ms(&self) -> f64;
    /// a random id for a call that brought none
    fn new_id(&mut self) -> String;

    fn send_text(&mut self, text: String);
    /// false = the socket is gone
    fn send_binary(&mut self, bytes: Vec<u8>) -> bool;
    fn close_socket(&mut self, code: u16, reason: &str);
    fn buffered_amount(&self) -> usize {
        0
    }

    fn open_line(&mut self, line: Line, options: SessionOptions);
    fn line_send(&mut self, line: Line, cmd: Cmd);
    fn line_close(&mut self, line: Line);
    fn whisper(&mut self, job: u64, pcm: Vec<i16>);
    fn quick(&mut self, job: u64, system: String, user: String);
    fn think(&mut self, job: u64, system: String, user: String);
    /// call `VoiceBridgeSession::handoff_timeout(id)` after this long
    fn arm_handoff_timer(&mut self, id: &str, ms: u64);
    /// turn the WAV into an m4a and answer with `VoiceBridgeSession::compressed`
    fn compress(&mut self, wav: String);
    fn note(&mut self, line: &str);

    /// the fillers on disk, making the missing ones in the background
    fn fillers(&mut self, settings: &VoiceSettings, vocabulary: &[String]) -> Vec<Vec<i16>>;
    fn previous_call(&mut self, who: &str, window_ms: f64) -> Option<PreviousCall>;
    fn remember_call(&mut self, who: &str, lines: Vec<String>, dropped: bool);
}

/// What the server knows when a call starts.
#[derive(Debug, Clone)]
pub struct BridgeSetup {
    pub settings: VoiceSettings,
    pub voice_home: PathBuf,
    /// a provider can run the brain
    pub brain_available: bool,
    pub device_time_zone: String,
}

#[derive(Debug)]
struct Start {
    id: Option<String>,
    name: String,
    direction: Direction,
    group: bool,
    speed: f64,
    record: bool,
    channel: String,
}

fn parse_start(m: &Map<String, Value>) -> Result<Start, &'static str> {
    let text = |v: Option<&Value>| v.and_then(Value::as_str).map(|s| js::trim(s).to_string()).unwrap_or_default();
    let name = text(m.get("name"));
    if name.is_empty() {
        return Err("manca il nome");
    }
    let empty = Map::new();
    let d = m.get("direction").and_then(Value::as_object).unwrap_or(&empty);
    let direction = match d.get("kind").and_then(Value::as_str) {
        Some("incoming") => Direction::Incoming,
        Some("outgoing") => Direction::Outgoing { reason: d.get("reason").and_then(Value::as_str).unwrap_or_default().into() },
        Some("on_behalf") => {
            let (callee, message) = (text(d.get("callee")), text(d.get("message")));
            if callee.is_empty() || message.is_empty() {
                return Err("per conto: servono callee e message");
            }
            Direction::OnBehalf { callee, message, callback: d.get("callback") == Some(&Value::Bool(true)) }
        }
        _ => return Err("direction sconosciuta"),
    };
    let channel = text(m.get("channel"));
    Ok(Start {
        id: m.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string),
        name,
        direction,
        group: m.get("group") == Some(&Value::Bool(true)),
        speed: m.get("speed").and_then(Value::as_f64).map_or(DEFAULT_SPEED, clamp_speed),
        record: m.get("record") != Some(&Value::Bool(false)),
        channel: if channel.is_empty() { "WhatsApp".into() } else { channel },
    })
}

/// The protocol's last word.
pub fn outcome_message(o: &CallOutcome) -> Value {
    json!({
        "type": "outcome",
        "reason": o.reason,
        "ours": o.ours,
        "answered": o.answered,
        "talk_s": js::num(o.talk_s),
        "report": o.report,
        "heard": o.heard,
        "speed": js::num(o.speed),
        "turns": o.turns,
        "handoffs": o.handoffs,
        "usd": js::num(js::round(o.usage.usd() * 10000.0) / 10000.0),
        "recording": o.recording,
    })
}

/// The words the input transcription should expect in this call.
pub fn call_vocabulary(s: &VoiceSettings, owner: &str) -> Vec<String> {
    let [first, rest @ ..] = DEFAULT_VOCABULARY;
    let mut all: Vec<&str> = vec![first, &s.assistant, owner];
    if !s.org.is_empty() {
        all.push(&s.org);
    }
    all.extend(rest);
    all.extend(s.vocabulary.iter().map(String::as_str));
    let mut out: Vec<String> = Vec::new();
    for w in all {
        if !out.iter().any(|o| o == w) {
            out.push(w.into());
        }
    }
    out
}

/// The socket's side of a call: the host, plus what the bridge itself answers.
pub struct BridgePort<H: BridgeHost> {
    host: H,
    closed: bool,
    call_id: String,
    handoff_n: u64,
    /// (channel id, call job)
    handoffs: Vec<(String, u64)>,
    /// handoffs refused at once, delivered after the current step
    refused: Vec<(u64, String)>,
}

impl<H: BridgeHost> BridgePort<H> {
    fn json(&mut self, m: &Value) {
        if !self.closed {
            self.host.send_text(js::stringify(m));
        }
    }
}

impl<H: BridgeHost> CallPort for BridgePort<H> {
    fn now(&self) -> f64 {
        self.host.now()
    }
    fn open(&mut self, line: Line, options: SessionOptions) {
        self.host.open_line(line, options);
    }
    fn send(&mut self, line: Line, cmd: Cmd) {
        self.host.line_send(line, cmd);
    }
    fn close(&mut self, line: Line) {
        self.host.line_close(line);
    }
    fn whisper(&mut self, job: u64, pcm: Vec<i16>) {
        self.host.whisper(job, pcm);
    }
    fn quick(&mut self, job: u64, system: String, user: String) {
        self.host.quick(job, system, user);
    }
    fn think(&mut self, job: u64, system: String, user: String) {
        self.host.think(job, system, user);
    }
    fn handoff(&mut self, job: u64, task: String) {
        if self.closed {
            self.refused.push((job, "socket chiuso".into()));
            return;
        }
        self.handoff_n += 1;
        let id = format!("{}:{}", self.call_id, self.handoff_n);
        self.handoffs.push((id.clone(), job));
        self.host.arm_handoff_timer(&id, HANDOFF_TIMEOUT_MS);
        self.json(&json!({ "type": "handoff", "id": id, "text": task }));
    }
    fn to_peer(&mut self, chunk: &[i16]) -> bool {
        !self.closed && self.host.send_binary(i16_to_le(chunk))
    }
    fn backlogged(&mut self) -> bool {
        self.host.buffered_amount() > BACKLOG_BYTES
    }
    fn log(&mut self, event: &str, data: Value) {
        self.json(&json!({ "type": "log", "event": event, "data": data }));
    }
}

struct Active<H: BridgeHost> {
    call: Call<BridgePort<H>>,
    who: String,
    remember: bool,
    /// the outcome has been taken in hand
    over: bool,
    /// the outcome waiting for the recording to be compressed
    compressing: Option<CallOutcome>,
}

enum State<H: BridgeHost> {
    Idle(BridgePort<H>),
    Active(Box<Active<H>>),
    /// only while `start` moves the port into the call
    Moving,
}

/// One call on one socket.
pub struct VoiceBridgeSession<H: BridgeHost> {
    state: State<H>,
}

impl<H: BridgeHost> VoiceBridgeSession<H> {
    pub fn new(host: H) -> Self {
        let port = BridgePort { host, closed: false, call_id: String::new(), handoff_n: 0, handoffs: Vec::new(), refused: Vec::new() };
        Self { state: State::Idle(port) }
    }

    fn port(&mut self) -> Option<&mut BridgePort<H>> {
        match &mut self.state {
            State::Idle(p) => Some(p),
            State::Active(a) => Some(a.call.port_mut()),
            State::Moving => None,
        }
    }

    pub fn host_mut(&mut self) -> Option<&mut H> {
        self.port().map(|p| &mut p.host)
    }

    /// The call, to report results (`whisper_done`, `on_gemini`, `tick`...);
    /// call `after_call` once done.
    pub fn call_mut(&mut self) -> Option<&mut Call<BridgePort<H>>> {
        match &mut self.state {
            State::Active(a) => Some(&mut a.call),
            _ => None,
        }
    }

    /// Delivers what the bridge itself owes the call and, if it is over, says goodbye.
    pub fn after_call(&mut self) {
        let State::Active(a) = &mut self.state else { return };
        for (job, why) in std::mem::take(&mut a.call.port_mut().refused) {
            a.call.handoff_done(job, Err(why));
        }
        if a.over {
            return;
        }
        let Some(outcome) = a.call.outcome().cloned() else { return };
        a.over = true;
        if a.remember {
            let (lines, dropped) = a.call.memory();
            a.call.port_mut().host.remember_call(&a.who, lines, dropped);
        }
        match outcome.recording.clone() {
            Some(wav) => {
                a.compressing = Some(outcome);
                a.call.port_mut().host.compress(wav);
            }
            None => Self::goodbye(a.call.port_mut(), &outcome),
        }
    }

    /// The path of the recording after `BridgeHost::compress`.
    pub fn compressed(&mut self, path: String) {
        let State::Active(a) = &mut self.state else { return };
        if let Some(mut outcome) = a.compressing.take() {
            outcome.recording = Some(path);
            Self::goodbye(a.call.port_mut(), &outcome);
        }
    }

    fn goodbye(port: &mut BridgePort<H>, o: &CallOutcome) {
        if port.closed {
            return;
        }
        // whoever closes first says so: if the other side hung up, the channel already knows
        if o.ours {
            port.json(&json!({ "type": "hangup", "why": o.reason }));
        }
        port.json(&outcome_message(o));
        port.closed = true;
        port.host.close_socket(1000, "fine");
    }

    fn fail(&mut self, error: &str) {
        if let Some(port) = self.port() {
            port.json(&json!({ "type": "error", "error": error }));
            port.closed = true;
            port.host.close_socket(1008, error);
        }
    }

    pub fn on_text(&mut self, raw: &str, setup: &BridgeSetup) {
        let Ok(m) = serde_json::from_str::<Value>(raw) else { return self.fail("messaggio non JSON") };
        let empty = Map::new();
        let m = match &m {
            Value::Object(o) => o,
            // an array is an object with no `type`
            Value::Array(_) => &empty,
            _ => return self.fail("messaggio non valido"),
        };
        let kind = m.get("type").and_then(Value::as_str);
        if kind == Some("start") {
            return self.start(m, setup);
        }
        let State::Active(a) = &mut self.state else { return self.fail("prima di tutto start") };
        let text = |k: &str| m.get(k).and_then(Value::as_str);
        match kind {
            Some("answered") => a.call.answered(),
            Some("progress") => {
                if let Some(steps) = m.get("steps").and_then(Value::as_array) {
                    let steps: Vec<String> = steps.iter().filter_map(Value::as_str).map(str::to_string).collect();
                    a.call.progress(&steps);
                }
            }
            Some("reply") => {
                if let Some(t) = text("text").filter(|t| !js::trim(t).is_empty()) {
                    a.call.reply(t);
                }
            }
            Some("ended") => a.call.ended_by_peer(text("why").filter(|w| !w.is_empty()).unwrap_or("riattaccato")),
            Some(kind @ ("handoff_ok" | "handoff_err")) => {
                let port = a.call.port_mut();
                let Some(at) = text("id").and_then(|id| port.handoffs.iter().position(|h| h.0 == id)) else { return };
                let (_, job) = port.handoffs.remove(at);
                let result = if kind == "handoff_ok" {
                    Ok(())
                } else {
                    Err(text("error").filter(|e| !e.is_empty()).unwrap_or("rifiutato dal canale").to_string())
                };
                a.call.handoff_done(job, result);
            }
            _ => {}
        }
        self.after_call();
    }

    pub fn on_binary(&mut self, bytes: &[u8]) {
        if let Some(call) = self.call_mut() {
            call.peer_audio(&i16_from_le(bytes));
        }
        self.after_call();
    }

    pub fn handoff_timeout(&mut self, id: &str) {
        if let Some(call) = self.call_mut() {
            let port = call.port_mut();
            if let Some(at) = port.handoffs.iter().position(|h| h.0 == id) {
                let (_, job) = port.handoffs.remove(at);
                call.handoff_done(job, Err("il canale non ha confermato in 5 s".into()));
            }
        }
        self.after_call();
    }

    /// The socket dropped: the call is over for both.
    pub fn on_close(&mut self) {
        let Some(port) = self.port() else { return };
        port.closed = true;
        let pending = std::mem::take(&mut port.handoffs);
        if let Some(call) = self.call_mut() {
            call.shutdown();
            for (_, job) in pending {
                call.handoff_done(job, Err("socket chiuso".into()));
            }
        }
        self.after_call();
    }

    fn start(&mut self, m: &Map<String, Value>, setup: &BridgeSetup) {
        if matches!(self.state, State::Active(_)) {
            return self.fail("start due volte");
        }
        let s = match parse_start(m) {
            Ok(s) => s,
            Err(why) => return self.fail(why),
        };
        let settings = &setup.settings;
        if settings.gemini_key.is_empty() {
            return self.fail("manca GEMINI_API_KEY");
        }
        let State::Idle(mut port) = std::mem::replace(&mut self.state, State::Moving) else { return };
        port.call_id = s.id.clone().unwrap_or_else(|| port.host.new_id());
        let vocabulary = call_vocabulary(settings, &s.name);
        let complete = !settings.brain_model.is_empty() && setup.brain_available;
        let groq = !settings.groq_key.is_empty();
        let verso = verso_of(&s.direction, s.group);
        // in a group there are people who know nothing of the assistant or of the recording: no recording
        let mut record = None;
        if s.record && !s.group {
            let dir = setup.voice_home.join("recordings");
            let now = port.host.wall_ms();
            sweep(&dir, KEEP_MS, now);
            let who = match &s.direction {
                Direction::OnBehalf { callee, .. } => {
                    let safe = js::re!(r"[^\p{L}\p{N}]").replace_all(&callee.to_lowercase(), "-").into_owned();
                    format!("-{safe}")
                }
                _ => String::new(),
            };
            let file = format!("{}-{}{who}.wav", stamp(now, &settings.time_zone, &setup.device_time_zone), verso.replace(' ', "-"));
            record = Some(dir.join(file).to_string_lossy().into_owned());
        }
        let fillers = port.host.fillers(settings, &vocabulary);
        let cfg = CallConfig {
            key: settings.gemini_key.clone(),
            model: settings.model.clone(),
            voice: VoiceOptions { voice: settings.voice.clone(), vocabulary, thinking_level: settings.thinking_level.clone() },
            speaks_while_thinking: settings.speak_while_thinking,
            whisper: groq,
            quick: groq,
            think: complete,
            spoken_now: spoken_now(port.host.wall_ms(), &settings.time_zone, &setup.device_time_zone),
            debug: settings.debug,
        };
        if !complete && !settings.brain_model.is_empty() {
            port.host.note(&format!("voce: cervello {} senza provider, Gemini pensa da solo", settings.brain_model));
        }
        let remember = !s.group && !matches!(s.direction, Direction::OnBehalf { .. });
        let previous = if remember { port.host.previous_call(&s.name, settings.resume_min * 60_000.0) } else { None };
        let spec = CallSpec {
            id: port.call_id.clone(),
            persona: VoicePersona {
                name: s.name.clone(),
                assistant: settings.assistant.clone(),
                org: settings.org.clone(),
                channel: s.channel,
                agent_label: settings.agent_label.clone(),
            },
            direction: s.direction,
            record,
            group: s.group,
            speed: s.speed,
            fillers,
            previous,
        };
        let call = Call::new(spec, cfg, port);
        self.state = State::Active(Box::new(Active { call, who: s.name, remember, over: false, compressing: None }));
    }
}
