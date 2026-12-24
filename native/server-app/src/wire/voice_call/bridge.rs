//! One call on one socket, run for real: the [`BridgeHost`] of the voice crate
//! with its lines to Gemini, its HTTP providers, its timers, and the watch on the
//! device that opened it. The socket is two channels, so whatever upgrades the
//! request only moves frames: text and binary in, [`Out`] out; dropping the
//! inbound sender is the socket going away.

// Nothing but the tests opens a call until the upgrade is wired (see `routes.rs`).
#![cfg_attr(not(test), allow(dead_code))]

use std::collections::{HashMap, VecDeque};
use std::hash::{BuildHasher, Hasher};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::sync::mpsc;
use topics_server_core::{dirs, Db};
use topics_server_relay::client::{Dialer, Incoming, Outgoing, Thread, WebSocketDialer};
use topics_server_voice_call::bridge::{BridgeHost, BridgeSetup, VoiceBridgeSession};
use topics_server_voice_call::clock::Clock;
use topics_server_voice_call::config::{voice_settings, VoiceSettings};
use topics_server_voice_call::fillers::{filler_dir, load_fillers, make_fillers, FILLER_LINES};
use topics_server_voice_call::gemini::Cmd;
use topics_server_voice_call::memory::PreviousCall;
use topics_server_voice_call::record::{compress, CONVERTER_PATH};
use topics_server_voice_call::session::{live_url, Connector, Effect, LiveSession, LiveSocket, SayOnce, SayStep, SessionOptions, OPEN_TIMEOUT_MS, SAY_TIMEOUT_MS};
use topics_server_voice_call::whisper::{whisper_request, whisper_response};
use topics_server_voice_call::{brain, Line};

use super::http::{multipart, FilePart, HttpRequest};
use super::{device_still_owner, lock, BrainPort, VoiceCalls};

/// How often a running call asks whether its device may still hold it.
pub const DEVICE_CHECK_MS: u64 = 1000;
/// `closeDeviceSockets`.
pub const DEVICE_REVOKED: (u16, &str) = (4003, "device revoked");
/// An outcome on behalf waits this long for the words still in whisper.
const EPILOGUE_MS: u64 = 3000;

/// Opens a WebSocket to Gemini Live. [`Gemini`] outside of tests.
pub trait LineDialer: Send + Sync {
    fn dial(&self, url: String) -> Thread;
}

/// The relay's WebSocket client, the one this crate can reach. It adds its own
/// proof header, empty here.
pub struct Gemini;

impl LineDialer for Gemini {
    fn dial(&self, url: String) -> Thread {
        WebSocketDialer.dial(url, String::new())
    }
}

#[allow(dead_code)]
pub enum Out {
    Text(String),
    Binary(Vec<u8>),
    Close(u16, String),
}

/// Where the frames go, and how much audio still waits on the socket: the writer
/// subtracts from `queued` what it has sent.
pub struct Socket {
    pub out: mpsc::UnboundedSender<Out>,
    pub queued: Arc<AtomicUsize>,
}

/// Ends one call from outside.
#[derive(Clone)]
pub struct Hangup(mpsc::UnboundedSender<Msg>);

impl Hangup {
    pub fn revoke(&self) {
        let _ = self.0.send(Msg::Revoked);
    }
}

pub enum Msg {
    Revoked,
    Line { line: Line, conn: u64, event: Incoming },
    OpenTimeout { line: Line, conn: u64 },
    Reconnect { line: Line },
    Whisper { job: u64, body: Option<Vec<u8>> },
    Quick { job: u64, line: Option<String> },
    Think { job: u64, reply: Result<String, String> },
    HandoffTimeout(String),
    Compressed(String),
    Epilogue,
}

struct LiveLine {
    out: mpsc::UnboundedSender<Outgoing>,
    open: Arc<AtomicBool>,
}

impl LiveSocket for LiveLine {
    fn send(&mut self, data: &str) -> Result<(), ()> {
        self.out.send(Outgoing::Text(data.to_string())).map_err(|_| ())
    }
    fn close(&mut self) {
        self.open.store(false, Ordering::SeqCst);
        let _ = self.out.send(Outgoing::Close(Some((1000, String::new()))));
    }
    fn is_open(&self) -> bool {
        self.open.load(Ordering::SeqCst)
    }
}

struct LineConnector {
    dialer: Arc<dyn LineDialer>,
    tx: mpsc::UnboundedSender<Msg>,
    line: Line,
}

impl Connector for LineConnector {
    type Socket = LiveLine;
    fn connect(&mut self, url: &str, conn: u64) -> Result<LiveLine, ()> {
        let mut thread = self.dialer.dial(url.to_string());
        let open = Arc::new(AtomicBool::new(false));
        let (flag, tx, line) = (open.clone(), self.tx.clone(), self.line);
        tokio::spawn(async move {
            while let Some(event) = thread.incoming.recv().await {
                match &event {
                    Incoming::Open => flag.store(true, Ordering::SeqCst),
                    Incoming::Closed => flag.store(false, Ordering::SeqCst),
                    Incoming::Text(_) => {}
                }
                if tx.send(Msg::Line { line, conn, event }).is_err() {
                    break;
                }
            }
        });
        Ok(LiveLine { out: thread.outgoing, open })
    }
}

struct Host {
    state: Arc<VoiceCalls>,
    env: HashMap<String, String>,
    voice_home: PathBuf,
    brain: Option<Arc<BrainPort>>,
    brain_provider: String,
    brain_model: String,
    brain_effort: String,
    socket: Socket,
    tx: mpsc::UnboundedSender<Msg>,
    lines: HashMap<Line, LiveSession<LineConnector>>,
    /// what the lines asked for, applied once the current step is over
    effects: VecDeque<(Line, Vec<Effect>)>,
    started: Instant,
    /// the call asked to close the socket
    closing: bool,
    compressing: bool,
}

impl Host {
    fn after(&self, ms: u64, msg: Msg) {
        let tx = self.tx.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(ms)).await;
            let _ = tx.send(msg);
        });
    }

    fn http(&self, request: HttpRequest, msg: impl FnOnce(Option<Vec<u8>>) -> Msg + Send + 'static) {
        let (answer, tx) = (self.state.http.send(request), self.tx.clone());
        tokio::spawn(async move {
            // Bun reads the body whatever the status: an error body has no words in it
            let body = answer.await.ok().map(|a| a.body);
            let _ = tx.send(msg(body));
        });
    }

    fn key(&self, name: &str) -> String {
        self.env.get(name).map(|v| v.trim().to_string()).unwrap_or_default()
    }
}

impl BridgeHost for Host {
    fn now(&self) -> f64 {
        self.started.elapsed().as_secs_f64() * 1000.0
    }

    fn wall_ms(&self) -> f64 {
        topics_server_core::js::now_ms() as f64
    }

    fn new_id(&mut self) -> String {
        let word = || std::collections::hash_map::RandomState::new().build_hasher().finish();
        let hex = format!("{:016x}{:016x}", word(), word());
        format!("{}-{}-4{}-a{}-{}", &hex[..8], &hex[8..12], &hex[13..16], &hex[17..20], &hex[20..32])
    }

    fn send_text(&mut self, text: String) {
        let _ = self.socket.out.send(Out::Text(text));
    }

    fn send_binary(&mut self, bytes: Vec<u8>) -> bool {
        let size = bytes.len();
        self.socket.queued.fetch_add(size, Ordering::SeqCst);
        self.socket.out.send(Out::Binary(bytes)).is_ok()
    }

    fn close_socket(&mut self, code: u16, reason: &str) {
        self.closing = true;
        let _ = self.socket.out.send(Out::Close(code, reason.to_string()));
    }

    fn buffered_amount(&self) -> usize {
        self.socket.queued.load(Ordering::SeqCst)
    }

    fn open_line(&mut self, line: Line, options: SessionOptions) {
        let connector = LineConnector { dialer: self.state.dialer.clone(), tx: self.tx.clone(), line };
        let (session, effects) = LiveSession::new(options, connector);
        self.lines.insert(line, session);
        self.effects.push_back((line, effects));
    }

    fn line_send(&mut self, line: Line, cmd: Cmd) {
        if let Some(session) = self.lines.get_mut(&line) {
            session.send(cmd);
        }
    }

    fn line_close(&mut self, line: Line) {
        if let Some(mut session) = self.lines.remove(&line) {
            session.close();
        }
    }

    fn whisper(&mut self, job: u64, pcm: Vec<i16>) {
        let request = whisper_request(&self.key("GROQ_API_KEY"), None, &pcm);
        let fields: Vec<(&str, &str)> = request.fields.iter().map(|(n, v)| (*n, v.as_str())).collect();
        let (content_type, body) = multipart(&fields, FilePart { name: "file", filename: "phrase.wav", mime: "audio/wav", bytes: &request.wav }, &[]);
        let call = HttpRequest::post(request.url, body, request.timeout_ms)
            .header("content-type", content_type)
            .header("authorization", request.authorization);
        self.http(call, move |body| Msg::Whisper { job, body });
    }

    fn quick(&mut self, job: u64, system: String, user: String) {
        let model = voice_settings(|k| self.env.get(k).cloned()).quick_model;
        let request = brain::quick_request(&self.key("GROQ_API_KEY"), &model, &system, &user);
        let call = HttpRequest::post(request.url, request.body.to_string().into_bytes(), request.timeout_ms)
            .header("content-type", "application/json")
            .header("authorization", request.authorization);
        self.http(call, move |body| Msg::Quick { job, line: brain::quick_response(body.as_deref()) });
    }

    fn think(&mut self, job: u64, system: String, user: String) {
        let tx = self.tx.clone();
        let reply = self.brain.as_ref().map(|b| {
            b.0.complete(self.brain_provider.clone(), system, user, brain::think_options(&self.brain_model, &self.brain_effort))
        });
        tokio::spawn(async move {
            let reply = match reply {
                Some(reply) => tokio::time::timeout(Duration::from_millis(brain::THINK_MAX_MS), reply)
                    .await
                    .unwrap_or_else(|_| Err("timeout".into())),
                None => Err("not wired: server-providers::complete".into()),
            };
            let _ = tx.send(Msg::Think { job, reply });
        });
    }

    fn arm_handoff_timer(&mut self, id: &str, ms: u64) {
        self.after(ms, Msg::HandoffTimeout(id.to_string()));
    }

    fn compress(&mut self, wav: String) {
        self.compressing = true;
        let tx = self.tx.clone();
        tokio::task::spawn_blocking(move || {
            let converter = |argv: &[String]| {
                let Some((program, args)) = argv.split_first() else { return false };
                let null = std::process::Stdio::null;
                let Ok(mut child) = std::process::Command::new(program).args(args).stdout(null()).stderr(null()).spawn() else { return false };
                let started = Instant::now();
                loop {
                    match child.try_wait() {
                        Ok(Some(status)) => return status.success(),
                        Ok(None) if started.elapsed() < Duration::from_secs(120) => std::thread::sleep(Duration::from_millis(100)),
                        _ => {
                            let _ = child.kill();
                            let _ = child.wait();
                            return false;
                        }
                    }
                }
            };
            let path = compress(&wav, converter, Path::new(CONVERTER_PATH).exists());
            let _ = tx.send(Msg::Compressed(path));
        });
    }

    fn note(&mut self, line: &str) {
        eprintln!("{line}");
    }

    fn fillers(&mut self, settings: &VoiceSettings, vocabulary: &[String]) -> Vec<Vec<i16>> {
        let dir = filler_dir(&self.voice_home, &settings.voice);
        let have = load_fillers(&dir);
        if have.len() < FILLER_LINES.len() && self.state.filling.begin() {
            let (state, settings, vocabulary) = (self.state.clone(), settings.clone(), vocabulary.to_vec());
            tokio::spawn(async move {
                fill(&state, &settings, vocabulary, &dir).await;
                state.filling.done();
            });
        }
        have
    }

    fn previous_call(&mut self, who: &str, window_ms: f64) -> Option<PreviousCall> {
        let now = self.wall_ms();
        lock(&self.state.memory).previous(who, now, window_ms)
    }

    fn remember_call(&mut self, who: &str, lines: Vec<String>, dropped: bool) {
        let now = self.wall_ms();
        lock(&self.state.memory).remember(who, &lines, dropped, now);
    }
}

/// `sayOnce`: one line in the voice of the calls, on a socket of its own.
async fn say(state: &VoiceCalls, settings: &VoiceSettings, vocabulary: Vec<String>, line: &str) -> Option<Vec<i16>> {
    let voice = topics_server_voice_call::gemini::VoiceOptions { voice: settings.voice.clone(), vocabulary, thinking_level: settings.thinking_level.clone() };
    let mut once = SayOnce::new(&settings.model, &voice, line);
    let mut thread = state.dialer.dial(live_url(&settings.gemini_key));
    let spoken = async {
        while let Some(event) = thread.incoming.recv().await {
            match event {
                Incoming::Open => thread.outgoing.send(Outgoing::Text(once.hello())).ok()?,
                Incoming::Text(text) => {
                    for step in once.message(text.as_bytes()) {
                        match step {
                            SayStep::Send(data) => thread.outgoing.send(Outgoing::Text(data)).ok()?,
                            SayStep::Done(audio) => return audio,
                            SayStep::Wait => {}
                        }
                    }
                }
                Incoming::Closed => return None,
            }
        }
        None
    };
    let audio = tokio::time::timeout(Duration::from_millis(SAY_TIMEOUT_MS), spoken).await.ok().flatten();
    let _ = thread.outgoing.send(Outgoing::Close(Some((1000, String::new()))));
    audio
}

/// Makes the missing fillers, for the next calls.
async fn fill(state: &VoiceCalls, settings: &VoiceSettings, vocabulary: Vec<String>, dir: &Path) {
    let mut made = HashMap::new();
    for (i, line) in FILLER_LINES.iter().enumerate() {
        if !dir.join(format!("{i}.pcm")).exists() {
            if let Some(audio) = say(state, settings, vocabulary.clone(), line).await {
                made.insert(*line, audio);
            }
        }
    }
    if let Err(error) = make_fillers(dir, |line| made.remove(line), |note| eprintln!("{note}")) {
        eprintln!("voce: intercalari non salvati ({error})");
    }
}

/// `deviceTimeZone()`: the setting, else `$TZ`, else the system link, else UTC.
async fn time_zone(db: &Db) -> String {
    let chosen = db.read(|c| c.query_row("SELECT time_zone FROM app_settings LIMIT 1", [], |r| r.get::<_, Option<String>>(0))).await;
    if let Some(zone) = chosen.ok().flatten().filter(|z| !z.trim().is_empty()) {
        return zone.trim().to_string();
    }
    let from_env = std::env::var("TZ").ok().map(|z| z.trim().trim_start_matches(':').to_string()).filter(|z| !z.is_empty());
    let from_link = || std::fs::read_link("/etc/localtime").ok()?.to_str()?.rsplit_once("zoneinfo/").map(|(_, name)| name.to_string());
    from_env.or_else(from_link).unwrap_or_else(|| "UTC".into())
}

/// `false` once the device is revoked, demoted or gone. A database that cannot be
/// read several times in a row ends the call too: nobody can say it may go on.
struct Watch {
    db: Db,
    device: Option<String>,
    failures: u32,
}

impl Watch {
    async fn allowed(&mut self) -> bool {
        // this computer and its daemon token are not a device: nothing to revoke
        let Some(device) = self.device.clone() else { return true };
        match self.db.read(move |c| device_still_owner(c, &device)).await {
            Ok(allowed) => {
                self.failures = 0;
                allowed
            }
            Err(error) => {
                self.failures += 1;
                eprintln!("voce: cannot check the device of a call: {error}");
                self.failures < 5
            }
        }
    }
}

/// Applies what the lines asked for and hands the call its due, until nothing is left.
fn settle(session: &mut VoiceBridgeSession<Host>) {
    loop {
        if let Some(call) = session.call_mut() {
            while call.run_reinjected() {}
        }
        session.after_call();
        let Some((line, effects)) = session.host_mut().and_then(|h| h.effects.pop_front()) else { break };
        for effect in effects {
            match effect {
                Effect::Event(event) => {
                    if let Some(call) = session.call_mut() {
                        match line {
                            Line::Main => call.on_gemini(event),
                            Line::Mouth => call.on_mouth(event),
                        }
                    }
                }
                Effect::ArmOpenTimer { conn } => {
                    if let Some(host) = session.host_mut() {
                        host.after(OPEN_TIMEOUT_MS, Msg::OpenTimeout { line, conn });
                    }
                }
                Effect::Retry { delay_ms } => {
                    if let Some(host) = session.host_mut() {
                        host.after(delay_ms, Msg::Reconnect { line });
                    }
                }
                Effect::Note(note) => eprintln!("{note}"),
            }
        }
        // what waited for the session leaves after the call heard it is ready
        if let Some(live) = session.host_mut().and_then(|h| h.lines.get_mut(&line)) {
            live.flush_waiting();
        }
    }
}

fn line_message(session: &mut VoiceBridgeSession<Host>, line: Line, conn: u64, event: Incoming) {
    let Some(host) = session.host_mut() else { return };
    let Some(live) = host.lines.get_mut(&line) else { return };
    let effects = match event {
        Incoming::Open => live.socket_open(conn),
        Incoming::Text(text) => live.socket_message(conn, text.as_bytes()),
        // the client reports no close code
        Incoming::Closed => live.socket_closed(conn, 0, ""),
    };
    host.effects.push_back((line, effects));
}

pub enum Frame {
    Text(String),
    Binary(Vec<u8>),
}

fn on_message(session: &mut VoiceBridgeSession<Host>, message: Msg) {
    match message {
        Msg::Revoked => {}
        Msg::Line { line, conn, event } => line_message(session, line, conn, event),
        Msg::OpenTimeout { line, conn } => {
            if let Some(host) = session.host_mut() {
                if let Some(effects) = host.lines.get_mut(&line).map(|l| l.open_timeout(conn)) {
                    host.effects.push_back((line, effects));
                }
            }
        }
        Msg::Reconnect { line } => {
            if let Some(host) = session.host_mut() {
                if let Some(effects) = host.lines.get_mut(&line).map(|l| l.reconnect()) {
                    host.effects.push_back((line, effects));
                }
            }
        }
        Msg::Whisper { job, body } => {
            if let Some(call) = session.call_mut() {
                call.whisper_done(job, whisper_response(body.as_deref()));
            }
        }
        Msg::Quick { job, line } => {
            if let Some(call) = session.call_mut() {
                call.quick_done(job, line);
            }
        }
        Msg::Think { job, reply } => {
            if let Some(call) = session.call_mut() {
                call.think_done(job, brain::think_result(reply.as_deref().map_err(String::as_str)));
            }
        }
        Msg::HandoffTimeout(id) => session.handoff_timeout(&id),
        Msg::Compressed(path) => {
            if let Some(host) = session.host_mut() {
                host.compressing = false;
            }
            session.compressed(path);
        }
        Msg::Epilogue => {
            if let Some(call) = session.call_mut() {
                call.epilogue_timeout();
            }
        }
    }
}

/// Runs one call until it is over and everything it owes is done.
pub async fn serve(
    state: Arc<VoiceCalls>,
    db: Db,
    brain: Option<Arc<BrainPort>>,
    device: Option<String>,
    mut inbound: mpsc::Receiver<Frame>,
    socket: Socket,
) {
    let mut watch = Watch { db: db.clone(), device: device.clone(), failures: 0 };
    // revoked between the gate and the upgrade
    if !watch.allowed().await {
        let _ = socket.out.send(Out::Close(DEVICE_REVOKED.0, DEVICE_REVOKED.1.into()));
        return;
    }
    let env = (state.env)();
    let get = |k: &str| env.get(k).cloned();
    let settings = voice_settings(get);
    let home = env.get("TOPICS_HOME").map(|h| h.trim()).filter(|h| !h.is_empty()).map(PathBuf::from).unwrap_or_else(dirs::topics_home);
    let voice_home = home.join("voice");
    let available = brain.as_ref().is_some_and(|b| b.0.available(&settings.brain_provider));
    if !settings.brain_model.is_empty() && brain.is_none() {
        eprintln!("[voice] not wired: server-providers::complete (no BrainPort): Gemini thinks alone");
    }
    let setup = BridgeSetup { settings: settings.clone(), voice_home: voice_home.clone(), brain_available: available, device_time_zone: time_zone(&db).await };

    let (tx, mut messages) = mpsc::unbounded_channel();
    let id = state.next.fetch_add(1, Ordering::SeqCst);
    lock(&state.live).insert(id, (device, Hangup(tx.clone())));

    let host = Host {
        state: state.clone(),
        env,
        voice_home,
        brain,
        brain_provider: settings.brain_provider,
        brain_model: settings.brain_model,
        brain_effort: settings.brain_effort,
        socket,
        tx,
        lines: HashMap::new(),
        effects: VecDeque::new(),
        started: Instant::now(),
        closing: false,
        compressing: false,
    };
    let mut session = VoiceBridgeSession::new(host);
    let mut clock: Option<Clock> = None;
    let mut checks = tokio::time::interval(Duration::from_millis(DEVICE_CHECK_MS));
    checks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // the socket is gone: by the peer, by a revoke, or closed by the call itself
    let mut gone = false;
    let mut epilogue = false;

    loop {
        let now = session.host_mut().map_or(0.0, |h| h.now());
        let running = session.call_mut().map(|c| (c.is_ended(), c.outcome().is_some()));
        if matches!(running, Some((false, _))) && clock.is_none() {
            clock = Some(Clock::new(now));
        }
        if matches!(running, Some((true, false))) && !epilogue {
            epilogue = true;
            if let Some(host) = session.host_mut() {
                host.after(EPILOGUE_MS, Msg::Epilogue);
            }
        }
        let busy = session.host_mut().is_some_and(|h| h.compressing);
        if gone && !matches!(running, Some((_, false))) && !busy {
            break;
        }
        let ticking = clock.is_some() && matches!(running, Some((false, _)));
        let wait = clock.as_ref().map_or(0.0, |c| c.wait(now));

        let mut close = false;
        tokio::select! {
            frame = inbound.recv(), if !gone => match frame {
                Some(Frame::Text(text)) => session.on_text(&text, &setup),
                Some(Frame::Binary(bytes)) => session.on_binary(&bytes),
                None => close = true,
            },
            Some(message) = messages.recv() => match message {
                Msg::Revoked if !gone => {
                    close = true;
                    revoke(&mut session);
                }
                other => on_message(&mut session, other),
            },
            _ = checks.tick(), if !gone => {
                if !watch.allowed().await {
                    close = true;
                    revoke(&mut session);
                }
            }
            _ = tokio::time::sleep(Duration::from_secs_f64(wait / 1000.0)), if ticking => {
                let now = session.host_mut().map_or(0.0, |h| h.now());
                let due = clock.as_mut().map_or(0, |c| c.due(now));
                for _ in 0..due {
                    if let Some(call) = session.call_mut() {
                        call.tick();
                        while call.run_reinjected() {}
                    }
                }
            }
        }
        settle(&mut session);
        // whoever closed it, the call hears it once: `ws.close` runs `onClose` in Bun
        if !gone && (close || session.host_mut().is_some_and(|h| h.closing)) {
            gone = true;
            session.on_close();
            settle(&mut session);
        }
    }
    lock(&state.live).remove(&id);
}

/// The device lost its right to the call: close first, so nothing more is sent
/// to it, then end the call.
fn revoke(session: &mut VoiceBridgeSession<Host>) {
    eprintln!("voce: call closed, {}", DEVICE_REVOKED.1);
    if let Some(host) = session.host_mut() {
        host.close_socket(DEVICE_REVOKED.0, DEVICE_REVOKED.1);
    }
}
