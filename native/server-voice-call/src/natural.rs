//! What makes the call sound natural (`audio/natural.ts`): the speed of the
//! voice without changing its pitch, the background of a room in place of
//! digital silence, and whisper's second opinion on what Gemini heard.

use crate::js::{self, re};
use crate::pcm::{i16_to_le, to_i16};
use std::collections::HashSet;

pub const DEFAULT_SPEED: f64 = 1.12;
pub const MIN_SPEED: f64 = 0.8;
pub const MAX_SPEED: f64 = 1.6;

pub fn clamp_speed(v: f64) -> f64 {
    let f = f64::from(v as f32);
    if f.is_finite() { f.clamp(MIN_SPEED, MAX_SPEED) } else { 1.0 }
}

// WSOLA at 16 kHz: 40 ms windows, 20 ms output hop, alignment within +-10 ms.
const N: usize = 640;
const HS: usize = N / 2;
const TOL: usize = 160;

pub struct Stretch {
    pub rate: f64,
    inp: Vec<f64>,
    /// absolute index of `inp[0]`
    base: usize,
    /// nominal (absolute) position of the next window
    ana: f64,
    /// absolute start of the last chosen window
    prev: Option<usize>,
    sum: [f64; N],
    win: [f64; N],
}

impl Stretch {
    pub fn new(rate: f64) -> Self {
        let mut win = [0.0; N];
        for (i, w) in win.iter_mut().enumerate() {
            *w = 0.5 - 0.5 * ((2.0 * std::f64::consts::PI * i as f64) / N as f64).cos();
        }
        Self { rate, inp: Vec::new(), base: 0, ana: 0.0, prev: None, sum: [0.0; N], win }
    }

    fn bypass(&self) -> bool {
        (self.rate - 1.0).abs() < 0.01
    }

    /// Forgets everything: the answer was interrupted, or is over.
    pub fn reset(&mut self) {
        self.inp.clear();
        self.base = 0;
        self.ana = 0.0;
        self.prev = None;
        self.sum = [0.0; N];
    }

    pub fn push(&mut self, samples: &[i16]) -> Vec<i16> {
        if self.bypass() && self.prev.is_none() && self.inp.is_empty() {
            return samples.to_vec();
        }
        // a rate that does not move the window forward would never end
        let hop = HS as f64 * if self.rate.is_finite() { self.rate.max(0.01) } else { 1.0 };
        self.inp.extend(samples.iter().map(|s| f64::from(*s)));
        let mut out = Vec::new();
        loop {
            let end = self.base + self.inp.len();
            let a = js::round(self.ana) as usize;
            let s = match self.prev {
                None => {
                    if a.saturating_add(N) > end {
                        break;
                    }
                    // the first window starts whole: no damped attack
                    let at = &self.inp[a - self.base..a - self.base + N];
                    for (i, ((sum, w), x)) in self.sum.iter_mut().zip(&self.win).zip(at).enumerate() {
                        *sum = if i < HS { *x } else { w * x };
                    }
                    a
                }
                Some(p) => {
                    if a.saturating_add(TOL + N) > end || p + HS + N > end {
                        break;
                    }
                    let lo = a.saturating_sub(TOL).max(self.base);
                    let mut best = a.max(self.base);
                    let mut best_c = f64::NEG_INFINITY;
                    let tail = &self.inp[p + HS - self.base..p + HS - self.base + N];
                    for cand in lo..=a + TOL {
                        let other = &self.inp[cand - self.base..cand - self.base + N];
                        let mut c = 0.0;
                        for i in (0..N).step_by(2) {
                            c += tail[i] * other[i];
                        }
                        if c > best_c {
                            best = cand;
                            best_c = c;
                        }
                    }
                    let chosen = &self.inp[best - self.base..best - self.base + N];
                    for ((sum, w), x) in self.sum.iter_mut().zip(&self.win).zip(chosen) {
                        *sum += w * x;
                    }
                    best
                }
            };
            out.extend(self.sum[..HS].iter().map(|x| to_i16(*x)));
            self.sum.copy_within(HS.., 0);
            self.sum[HS..].fill(0.0);
            self.prev = Some(s);
            self.ana += hop;
            let keep = s.min((self.ana.floor() as usize).saturating_sub(TOL));
            if keep > self.base + 4 * N {
                self.inp.drain(..(keep - self.base).min(self.inp.len()));
                self.base = keep;
            }
        }
        out
    }

    /// End of the answer: the rest goes out as it is.
    pub fn flush(&mut self) -> Vec<i16> {
        let end = self.base + self.inp.len();
        let from = match self.prev {
            Some(p) => p + HS,
            None => (js::round(self.ana) as usize).max(self.base),
        };
        let out = if from < end { self.inp[from - self.base..].iter().map(|x| to_i16(*x)).collect() } else { Vec::new() };
        self.reset();
        out
    }
}

const ROOM_AMP: f64 = 40.0;
const KEY_AMP: f64 = 900.0;

/// The background of the call: a room, and optionally the keys of a keyboard.
pub struct Ambience {
    rng: u64,
    pink: [f64; 3],
    next_key: u32,
    word_left: u32,
    click: u32,
    click_amp: f64,
    hp: f64,
}

impl Default for Ambience {
    fn default() -> Self {
        Self { rng: 0x9e37_79b9_7f4a_7c15, pink: [0.0; 3], next_key: 8000, word_left: 0, click: 0, click_amp: 0.0, hp: 0.0 }
    }
}

impl Ambience {
    fn rand(&mut self) -> f64 {
        let mut r = self.rng;
        r ^= r << 13;
        r ^= r >> 7;
        r ^= r << 17;
        self.rng = r;
        (r >> 40) as f64 / f64::from(1u32 << 24) * 2.0 - 1.0
    }

    fn range(&mut self, lo: u32, hi: u32) -> u32 {
        lo + ((self.rand() * 0.5 + 0.5) * f64::from(hi - lo)) as u32
    }

    /// One frame of background: room, and keys if `typing`.
    pub fn frame(&mut self, len: usize, typing: bool) -> Vec<i16> {
        let mut out = Vec::with_capacity(len);
        for _ in 0..len {
            let w = self.rand();
            self.pink[0] = 0.997 * self.pink[0] + 0.029 * w;
            self.pink[1] = 0.985 * self.pink[1] + 0.032 * w;
            self.pink[2] = 0.95 * self.pink[2] + 0.048 * w;
            let mut x = (self.pink[0] + self.pink[1] + self.pink[2] + 0.02 * w) * ROOM_AMP * 4.0;
            if typing {
                if self.click == 0 {
                    if self.next_key == 0 {
                        self.click = 110;
                        self.click_amp = KEY_AMP * (0.6 + 0.4 * (self.rand() * 0.5 + 0.5));
                        if self.word_left > 0 {
                            self.word_left -= 1;
                            self.next_key = self.range(1400, 3200);
                        } else {
                            self.word_left = self.range(2, 8);
                            self.next_key = self.range(5000, 16000);
                        }
                    } else {
                        self.next_key -= 1;
                    }
                }
                if self.click > 0 {
                    let e = f64::from(self.click) / 110.0;
                    let n = self.rand();
                    let h = n - self.hp;
                    self.hp = n;
                    x += h * self.click_amp * e * e;
                    self.click -= 1;
                }
            }
            out.push(to_i16(x));
        }
        out
    }
}

/// Words of three letters or more, lowercase.
fn words_of(t: &str, drop_numbers: bool) -> Vec<String> {
    re!(r"[^\p{L}\p{N}]+")
        .split(&t.to_lowercase())
        .filter(|w| w.chars().count() >= 3 && !(drop_numbers && w.bytes().all(|b| b.is_ascii_digit())))
        .map(str::to_string)
        .collect()
}

/// A letter Italian uses: ASCII or one of its accents and quotes.
fn is_italian_char(c: char) -> bool {
    c.is_ascii() || "àèéìíòóùúÀÈÉÌÒÙ«»’“”…".contains(c)
}

pub(crate) fn stem(s: &str) -> &str {
    js::take_chars(s, 4)
}

/// Did Gemini mishear? Its "heard" against whisper on the same phrase.
pub fn heard_wrong(gemini: &str, whisper: &str) -> bool {
    let w = words_of(whisper, true);
    if w.is_empty() {
        return false;
    }
    if js::trim(gemini).is_empty() || !gemini.chars().all(is_italian_char) {
        return true;
    }
    let g = words_of(gemini, true);
    let hit = w.iter().filter(|x| g.iter().any(|y| stem(y) == stem(x))).count();
    w.len() >= 2 && (hit as f64) < 0.5 * w.len() as f64
}

/// The phrases whisper invents over noise.
pub fn whisper_noise(t: &str) -> bool {
    let low = t.to_lowercase();
    let bare = |s: &str| {
        let kept: String = s
            .chars()
            .filter(|c| js::is_space(*c) || re!(r"^[\p{L}\p{N}]$").is_match(c.encode_utf8(&mut [0; 4])))
            .collect();
        js::words(&kept).join(" ")
    };
    let pieces: Vec<String> = low.split(['.', '!', '?', '…']).map(bare).filter(|p| !p.is_empty()).collect();
    const THANKS: [&str; 5] = ["grazie", "grazie a tutti", "grazie per lascolto", "grazie per la visione", "buona visione"];
    (!pieces.is_empty() && pieces.iter().all(|p| THANKS.contains(&p.as_str())))
        || ["sottotitoli", "amara.org", "iscriviti", "qtss", "a cura di"].iter().any(|p| low.contains(p))
}

/// Is it the assistant's own voice sent back by the phone?
pub fn echo_of(said: &str, heard: &str) -> bool {
    let h = words_of(heard, false);
    let s: HashSet<String> = words_of(said, false).into_iter().collect();
    !h.is_empty() && h.iter().filter(|w| s.contains(*w)).count() * 10 >= h.len() * 6
}

/// The 44-byte header of a 16 kHz mono PCM16 WAV holding `samples` samples.
pub fn wav_header(samples: usize) -> [u8; 44] {
    let data = (samples as u64 * 2) as u32;
    let mut out = [0u8; 44];
    let mut put = |at: usize, bytes: &[u8]| out[at..at + bytes.len()].copy_from_slice(bytes);
    put(0, b"RIFF");
    put(4, &36u32.wrapping_add(data).to_le_bytes());
    put(8, b"WAVEfmt ");
    put(16, &16u32.to_le_bytes());
    put(20, &1u16.to_le_bytes());
    put(22, &1u16.to_le_bytes());
    put(24, &16000u32.to_le_bytes());
    put(28, &32000u32.to_le_bytes());
    put(32, &2u16.to_le_bytes());
    put(34, &16u16.to_le_bytes());
    put(36, b"data");
    put(40, &data.to_le_bytes());
    out
}

/// A 16 kHz mono PCM16 WAV.
pub fn wav16k(pcm: &[i16]) -> Vec<u8> {
    let mut out = wav_header(pcm.len()).to_vec();
    out.extend(i16_to_le(pcm));
    out
}
