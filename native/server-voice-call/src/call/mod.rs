//! A phone call with the assistant (`call.ts`, `call-state.ts`, `call-audio.ts`)
//! as a synchronous state machine. The caller's voice goes to Gemini only when
//! they speak; Gemini's voice goes back to the phone one 60 ms frame per tick,
//! and the interruption is decided here.
//!
//! What the Bun server does with promises is split in two: the call asks its
//! [`CallPort`] for something with a job number, and the host later reports the
//! result with the matching `*_done` method. Every method returns at once.
//!
//! - `state.rs`: the moves every handler shares (cut, anchor, ask, the hint);
//! - `audio.rs`: the clock and the other side's audio;
//! - `events.rs`: Gemini, its tools, whisper, the brain, the end.

mod audio;
mod events;
mod state;

use crate::brain::{self, Dialog};
use crate::gemini::{Cmd, GeminiEvent, VoiceOptions, Usage};
use crate::gemini_session_options as session_options;
use crate::memory::PreviousCall;
use crate::natural::{Ambience, Stretch};
use crate::pcm::{FrameBuilder, PlaybackQueue, Resampler, Vad};
use crate::prompts::{self, Direction, LastThought, VoicePersona};
use crate::record::Recorder;
use crate::rules::verso_of;
use crate::session::SessionOptions;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};

/// The two Gemini sessions of a call: the one that talks and the "mouth" that says the quick lines.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Line {
    Main,
    Mouth,
}

/// Everything a call asks of the outside world. None of these may call back into the call.
pub trait CallPort {
    /// monotonic milliseconds
    fn now(&self) -> f64;
    fn open(&mut self, line: Line, options: SessionOptions);
    fn send(&mut self, line: Line, cmd: Cmd);
    fn close(&mut self, line: Line);
    /// answer with `Call::whisper_done`
    fn whisper(&mut self, job: u64, pcm: Vec<i16>);
    /// one line of the quick voice; answer with `Call::quick_done`
    fn quick(&mut self, job: u64, system: String, user: String);
    /// the brain; answer with `Call::think_done`
    fn think(&mut self, job: u64, system: String, user: String);
    /// a job for the agent; answer with `Call::handoff_done`
    fn handoff(&mut self, job: u64, task: String);
    /// one 60 ms frame to the phone; false = the audio is closed
    fn to_peer(&mut self, chunk: &[i16]) -> bool;
    /// the phone side is behind: a voiced frame waits for the next tick
    fn backlogged(&mut self) -> bool {
        false
    }
    /// a line of the call log
    fn log(&mut self, event: &str, data: Value);
}

/// How the call is wired.
#[derive(Debug, Clone, Default)]
pub struct CallConfig {
    pub key: String,
    pub model: String,
    pub voice: VoiceOptions,
    pub speaks_while_thinking: bool,
    /// a second opinion on the phrases is available
    pub whisper: bool,
    pub quick: bool,
    /// the brain is available
    pub think: bool,
    /// "sabato 14/11/2026, 18:05": now, as the prompts say it
    pub spoken_now: String,
    pub debug: bool,
}

#[derive(Debug, Clone)]
pub struct CallSpec {
    pub id: String,
    pub persona: VoicePersona,
    pub direction: Direction,
    /// where to record the call; `None` = no recording
    pub record: Option<String>,
    /// group call: the assistant speaks only when called
    pub group: bool,
    pub speed: f64,
    /// fillers with the same voice, PCM at 16 kHz
    pub fillers: Vec<Vec<i16>>,
    /// the call of a few minutes before with the same person
    pub previous: Option<PreviousCall>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CallOutcome {
    pub reason: String,
    /// the assistant closes it: it is up to us to tell the other phone
    pub ours: bool,
    pub answered: bool,
    pub talk_s: f64,
    pub turns: u32,
    pub handoffs: u32,
    pub usage: Usage,
    /// call on behalf: the outcome Gemini gave when closing
    pub report: Option<String>,
    /// everything the other side said
    pub heard: String,
    pub recording: Option<String>,
    pub speed: f64,
}

struct Ask {
    id: String,
    round: u64,
    phrase: String,
    seq: u64,
}

/// What to do with a whisper result when it comes back.
enum Heard {
    /// a phrase of the caller
    Phrase(u64),
    /// the last phrase of a call on behalf, waited for before the outcome
    Final(u64),
    /// is the sound over the assistant words?
    Check(u64),
    /// what was said over the greeting
    Late { frames: Vec<Vec<i16>>, in_greeting: bool, asked: bool },
}

enum Quick {
    Ack { round: u64, t0: f64 },
    Progress,
}

struct Question {
    id: String,
    round: u64,
    phrase: String,
    t0: f64,
}

/// The answer to the ask tool, sent once the handoff it needed has gone.
struct Answer {
    id: String,
    round: u64,
    say: String,
}

enum Handoff {
    /// Gemini's own handoff tool
    Tool { id: String, name: String, task: String },
    /// the brain's job
    Thought { task: String, answer: Answer },
    /// the brain failed: the phrase goes to the agent's chat
    Fallback { id: String, task: String, reply: String },
}

#[derive(Default)]
struct Jobs {
    next: u64,
    whisper: HashMap<u64, Heard>,
    quick: HashMap<u64, Quick>,
    think: HashMap<u64, Question>,
    handoff: HashMap<u64, Handoff>,
}

impl Jobs {
    fn id(&mut self) -> u64 {
        self.next += 1;
        self.next
    }
}

pub struct Call<P: CallPort> {
    spec: CallSpec,
    cfg: CallConfig,
    port: P,
    jobs: Jobs,

    ended: bool,
    outcome: Option<CallOutcome>,
    /// the end of a call on behalf waits for these whisper jobs
    ending: Option<(String, bool, HashSet<u64>)>,
    collecting: bool,

    brain_on: bool,
    brain_sys: String,
    dialog: Dialog,
    mouth_open: bool,

    /// the question in flight to the brain
    asking: Option<Ask>,
    asked_at: f64,
    mouth_live: bool,
    mouth_ready: bool,
    mouth_rs: Resampler,
    mouth_stretch: Stretch,
    /// the acknowledgement sent to the mouth: (round, when)
    mouth_wait: Option<(u64, f64)>,
    acked_round: u64,
    still_round: u64,
    ack_line: Option<(u64, String)>,
    ack_said: Option<(u64, String)>,
    step_line: Option<(String, f64)>,
    steps_seen: usize,
    progress_said: f64,
    progress_asking: bool,
    job_task: String,
    job_at: f64,
    ask_gen: u64,
    last_thought: Option<LastThought>,

    start: f64,
    answered_at: Option<f64>,
    opened: bool,
    speaks_first: bool,
    heard_after_answer: bool,
    /// outgoing: false until the greeting may start
    released: bool,
    greeted: bool,
    late_held: Option<Vec<Vec<i16>>>,
    addressed_until: Option<f64>,
    name_wait: Option<(f64, Vec<Vec<i16>>)>,
    text_turn: bool,
    named: bool,
    play_named: bool,
    vad: Vad,
    rs: Resampler,
    play: PlaybackQueue,
    chunks: FrameBuilder,
    stretch: Stretch,
    amb: Ambience,
    /// the phrase being said, as it goes to Gemini
    utt: Vec<i16>,
    prev_heard: String,
    prev_said: String,
    /// end of the last phrase: (when, how long, its number)
    end_at: Option<(f64, usize, u64)>,
    filler_at: Option<f64>,
    filler_n: usize,
    filler_armed: bool,
    utt_seq: u64,
    utt_voice: u64,
    answer_seq: u64,
    anchored: bool,
    clear_after_end: bool,
    /// the start of the answer held until whisper says what they said
    ear_wait: Option<(f64, Vec<Vec<i16>>)>,
    ear_checked: u64,
    deferred: Vec<(f64, GeminiEvent)>,
    deferred_ids: HashSet<String>,
    await_answer: Option<(f64, u64)>,
    last_gemini: f64,
    early_seq: u64,
    voiced_after_early: bool,
    /// interruption to confirm: (number, when, audio sent to whisper)
    check: Option<(u64, f64, bool)>,
    check_seq: u64,
    paused: bool,
    music_until: Option<f64>,
    leave: bool,
    wtext: Option<(u64, String)>,
    hinted: u64,
    whispered: Vec<(u64, String)>,
    held: VecDeque<Vec<i16>>,
    barged: bool,
    generating: bool,
    drop_rest: bool,
    pending_frame: Option<Vec<i16>>,
    last_voice: f64,
    spoke_at: Option<f64>,
    answer_done_at: f64,
    result_in_flight: Option<String>,
    replies: VecDeque<String>,
    reply_at: VecDeque<f64>,
    ask_built_at: f64,
    answer_due: Option<f64>,
    said_steps: Vec<String>,
    empty_seq: Option<u64>,
    reply_since: Option<f64>,
    turn_pcm: Vec<i16>,
    turn_id: u64,
    /// (phrase sent to whisper, its turn)
    turn_of: Vec<(u64, u64)>,
    hangup_asked: Option<f64>,
    hangup_when_said: bool,
    waiting_jobs: u32,
    heard: String,
    said: String,
    raw_said: String,
    answer_ms: f64,
    said_heard: Option<String>,
    last_sound: f64,
    asked_still_there: bool,
    job_notes: u32,
    job_note_at: f64,
    idle_bye: bool,
    out: CallOutcome,
    recorder: Option<Recorder>,
    open_text: String,
    reinjected: VecDeque<GeminiEvent>,
}

impl<P: CallPort> Call<P> {
    pub fn new(spec: CallSpec, cfg: CallConfig, port: P) -> Self {
        let now = port.now();
        let d = spec.direction.clone();
        let persona = spec.persona.clone();
        // the brain is for the owner alone on the phone: on behalf and in a group Gemini stays as it was
        let brain_on = !spec.group && !matches!(d, Direction::OnBehalf { .. }) && cfg.think;
        let speaks_first = matches!(d, Direction::Incoming | Direction::OnBehalf { callback: true, .. });
        let out = CallOutcome {
            reason: String::new(),
            ours: false,
            answered: false,
            talk_s: 0.0,
            turns: 0,
            handoffs: 0,
            usage: Usage::default(),
            report: None,
            heard: String::new(),
            recording: None,
            speed: spec.speed,
        };
        let speed = spec.speed;
        let mut c = Call {
            brain_on,
            brain_sys: brain::system(&persona, &cfg.spoken_now),
            asked_at: now,
            progress_said: now,
            job_at: now,
            start: now,
            last_gemini: now,
            last_voice: now,
            last_sound: now,
            answer_done_at: now,
            mouth_stretch: Stretch::new(speed),
            stretch: Stretch::new(speed),
            answered_at: speaks_first.then_some(now),
            speaks_first,
            out,
            jobs: Jobs::default(),
            ended: false,
            outcome: None,
            ending: None,
            collecting: false,
            dialog: Dialog::default(),
            mouth_open: false,
            asking: None,
            mouth_live: false,
            mouth_ready: false,
            mouth_rs: Resampler::new(),
            mouth_wait: None,
            acked_round: 0,
            still_round: 0,
            ack_line: None,
            ack_said: None,
            step_line: None,
            steps_seen: 0,
            progress_asking: false,
            job_task: String::new(),
            ask_gen: 0,
            last_thought: None,
            opened: false,
            heard_after_answer: false,
            released: false,
            greeted: false,
            late_held: None,
            addressed_until: None,
            name_wait: None,
            text_turn: false,
            named: false,
            play_named: false,
            vad: Vad::new(),
            rs: Resampler::new(),
            play: PlaybackQueue::default(),
            chunks: FrameBuilder::default(),
            amb: Ambience::default(),
            utt: Vec::new(),
            prev_heard: String::new(),
            prev_said: String::new(),
            end_at: None,
            filler_at: None,
            filler_n: 0,
            filler_armed: true,
            utt_seq: 0,
            utt_voice: 0,
            answer_seq: 0,
            anchored: false,
            clear_after_end: false,
            ear_wait: None,
            ear_checked: 0,
            deferred: Vec::new(),
            deferred_ids: HashSet::new(),
            await_answer: None,
            early_seq: 0,
            voiced_after_early: false,
            check: None,
            check_seq: 0,
            paused: false,
            music_until: None,
            leave: false,
            wtext: None,
            hinted: 0,
            whispered: Vec::new(),
            held: VecDeque::new(),
            barged: false,
            generating: false,
            drop_rest: false,
            pending_frame: None,
            spoke_at: None,
            result_in_flight: None,
            replies: VecDeque::new(),
            reply_at: VecDeque::new(),
            ask_built_at: 0.0,
            answer_due: None,
            said_steps: Vec::new(),
            empty_seq: None,
            reply_since: None,
            turn_pcm: Vec::new(),
            turn_id: 0,
            turn_of: Vec::new(),
            hangup_asked: None,
            hangup_when_said: false,
            waiting_jobs: 0,
            heard: String::new(),
            said: String::new(),
            raw_said: String::new(),
            answer_ms: 0.0,
            said_heard: None,
            asked_still_there: false,
            job_notes: 0,
            job_note_at: 0.0,
            idle_bye: false,
            recorder: None,
            open_text: String::new(),
            reinjected: VecDeque::new(),
            spec,
            cfg,
            port,
        };
        c.log("inizio", json!({ "verso": verso_of(&d, c.spec.group), "modello": c.cfg.model }));
        c.open_lines();
        if let Some(path) = c.spec.record.clone() {
            match Recorder::create(&path) {
                Ok(r) => c.recorder = Some(r),
                Err(e) => c.log("registrazione_fallita", json!({ "errore": e.to_string() })),
            }
        }
        let prev = if c.brain_on { c.spec.previous.clone() } else { None };
        let dropped = prev.as_ref().is_some_and(|p| p.dropped);
        if let Some(prev) = prev {
            let how = if prev.dropped { ", caduta senza saluti" } else { "" };
            c.dialog.lines.push(format!(
                "[La telefonata di {} minuti fa{how}: serve solo a capire il discorso. Ciò che lì era stato affidato non torna in questa telefonata: se lo chiede di nuovo, affidalo di nuovo]",
                crate::js::number(prev.ago_min)
            ));
            c.dialog.lines.extend(prev.lines);
            c.dialog.lines.push("[Questa telefonata]".into());
        }
        c.open_text = if c.spec.group { prompts::group_opening(&persona) } else { prompts::opening(&persona, &d, dropped) };
        // whoever does not know they are being recorded hears it at once
        if c.recorder.is_some() && matches!(d, Direction::OnBehalf { .. }) {
            c.open_text += &prompts::recorded_notice(&persona);
        }
        c
    }

    fn open_lines(&mut self) {
        let persona = &self.spec.persona;
        let d = &self.spec.direction;
        let cfg = &self.cfg;
        let mut instructions = if self.brain_on {
            prompts::voice_prompt(persona, &cfg.spoken_now, cfg.speaks_while_thinking)
        } else {
            format!("{}\n{}", prompts::system_prompt(persona, d, &cfg.spoken_now), prompts::identity(&cfg.model, persona))
        };
        if !matches!(d, Direction::OnBehalf { .. }) {
            instructions += &format!(
                "\nLa tua voce oggi va a velocità {}: se ti chiede di parlare più veloce o più piano chiama velocita, e poi conferma in due parole.",
                crate::js::to_fixed2(self.spec.speed)
            );
        }
        if self.spec.group {
            instructions += &format!("\n{}", prompts::group_prompt(persona));
        }
        let tools = if self.brain_on { prompts::voice_tools(persona, cfg.speaks_while_thinking) } else { prompts::tools(d, persona) };
        let main = session_options(cfg, instructions, tools);
        if self.brain_on {
            let mouth = session_options(cfg, brain::MOUTH.into(), Value::Array(Vec::new()));
            self.mouth_open = true;
            self.port.open(Line::Mouth, mouth);
        }
        self.port.open(Line::Main, main);
    }

    pub fn port(&self) -> &P {
        &self.port
    }

    pub fn port_mut(&mut self) -> &mut P {
        &mut self.port
    }

    pub fn is_ended(&self) -> bool {
        self.ended
    }

    /// The outcome, once the call is over (on behalf it may wait for whisper).
    pub fn outcome(&self) -> Option<&CallOutcome> {
        self.outcome.as_ref()
    }

    /// The dialog of this call and whether it dropped without a goodbye: the short memory for a call back.
    pub fn memory(&self) -> (Vec<String>, bool) {
        let from = self.dialog.lines.iter().rposition(|l| l == "[Questa telefonata]").map_or(0, |i| i + 1);
        let dropped = !self.out.ours && !self.leave && self.hangup_asked.is_none();
        let lines = if self.brain_on && self.answered_at.is_some() { self.dialog.lines[from..].to_vec() } else { Vec::new() };
        (lines, dropped)
    }

    fn now(&self) -> f64 {
        self.port.now()
    }

    fn log(&mut self, event: &str, data: Value) {
        self.port.log(event, data);
    }
}
