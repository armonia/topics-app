//! The audio of a call (`audio/pcm.ts`). The phone speaks 16 kHz in 60 ms
//! frames, Gemini listens at 16 kHz and answers at 24 kHz: here are the rate
//! change, the queue of what the assistant still has to say and the voice
//! detector that decides what reaches Gemini. Every threshold was set by a real call.

use std::collections::VecDeque;

/// Samples in one frame of the call logic: 60 ms at 16 kHz.
pub const FRAME: usize = 960;
pub const FRAME_MS: usize = 60;

/// PCM16 little endian; a trailing odd byte is dropped.
pub fn i16_from_le(bytes: &[u8]) -> Vec<i16> {
    bytes.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]])).collect()
}

pub fn i16_to_le(samples: &[i16]) -> Vec<u8> {
    samples.iter().flat_map(|s| s.to_le_bytes()).collect()
}

/// Round half away from zero, then a saturating cast (NaN becomes 0).
pub fn to_i16(x: f64) -> i16 {
    x.round() as i16
}

const TAPS: usize = 32;

/// 24 to 16 kHz: the ratio is 3:2, so two fixed low-pass filters are enough.
pub struct Resampler {
    phases: [[f64; TAPS]; 2],
    hist: Vec<f64>,
    /// position of the next output sample, in half input samples from the start of `hist`
    pos: usize,
}

impl Default for Resampler {
    fn default() -> Self {
        Self::new()
    }
}

impl Resampler {
    pub fn new() -> Self {
        let cut = 7000.0 / 24000.0;
        let half = (TAPS / 2) as f64;
        let pi = std::f64::consts::PI;
        let kernel = |x: f64| -> f64 {
            let low_pass = if x.abs() < 1e-6 { 2.0 * cut } else { (2.0 * pi * cut * x).sin() / (pi * x) };
            let n = (x + half) / (2.0 * half);
            let w = 0.42 - 0.5 * (2.0 * pi * n).cos() + 0.08 * (4.0 * pi * n).cos();
            if (0.0..=1.0).contains(&n) {
                low_pass * w
            } else {
                0.0
            }
        };
        let build = |offset: f64| -> [f64; TAPS] {
            let mut k = [0.0; TAPS];
            for (i, c) in k.iter_mut().enumerate() {
                *c = kernel(i as f64 - half + 1.0 - offset);
            }
            let sum: f64 = k.iter().fold(0.0, |a, c| a + c);
            for c in &mut k {
                *c /= sum;
            }
            k
        };
        Self { phases: [build(0.0), build(0.5)], hist: vec![0.0; TAPS], pos: 2 * TAPS }
    }

    /// 24 kHz samples in, 16 kHz samples out.
    pub fn push(&mut self, input: &[i16]) -> Vec<i16> {
        self.hist.extend(input.iter().map(|s| f64::from(*s)));
        let mut out = Vec::with_capacity(input.len() * 2 / 3 + 1);
        while self.pos >> 1 < self.hist.len() {
            let start = (self.pos >> 1) + 1 - TAPS;
            let phase = &self.phases[self.pos & 1];
            let mut sum = 0.0;
            for (c, s) in phase.iter().zip(&self.hist[start..start + TAPS]) {
                sum += c * s;
            }
            out.push(to_i16(sum));
            self.pos += 3;
        }
        let keep_from = (self.pos >> 1).saturating_sub(TAPS - 1).min(self.hist.len());
        self.hist.drain(..keep_from);
        self.pos -= 2 * keep_from;
        out
    }
}

/// Rebuilds 960-sample frames from the pieces the phone sends, of any length.
#[derive(Default)]
pub struct FrameBuilder {
    audio: Vec<i16>,
}

impl FrameBuilder {
    pub fn push(&mut self, f: &[i16]) -> Vec<Vec<i16>> {
        self.audio.extend_from_slice(f);
        let whole = self.audio.len() / FRAME * FRAME;
        let out = self.audio[..whole].chunks(FRAME).map(<[i16]>::to_vec).collect();
        self.audio.drain(..whole);
        out
    }
}

/// What the assistant still has to say, at 16 kHz: one frame every 60 ms.
#[derive(Default)]
pub struct PlaybackQueue {
    queue: VecDeque<i16>,
    /// Gemini's turn is over: the last piece, even a short one, goes out padded with silence
    pub turn_done: bool,
}

impl PlaybackQueue {
    pub fn push(&mut self, samples: &[i16]) {
        self.turn_done = false;
        self.queue.extend(samples);
    }

    /// Empties the queue and says how many samples were still in it.
    pub fn clear(&mut self) -> usize {
        let n = self.queue.len();
        self.queue = VecDeque::new();
        n
    }

    pub fn is_playing(&self) -> bool {
        !self.queue.is_empty()
    }

    pub fn queued_ms(&self) -> usize {
        self.queue.len() * 1000 / 16000
    }

    /// The next frame to send; `None` is silence.
    pub fn next_frame(&mut self) -> Option<Vec<i16>> {
        let len = self.queue.len();
        if len >= FRAME || (self.turn_done && len > 0) {
            let mut f: Vec<i16> = self.queue.drain(..len.min(FRAME)).collect();
            f.resize(FRAME, 0);
            return Some(f);
        }
        None
    }
}

/// Level of a frame in dB relative to full scale (digital silence = -100), at `f32` precision.
pub fn level_db(frame: &[i16]) -> f64 {
    if frame.is_empty() {
        return -100.0;
    }
    let sum = frame.iter().fold(0.0, |a, s| a + f64::from(*s) * f64::from(*s));
    let rms = (sum / frame.len() as f64).sqrt() / 32768.0;
    if rms <= 1e-5 {
        -100.0
    } else {
        f64::from((20.0 * rms.log10()) as f32)
    }
}

/// What to do with the frame that just arrived from the caller.
pub enum Gate {
    Closed,
    /// send these frames (when opening, also the 300 ms before)
    Send(Vec<Vec<i16>>),
    /// the phrase is over: the last tail piece is sent, then `audioStreamEnd`
    End(Vec<i16>),
}

const PRE_FRAMES: usize = 5;
pub const TRAILING_FRAMES: u32 = 17;
const FLOOR_FRAMES: usize = 50;
const OVER_FLOOR_DB: f64 = 12.0;
const MIN_VOICE_DB: f64 = -48.0;
/// Interrupting takes a real voice, not the assistant's own echo: mean energy over this.
pub const BARGE_MIN_DB: f64 = -30.0;

/// The voice detector on the caller's phone: voice is 12 dB over the floor and
/// over -48 dBFS; the floor is the lowest frame of the last 3 s.
pub struct Vad {
    levels: VecDeque<f64>,
    pre: Vec<Vec<i16>>,
    open: bool,
    quiet_run: u32,
    /// frames with voice in a row
    pub voiced_run: u32,
}

impl Default for Vad {
    fn default() -> Self {
        Self::new()
    }
}

impl Vad {
    pub fn new() -> Self {
        Self { levels: std::iter::repeat_n(-60.0, FLOOR_FRAMES).collect(), pre: Vec::new(), open: false, quiet_run: 0, voiced_run: 0 }
    }

    pub fn is_open(&self) -> bool {
        self.open
    }

    fn floor(&self) -> f64 {
        self.levels.iter().copied().fold(f64::INFINITY, f64::min)
    }

    /// (level of the last frame, floor) in dBFS.
    pub fn levels_db(&self) -> (f64, f64) {
        (self.levels.back().copied().unwrap_or(-90.0), self.floor())
    }

    /// Closes the gate without forgetting the floor.
    pub fn close_gate(&mut self) {
        self.open = false;
        self.quiet_run = 0;
        self.voiced_run = 0;
        self.pre.clear();
    }

    /// The caller really talks over the assistant: `n` voiced frames in a row, loud enough.
    pub fn barges(&self, n: u32) -> bool {
        if n == 0 || self.voiced_run < n {
            return false;
        }
        let power = self.levels.iter().rev().take(n as usize).fold(0.0, |a, l| a + 10f64.powf(l / 10.0)) / f64::from(n);
        10.0 * power.log10() > BARGE_MIN_DB
    }

    /// frames of silence since the last voice, with the gate open
    pub fn quiet(&self) -> u32 {
        self.quiet_run
    }

    pub fn push(&mut self, frame: &[i16]) -> Gate {
        let db = level_db(frame);
        self.levels.pop_front();
        self.levels.push_back(db);
        let voice = db > MIN_VOICE_DB && db > self.floor() + OVER_FLOOR_DB;
        self.voiced_run = if voice { self.voiced_run.saturating_add(1) } else { 0 };
        if !self.open {
            if voice {
                self.open = true;
                self.quiet_run = 0;
                let mut frames = std::mem::take(&mut self.pre);
                frames.push(frame.to_vec());
                return Gate::Send(frames);
            }
            self.pre.push(frame.to_vec());
            if self.pre.len() > PRE_FRAMES {
                self.pre.remove(0);
            }
            return Gate::Closed;
        }
        self.quiet_run = if voice { 0 } else { self.quiet_run + 1 };
        if self.quiet_run >= TRAILING_FRAMES {
            self.open = false;
            self.quiet_run = 0;
            return Gate::End(frame.to_vec());
        }
        Gate::Send(vec![frame.to_vec()])
    }
}
