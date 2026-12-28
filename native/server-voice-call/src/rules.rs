//! The timing rules and the small recognisers of a call (`call-rules.ts`):
//! every number was set by a real call that went wrong.

use crate::js::{self, re};
use crate::natural::stem;
use crate::pcm::FRAME_MS;
use crate::prompts::Direction;

/// Rings without an answer (outgoing): then it gives up.
pub const RING_MAX: f64 = 45_000.0;
/// Ceiling of a call: past it, almost surely a phone forgotten on.
pub const MAX_CALL: f64 = 1_800_000.0;
/// Nobody talks for long: it closes (with a job running it waits longer).
pub const IDLE: f64 = 180_000.0;
pub const IDLE_WAITING: f64 = 600_000.0;
/// Silence after which the assistant asks once if they are still there.
pub const STILL_THERE: f64 = 30_000.0;
/// ... unless they asked to wait.
pub const STILL_THERE_WAITING: f64 = 120_000.0;
/// A job with no step to tell: "still on it", then every `JOB_NOTE_EVERY`, at most `JOB_NOTES` times.
pub const JOB_QUIET: f64 = 40_000.0;
pub const JOB_NOTE_EVERY: f64 = 60_000.0;
pub const JOB_NOTES: u32 = 4;
/// Voiced frames in a row that interrupt the assistant.
pub const BARGE_FRAMES: u32 = 4;
/// After this silence without an answer a filler starts.
pub const FILLER_AFTER: f64 = 1300.0;
/// With the brain on, "ok, give me a moment" starts before.
pub const ACK_AFTER: f64 = 1600.0;
/// The quick voice stays silent until the brain has been thinking this long.
pub const QUICK_HOLD_MS: f64 = 1200.0;
/// The brain still thinks: "one more second", once per question.
pub const STILL_THINKING: f64 = 6000.0;
/// A step said aloud no more often than this, and not before the job has run a while.
pub const PROGRESS_EVERY: f64 = 8000.0;
pub const PROGRESS_FROM: f64 = 4000.0;
/// A step does not start if they talked less than this ago.
pub const STEP_GAP: f64 = 1500.0;
/// The fillers from here on say it is thinking.
pub const ACK_FROM: usize = 4;
/// Voice over the assistant that whisper needs, and how long its answer is awaited.
pub const CHECK_AUDIO_MS: usize = 700;
pub const CHECK_MAX: f64 = 2500.0;
/// Frames of silence after which whisper already starts.
pub const EARLY_QUIET: u32 = 6;
/// How long the start of an answer is held waiting for whisper.
pub const EAR_WAIT: f64 = 700.0;
/// How long a Gemini action waits for whisper's verdict.
pub const ACTION_WAIT: f64 = 1500.0;
/// No event from Gemini for this long while "generating": the turn will never close.
pub const GEMINI_MUTE: f64 = 5000.0;
/// A finished phrase with no answer: after this whisper's text is sent.
pub const ANSWER_MISSING: f64 = 3500.0;
/// After a sound that was not voice, another loud sound does not pause for a while.
pub const MUSIC_HOLD: f64 = 5000.0;
/// Outgoing: the greeting waits for their "Hello?" within these.
pub const GREET_QUIET: f64 = 400.0;
pub const GREET_SILENT: f64 = 1500.0;
pub const GREET_MAX: f64 = 4000.0;
/// Frames of voice over the assistant held back (2.4 s).
pub const HELD_MAX: usize = 40;
/// In a group: the answer is heard without the name within this of the last one.
pub const FOLLOW_UP: f64 = 8000.0;
pub const NAME_WAIT: f64 = 900.0;
/// One 60 ms frame per tick.
pub const CLOCK_MS: f64 = FRAME_MS as f64;
/// A held phrase shorter than this is a cough or a click.
pub const LATE_MIN_MS: usize = 400;

pub fn verso_of(d: &Direction, group: bool) -> &'static str {
    match d {
        Direction::Incoming => if group { "di gruppo" } else { "in arrivo" },
        Direction::Outgoing { .. } => "in uscita",
        Direction::OnBehalf { callback: true, .. } => "richiamata per conto",
        Direction::OnBehalf { .. } => "per conto",
    }
}

/// `Math.max(0, Math.round(x))`
pub fn ms(x: f64) -> f64 {
    js::round(x).max(0.0)
}

fn letter_words(text: &str) -> Vec<String> {
    re!(r"[^\p{L}]+").split(&text.to_lowercase()).filter(|w| !w.is_empty()).map(str::to_string).collect()
}

const HELLO: &[&str] =
    &["pronto", "pronti", "si", "sì", "ciao", "eccomi", "dimmi", "ehi", "allo", "salve", "buongiorno", "buonasera", "ok", "okay"];
const AROUND_HELLO: &[&str] = &["a", "tutti", "te", "voi", "anche"];

/// "Hello?", "Yes, hi": what one says on picking up.
pub fn only_greeting(text: &str, names: &[&str]) -> bool {
    let words = letter_words(text);
    let named: Vec<String> = names.iter().flat_map(|n| letter_words(n)).collect();
    let hello = |w: &String| HELLO.contains(&w.as_str());
    !words.is_empty()
        && words.len() <= 4
        && words.iter().any(hello)
        && words.iter().all(|w| hello(w) || AROUND_HELLO.contains(&w.as_str()) || named.contains(w))
}

const LISTENING: &[&str] = &[
    "si", "sì", "ok", "okay", "mh", "mhm", "mm", "mmh", "ah", "eh", "uh", "oh", "e", "certo", "giusto", "esatto", "bene", "va",
    "vabbè", "vabbe", "capito", "perfetto", "chiaro", "ecco", "eccoci", "già", "ottimo", "d", "accordo", "infatti", "appunto", "yes",
];

/// "Mh", "ok", "va bene": they are listening.
pub fn only_listening(text: &str) -> bool {
    let words = letter_words(text);
    !words.is_empty() && words.len() <= 4 && words.iter().all(|w| LISTENING.contains(&w.as_str()))
}

/// Two readings of a short phrase with no word in common.
pub fn readings_differ(whisper: &str, gemini: &str) -> bool {
    let w = letter_words(whisper);
    let g = letter_words(gemini);
    if w.is_empty() || w.len() > 3 || g.is_empty() {
        return false;
    }
    w.iter().filter(|x| g.iter().any(|y| stem(y) == stem(x))).count() * 2 < w.len()
}

/// "Wait a moment": a silence they asked for.
pub fn asks_to_wait(text: &str) -> bool {
    re!(r"(?-u:\b)(?i-u:un attimo|un attimino|un secondo|un momento|aspetta|aspettami|attendi|resta in linea)(?-u:\b)").is_match(text)
}

/// The assistant's own turn without the model's reasoning and without a piece said twice.
pub fn spoken_text(raw: &str) -> String {
    let closed = re!(
        r"<[\s\x{feff}--\x{85}]*\\?[\s\x{feff}--\x{85}]*(?:(?i-u:speaker)[\s\x{feff}--\x{85}]*:[\s\x{feff}--\x{85}]*)?(?i-u:thought)[\s\x{feff}--\x{85}]*>(?s:.)*?<[\s\x{feff}--\x{85}]*/[\s\x{feff}--\x{85}]*(?:(?i-u:speaker)[\s\x{feff}--\x{85}]*:[\s\x{feff}--\x{85}]*)?(?i-u:thought)[\s\x{feff}--\x{85}]*>"
    );
    let open = re!(
        r"<[\s\x{feff}--\x{85}]*\\?[\s\x{feff}--\x{85}]*(?:(?i-u:speaker)[\s\x{feff}--\x{85}]*:[\s\x{feff}--\x{85}]*)?(?i-u:thought)[\s\x{feff}--\x{85}]*>(?s:.)*$"
    );
    let stray = re!(
        r"<[\s\x{feff}--\x{85}]*/?[\s\x{feff}--\x{85}]*\\?[\s\x{feff}--\x{85}]*(?:(?i-u:speaker)[\s\x{feff}--\x{85}]*:[\s\x{feff}--\x{85}]*)?(?:(?i-u:thought)|(?i-u:speaker))[\s\x{feff}--\x{85}]*>?"
    );
    let silence = re!(r"<[\s\x{feff}--\x{85}]*(?i-u:no)[ _-]?(?i-u:speech)[\s\x{feff}--\x{85}]*>");
    let pause = re!(r"\{[\s\x{feff}--\x{85}]*(?i-u:pause)[\s\x{feff}--\x{85}]*\}");
    let partial = re!(r"<(?:(?i-u:[a-z])|[\\/:]|[\s\x{feff}--\x{85}]){0,16}$");
    let mut t = raw.to_string();
    for pattern in [closed, open, stray, silence, pause, partial] {
        t = pattern.replace_all(&t, "").into_owned();
    }
    collapse_repeats(&t)
}

/// A piece of three words or more, twice in a row, becomes one copy.
pub fn collapse_repeats(text: &str) -> String {
    let mut text = text.to_string();
    loop {
        // words with their byte ranges
        let mut spans: Vec<(usize, usize)> = Vec::new();
        let mut start = None;
        for (i, c) in text.char_indices() {
            match (js::is_space(c), start) {
                (false, None) => start = Some(i),
                (true, Some(s)) => {
                    spans.push((s, i));
                    start = None;
                }
                _ => {}
            }
        }
        if let Some(s) = start {
            spans.push((s, text.len()));
        }
        let keys: Vec<String> =
            spans.iter().map(|&(a, b)| re!(r"[^\p{L}\p{N}]").replace_all(&text[a..b].to_lowercase(), "").into_owned()).collect();
        let found = (3..=spans.len() / 2).rev().find_map(|n| {
            (0..=spans.len() - 2 * n)
                .find(|&i| (0..n).all(|k| !keys[i + k].is_empty() && keys[i + k] == keys[i + n + k]))
                .map(|i| (i, n))
        });
        let Some((i, n)) = found else { return text };
        // drop the second copy, the separator before it included
        let from = spans[i + n - 1].1;
        let to = spans[i + 2 * n - 1].1;
        text = format!("{}{}", &text[..from], &text[to..]);
    }
}

/// Whether a quick-voice line may be said at all: no promise, no apology.
pub fn ack_fits(line: &str, phrase: &str) -> bool {
    let complaint = re!(r"(?i-u:ripet|aspett|capit|ancora|sempre)|(?i-u:gi)[àÀ]|(?i-u:lento|tropp|dov'è|dove sei|ci sei)|(?i-u:dov')[èÈ]");
    let promise = re!(
        r"(?-u:\b)(?:(?i-u:apro|aprire)|(?i-u:controll)(?-u:\w)*|(?i-u:legg)(?-u:\w)*|(?i-u:guard)(?-u:\w)*|(?i-u:cerc)(?-u:\w)*|(?i-u:ti) (?:(?i-u:dico|spiego|aggiorno))|(?i-u:ci penso)|(?i-u:verific)(?-u:\w)*|(?i-u:prendo))(?-u:\b)|(?i-u:ok),? (?:(?i-u:ti|ci|lo|la|le))(?-u:\b)"
    );
    let forbidden = re!(r"(?i-u:scus|non lo so|non ho (?:capito|sentito)|non (?:so|posso|riesco)|ripet)|\?");
    if forbidden.is_match(line) || promise.is_match(line) {
        return false;
    }
    !(re!(r"^[\s\x{feff}--\x{85}]*(?i-u:hai ragione)").is_match(line) && !complaint.is_match(phrase))
}
