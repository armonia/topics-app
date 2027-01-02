//! Keeping a turn inside the model's window (port of `compaction.ts`,
//! `compaction-user-words.ts` and the policy of `context-window.ts`).
//!
//! The decisions are those of `compaction.ts`, number for number: the contract test
//! computes the expected history and token counts with `compaction.ts` and
//! checks this host against them. Lengths are counted in UTF-16 units, as
//! JavaScript's `.length` counts them, so both hosts cut at the same place.
//!
//! NOT ported: images. `enforceImageHistoryBudget`, the per-image token count
//! (`imageShapeFromBuffer`) and the image placeholders of the lightening have
//! no counterpart here yet: a history that carries an image is compacted
//! without them (a known gap, see the module comment of `turn.rs`).

use serde_json::{json, Value};

use crate::user_words::{said_words, user_texts, with_notice, without_notice, words_in_history, words_not_in, PersonWord, PERSON_WORDS_BUDGET};

pub const COMPACT_AT: f64 = 0.85;
pub const COMPACT_AT_UNMEASURED: f64 = 0.75;
pub const COMPACT_TO: f64 = 0.40;
pub const DEFAULT_CHARS_PER_TOKEN: f64 = 4.0;
const MIN_CHARS_PER_TOKEN: f64 = 1.0;
/// Messages at the end that are never touched.
const KEEP_RECENT: usize = 6;
pub const DROPPED: &str = "[risultato rimosso per fare spazio: la conversazione era troppo lunga]";
const TAIL_RESULT_HEAD: usize = 6_000;
const TAIL_RESULT_TAIL: usize = 2_000;
const ARG_KEEP_CHARS: usize = 200;
const LIGHTENED_SUFFIX: &str = " chars dropped to fit the context window]";
/// Recompactions one turn may spend on "prompt is too long".
pub const MAX_COMPACT_RECOVERY_ATTEMPTS: u32 = 2;
/// The length JavaScript gives `s`.
pub fn units(s: &str) -> usize {
    s.encode_utf16().count()
}

fn json_units(v: &Value) -> usize {
    units(&v.to_string())
}

/// `headUnits`: the first `n` UTF-16 units, never splitting a surrogate pair.
pub fn head_units(s: &str, n: usize) -> &str {
    let mut acc = 0;
    for (i, c) in s.char_indices() {
        if acc + c.len_utf16() > n {
            return &s[..i];
        }
        acc += c.len_utf16();
    }
    s
}

/// `tailUnits`: the last `n` UTF-16 units, never splitting a surrogate pair.
pub fn tail_units(s: &str, n: usize) -> &str {
    let mut acc = 0;
    for (i, c) in s.char_indices().rev() {
        if acc + c.len_utf16() > n {
            return &s[i + c.len_utf8()..];
        }
        acc += c.len_utf16();
    }
    s
}

/// `compactionThresholds`: trigger and target as fractions of the window.
pub fn thresholds(window: f64, calibrated: bool, cap: Option<f64>) -> (f64, f64) {
    let at = if calibrated { COMPACT_AT } else { COMPACT_AT_UNMEASURED };
    match cap {
        Some(cap) if cap.is_finite() && cap > 0.0 && window > 0.0 && cap / window < at => {
            let cap_at = cap / window;
            (cap_at, cap_at * (COMPACT_TO / COMPACT_AT))
        }
        _ => (at, COMPACT_TO),
    }
}

pub fn chars_per_token_from(chars: f64, tokens: f64) -> f64 {
    if !chars.is_finite() || !tokens.is_finite() || chars <= 0.0 || tokens <= 0.0 {
        return DEFAULT_CHARS_PER_TOKEN;
    }
    (chars / tokens).clamp(MIN_CHARS_PER_TOKEN, DEFAULT_CHARS_PER_TOKEN)
}

/// `estimateChars` of one message.
fn message_chars(m: &Value) -> usize {
    let content = &m["content"];
    if let Some(s) = content.as_str() {
        return units(s);
    }
    let Some(blocks) = content.as_array() else { return 0 };
    let mut chars = 0;
    for b in blocks {
        chars += b["text"].as_str().map_or(0, units) + b["thinking"].as_str().map_or(0, units);
        match &b["content"] {
            Value::String(s) => chars += units(s),
            // Image blocks weigh nothing here: base64 is not text. Their tokens are counted apart (`image_tokens`).
            Value::Array(nested) => chars += nested.iter().filter(|x| x["type"] != "image").map(json_units).sum::<usize>(),
            Value::Null => {}
            other => chars += json_units(other),
        }
        if let Some(input) = b.get("input").filter(|v| truthy(v)) {
            chars += json_units(input);
        }
    }
    chars
}

/// JavaScript truthiness of a JSON value.
fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

pub fn estimate_chars(messages: &[Value], overhead: usize) -> usize {
    overhead + messages.iter().map(message_chars).sum::<usize>()
}

fn tokens_of(chars: usize, ratio: f64) -> usize {
    let r = if ratio > 0.0 { ratio } else { DEFAULT_CHARS_PER_TOKEN };
    (chars as f64 / r).ceil() as usize
}

/// `estimateImageTokensTotal`.
pub fn image_tokens(messages: &[Value]) -> usize {
    messages.iter().map(crate::images::message_tokens).sum()
}

pub fn estimate_tokens(messages: &[Value], overhead: usize, ratio: f64) -> usize {
    tokens_of(estimate_chars(messages, overhead), ratio) + image_tokens(messages)
}

/// `promptTooLong`: the count and the ceiling of a "prompt is too long" refusal.
pub fn prompt_too_long(message: &str) -> Option<(u64, u64)> {
    let lower = message.to_ascii_lowercase();
    let start = lower.find("prompt is too long:")? + "prompt is too long:".len();
    let mut rest = lower[start..].trim_start();
    let num = |r: &str| -> Option<(u64, usize)> {
        let end = r.find(|c: char| !c.is_ascii_digit()).unwrap_or(r.len());
        (end > 0).then(|| r[..end].parse().ok().map(|n| (n, end)))?
    };
    let (tokens, used) = num(rest)?;
    rest = rest[used..].trim_start().strip_prefix("token")?;
    rest = rest.strip_prefix('s').unwrap_or(rest).trim_start().strip_prefix('>')?.trim_start();
    let (max, used) = num(rest)?;
    rest[used..].trim_start().starts_with("maximum").then_some((tokens, max))
}

/// `clipToolResult`: head and tail with a notice of what is missing.
pub fn clip_tool_result(text: &str, head: usize, tail: usize) -> String {
    let len = units(text);
    if len <= head + tail {
        return text.to_string();
    }
    let cut = len - head - tail;
    format!(
        "{}\n\n[... {cut} chars omitted: read a slice with offset/limit or max_chars ...]\n\n{}",
        head_units(text, head),
        tail_units(text, tail)
    )
}

/// An argument already lightened: `… [<n> chars dropped to fit the context window]` at its end.
fn already_lightened(v: &str) -> bool {
    let Some(body) = v.strip_suffix(LIGHTENED_SUFFIX) else { return false };
    let Some(at) = body.rfind("… [") else { return false };
    let digits = &body[at + "… [".len()..];
    !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())
}

/// `lightenInput`: the keys stay, long values go. `None` when nothing changed.
fn lighten_input(input: &Value) -> Option<Value> {
    let obj = input.as_object()?;
    let mut touched = false;
    let mut out = serde_json::Map::new();
    for (k, v) in obj {
        if let Some(s) = v.as_str() {
            let len = units(s);
            if len > ARG_KEEP_CHARS && !already_lightened(s) {
                touched = true;
                out.insert(k.clone(), json!(format!("{}… [{}{LIGHTENED_SUFFIX}", head_units(s, ARG_KEEP_CHARS), len - ARG_KEEP_CHARS)));
                continue;
            }
        }
        if v.is_object() || v.is_array() {
            let len = json_units(v);
            if len > ARG_KEEP_CHARS {
                touched = true;
                out.insert(k.clone(), json!(format!("[{len}{LIGHTENED_SUFFIX}")));
                continue;
            }
        }
        out.insert(k.clone(), v.clone());
    }
    touched.then_some(Value::Object(out))
}

/// Maps the blocks of a message that has an array content.
fn map_blocks(m: &Value, f: impl Fn(&Value) -> Option<Value>) -> Value {
    let Some(blocks) = m["content"].as_array() else { return m.clone() };
    let mut out = m.clone();
    out["content"] = Value::Array(blocks.iter().map(|b| f(b).unwrap_or_else(|| b.clone())).collect());
    out
}

/// `lightenMiddle`: old results become placeholders, old arguments lose their bulk.
fn lighten_middle(messages: &[Value]) -> Vec<Value> {
    let n = messages.len();
    let drop_len = units(DROPPED);
    let mut out = Vec::with_capacity(n);
    out.push(messages[0].clone());
    for (mi, m) in messages.iter().enumerate().take(n - KEEP_RECENT).skip(1) {
        let seen = crate::images::was_sent(messages, mi);
        out.push(map_blocks(m, |b| {
            // An image placeholder stays: it is short, and it is what counts the looks.
            if b["type"] == "tool_result" && b["content"].as_str().is_some_and(|s| units(s) > drop_len && !crate::images::is_placeholder(s)) {
                let mut nb = b.clone();
                nb["content"] = json!(DROPPED);
                return Some(nb);
            }
            // The words around an image go with it: its placeholder carries the path.
            if let Some(text) = crate::images::placeholder_of(b, seen) {
                let mut nb = b.clone();
                nb["content"] = text;
                return Some(nb);
            }
            if b["type"] == "tool_use" && b.get("input").is_some_and(truthy) {
                if let Some(light) = lighten_input(&b["input"]) {
                    let mut nb = b.clone();
                    nb["input"] = light;
                    return Some(nb);
                }
            }
            None
        }));
    }
    out.extend_from_slice(&messages[n - KEEP_RECENT..]);
    out
}

/// `clipTailResults`: every long result after the request, cut tighter.
fn clip_tail_results(messages: &[Value]) -> Vec<Value> {
    let mut out = vec![messages[0].clone()];
    for m in &messages[1..] {
        out.push(map_blocks(m, |b| {
            let s = b["content"].as_str()?;
            if b["type"] != "tool_result" || units(s) <= TAIL_RESULT_HEAD + TAIL_RESULT_TAIL {
                return None;
            }
            let mut nb = b.clone();
            nb["content"] = json!(clip_tool_result(s, TAIL_RESULT_HEAD, TAIL_RESULT_TAIL));
            Some(nb)
        }));
    }
    out
}

/// `dropOldest`: cut on an assistant boundary until the target fits.
/// The weight of what is kept is a suffix sum, so each candidate costs one message.
fn drop_oldest(messages: &[Value], target: f64, overhead: usize, ratio: f64, person_words: Option<&[PersonWord]>) -> (Vec<Value>, usize) {
    let n = messages.len();
    if n <= KEEP_RECENT + 1 {
        return (messages.to_vec(), 0);
    }
    let mut suffix = vec![(0usize, 0usize); n + 1];
    for i in (0..n).rev() {
        suffix[i] = (suffix[i + 1].0 + message_chars(&messages[i]), suffix[i + 1].1 + crate::images::message_tokens(&messages[i]));
    }
    let head_images = crate::images::message_tokens(&messages[0]);
    // With the record of who wrote what, the notice of an earlier cut is
    // rewritten whole; without it, that notice is the only copy of its words.
    let (head, before) = match person_words {
        Some(_) => without_notice(&messages[0]),
        None => (messages[0].clone(), 0),
    };
    // Kept notices share one budget, or each cut would add another to the head.
    let budget = match person_words {
        Some(_) => PERSON_WORDS_BUDGET,
        None => {
            let size = |m: &Value| units(&user_texts(m).concat());
            PERSON_WORDS_BUDGET.saturating_sub(size(&head).saturating_sub(size(&without_notice(&head).0)))
        }
    };
    let last_cut = n - KEEP_RECENT;
    let mut best = None;
    let quoted = person_words.map(said_words);
    for i in 2..last_cut {
        if messages[i]["role"] != "assistant" {
            continue;
        }
        best = Some(i);
        // Weighed with every word quoted: at most what the kept request will carry.
        let noticed = match &quoted {
            Some(words) => with_notice(&head, before + i - 1, words, budget),
            None => with_notice(&head, before + i - 1, &words_in_history(&messages[1..i]), budget),
        };
        let chars = overhead + message_chars(&noticed) + suffix[i].0;
        if (tokens_of(chars, ratio) + head_images + suffix[i].1) as f64 <= target {
            break;
        }
    }
    let Some(i) = best else { return (messages.to_vec(), 0) };
    let words = match person_words {
        Some(words) => words_not_in(words, std::iter::once(&head).chain(&messages[i..])),
        None => words_in_history(&messages[1..i]),
    };
    let mut kept = Vec::with_capacity(n - i + 1);
    kept.push(with_notice(&head, before + i - 1, &words, budget));
    kept.extend_from_slice(&messages[i..]);
    (kept, i - 1)
}

pub struct Compacted {
    pub messages: Vec<Value>,
    pub before: usize,
    pub after: usize,
}

pub struct CompactOpts {
    pub window: f64,
    pub overhead: usize,
    pub ratio: f64,
    pub compact_at: f64,
    pub compact_to: f64,
    /// Where clipping the recent results starts; `compact_at` when absent.
    pub clip_at: Option<f64>,
}

/// `compact`: lighten the middle, clip the tail if still over the ceiling, drop the oldest turns if over the target.
pub fn compact(messages: &[Value], o: &CompactOpts, person_words: Option<&[PersonWord]>) -> Compacted {
    let before = estimate_tokens(messages, o.overhead, o.ratio);
    let ceiling = o.window * o.clip_at.unwrap_or(o.compact_at);
    let target = o.window * o.compact_to;
    let mut next = if messages.len() > KEEP_RECENT + 1 { lighten_middle(messages) } else { messages.to_vec() };
    let mut after = estimate_tokens(&next, o.overhead, o.ratio);
    if after as f64 > ceiling && !next.is_empty() {
        next = clip_tail_results(&next);
        after = estimate_tokens(&next, o.overhead, o.ratio);
    }
    if after as f64 > target {
        let (kept, dropped) = drop_oldest(&next, target, o.overhead, o.ratio, person_words);
        if dropped > 0 {
            next = kept;
            after = estimate_tokens(&next, o.overhead, o.ratio);
        }
    }
    Compacted { messages: next, before, after }
}

/// `parseClaudeModelId`: family and version of `claude-<family>-<major>[-<minor>][-<date>]`, 5.6 as 506.
fn family_rank(id: &str) -> Option<(&str, u32)> {
    let bare = id.split('[').next()?.trim();
    let mut parts = bare.strip_prefix("claude-")?.split('-');
    let family = parts.next().filter(|f| ["opus", "sonnet", "haiku", "fable", "mythos"].contains(f))?;
    let mut rest: Vec<&str> = parts.collect();
    if rest.last().is_some_and(|d| d.len() == 8 && d.bytes().all(|b| b.is_ascii_digit())) {
        rest.pop();
    }
    let number = |s: &str| (s.len() <= 2 && s.bytes().all(|b| b.is_ascii_digit())).then(|| s.parse::<u32>().ok()).flatten();
    let (major, minor) = match rest.as_slice() {
        [major] => (number(major)?, 0),
        [major, minor] => (number(major)?, number(minor)?),
        _ => return None,
    };
    Some((family, major * 100 + minor))
}

/// `windowFor`: the model's window in tokens; an unknown model gets the cautious 200k.
pub fn window_for(model: &str) -> f64 {
    if model.ends_with("[1m]") || model.ends_with("-1m") {
        return 1_000_000.0;
    }
    let lower = model.to_lowercase();
    if ["[1m]", "-1m", ":1m", "1m-context", "context-1m"].iter().any(|m| lower.contains(m)) {
        return 1_000_000.0;
    }
    // The Claude rows of `shared/context-window.ts`, longest key first as there.
    const TABLE: &[(&str, f64)] = &[
        ("claude-sonnet-4-6", 200_000.0),
        ("claude-sonnet-5-5", 1_000_000.0),
        ("claude-opus-5-6", 1_000_000.0),
        ("claude-sonnet-5-6", 1_000_000.0),
        ("claude-mythos-5", 1_000_000.0),
        ("claude-haiku-3-5", 200_000.0),
        ("claude-haiku-4-5", 200_000.0),
        ("claude-haiku-5-5", 1_000_000.0),
        ("claude-opus-4-5", 200_000.0),
        ("claude-opus-4-6", 200_000.0),
        ("claude-opus-4-7", 200_000.0),
        ("claude-opus-4-8", 1_000_000.0),
        ("claude-opus-5-5", 1_000_000.0),
        ("claude-sonnet-4", 200_000.0),
        ("claude-sonnet-5", 200_000.0),
        ("claude-fable-5", 1_000_000.0),
        ("claude-opus-4", 200_000.0),
        ("claude-opus-5", 200_000.0),
    ];
    // A release newer than every row of its family reads the newest of them (`newerThanTableKey`).
    if let Some((family, rank)) = family_rank(lower.rsplit([':', '/']).next().unwrap_or("")) {
        let newest = TABLE.iter().filter_map(|(k, w)| family_rank(k).filter(|(f, _)| *f == family).map(|(_, r)| (r, *w))).max_by_key(|(r, _)| *r);
        if let Some((_, w)) = newest.filter(|(r, _)| rank > *r) {
            return w;
        }
    }
    let mut rows: Vec<&(&str, f64)> = TABLE.iter().collect();
    rows.sort_by_key(|(k, _)| std::cmp::Reverse(k.len()));
    if let Some((_, w)) = rows.iter().find(|(k, _)| lower.contains(k)) {
        return *w;
    }
    if lower.contains("fable") || lower.contains("mythos") {
        return 1_000_000.0;
    }
    200_000.0
}

/// How many characters make a token in this conversation (`Calibration`), owned by the session.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Calibration {
    pub chars_per_token: f64,
    pub calibrated: bool,
}

impl Calibration {
    pub fn from_spec(v: &Value) -> Self {
        Calibration {
            chars_per_token: v["charsPerToken"].as_f64().unwrap_or(DEFAULT_CHARS_PER_TOKEN),
            calibrated: v["calibrated"].as_bool().unwrap_or(false),
        }
    }

    pub fn to_json(self) -> Value {
        json!({"charsPerToken": self.chars_per_token, "calibrated": self.calibrated})
    }
}

/// `calibrateFrom`: the prompt the API counted against the characters sent, its images left out as they are from the characters.
pub fn calibrate_from(cal: &mut Calibration, sent_chars: usize, prompt_tokens: u64, history: &[Value]) {
    let text_tokens = prompt_tokens.saturating_sub(image_tokens(history) as u64);
    if text_tokens > 0 && sent_chars > 0 {
        cal.chars_per_token = chars_per_token_from(sent_chars as f64, text_tokens as f64);
        cal.calibrated = true;
    }
}

/// `overheadCharsFor`: identity, system prompt and the tool schemas, sent with every request.
pub fn overhead_chars(identity: &str, system: Option<&str>, tools: &[Value]) -> usize {
    let kept: Vec<&Value> = tools.iter().filter(|t| t["defer_loading"] != true).collect();
    units(identity) + system.map_or(0, units) + if kept.is_empty() { 0 } else { units(&serde_json::to_string(&kept).unwrap_or_default()) }
}

/// `contextFullMessage`.
pub fn context_full_message(tokens: u64, max: u64, attempts: u32) -> String {
    format!(
        "Contesto pieno: la conversazione non entra nella finestra del modello ({tokens} token contro un tetto di {max}) nemmeno dopo {attempts} compattazione/i. Apri una chat nuova per ripartire leggero, oppure scegli un modello con la finestra lunga."
    )
}

/// `compactIfNeeded`: lightens the history in place when it is close to the ceiling.
/// Returns the pre and post estimates when it did, plus whether the agent's ceiling caused it.
pub fn compact_if_needed(
    history: &mut Vec<Value>,
    window: f64,
    overhead: usize,
    cal: Calibration,
    cap: Option<f64>,
    person_words: Option<&[PersonWord]>,
) -> Option<(usize, usize, bool)> {
    let (at, to) = thresholds(window, cal.calibrated, cap);
    let est = estimate_tokens(history, overhead, cal.chars_per_token) as f64;
    if est <= window * at {
        return None;
    }
    let window_at = if cal.calibrated { COMPACT_AT } else { COMPACT_AT_UNMEASURED };
    let capped = at < window_at && est <= window * window_at;
    let c = compact(history, &CompactOpts { window, overhead, ratio: cal.chars_per_token, compact_at: at, compact_to: to, clip_at: Some(window_at) }, person_words);
    if c.after >= c.before {
        return None;
    }
    *history = c.messages;
    Some((c.before, c.after, capped))
}

/// What `recover_from_full_context` did.
pub enum Recovery {
    /// Recompacted: redo the round. Pre and post estimates, the attempt number.
    Compacted { before: usize, after: usize, attempt: u32, tokens: u64, max: u64 },
    /// A full context that cannot be saved: this is the turn's error.
    Exhausted(String),
    /// Not a full context.
    NotFull,
}

/// `recoverFromFullContext`: the 400's exact count recalibrates and recompacts.
pub fn recover_from_full_context(
    message: &str,
    history: &mut Vec<Value>,
    window: f64,
    overhead: usize,
    sent_chars: usize,
    cal: &mut Calibration,
    attempts: &mut u32,
    person_words: Option<&[PersonWord]>,
) -> Recovery {
    let Some((tokens, max)) = prompt_too_long(message) else { return Recovery::NotFull };
    if *attempts >= MAX_COMPACT_RECOVERY_ATTEMPTS {
        return Recovery::Exhausted(context_full_message(tokens, max, *attempts));
    }
    *attempts += 1;
    if sent_chars > 0 {
        cal.chars_per_token = chars_per_token_from(sent_chars as f64, tokens as f64);
        cal.calibrated = true;
    }
    let c = compact(
        history,
        &CompactOpts {
            window: window.min(max as f64),
            overhead,
            ratio: cal.chars_per_token,
            compact_at: if cal.calibrated { COMPACT_AT } else { COMPACT_AT_UNMEASURED },
            compact_to: COMPACT_TO,
            clip_at: None,
        },
        person_words,
    );
    if c.after >= c.before {
        return Recovery::Exhausted(context_full_message(tokens, max, *attempts));
    }
    *history = c.messages;
    Recovery::Compacted { before: c.before, after: c.after, attempt: *attempts, tokens, max }
}

/// `recoverFromImageFailure`'s test: a 413, or a 400 that names an image.
pub fn image_failure(status: u16, message: &str) -> bool {
    if status == 413 {
        return true;
    }
    if status != 400 {
        return false;
    }
    let lower = message.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let word = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    lower.match_indices("image").any(|(i, _)| {
        let before = i == 0 || !word(bytes[i - 1]);
        let after = i + 5 >= bytes.len() || !word(bytes[i + 5]);
        before && after
    })
}

/// An ISO 8601 UTC instant for the log lines `scripts/token-audit.ts` reads.
pub fn iso_now(ms: u64) -> String {
    let secs = ms / 1000;
    let (days, rem) = ((secs / 86_400) as i64, secs % 86_400);
    // Civil date from days since the epoch (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z", rem / 3600, rem % 3600 / 60, rem % 60, ms % 1000)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_cut_quotes_every_word_the_server_recorded_and_no_other_row() {
        let mut history = vec![json!({"role":"user","content":"request"})];
        let spec: Vec<Value> = (0..40).map(|i| json!({"at":"2026-12-25T18:03:09.000Z","text":format!("said <{i:02}>")})).collect();
        for i in 0..80 {
            history.push(json!({"role":"assistant","content":"x".repeat(2_000)}));
            let text = if i < 40 { format!("said <{i:02}>") } else { format!("notice <{i:02}>") };
            history.push(json!({"role":"user","content":text}));
        }
        let words = crate::user_words::person_words(&Value::Array(spec)).unwrap();
        let options = CompactOpts { window: 20_000.0, overhead: 0, ratio: 4.0, compact_at: 0.75, compact_to: 0.4, clip_at: None };
        let once = compact(&history, &options, Some(&words)).messages;
        let head = once[0]["content"].as_str().unwrap();
        let all: String = once.iter().filter(|m| m["role"] == "user").map(|m| m["content"].as_str().unwrap()).collect();
        assert!((0..40).all(|i| all.contains(&format!("said <{i:02}>"))), "{head}");
        assert!(head.contains("[2026-12-25 18:03] said <00>") && !head.contains("notice <"), "{head}");
        // A second cut rewrites the notice instead of adding one.
        let twice = compact(&once, &CompactOpts { window: 4_000.0, ..options }, Some(&words)).messages;
        let head = twice[0]["content"].as_str().unwrap();
        assert_eq!(head.matches("earlier messages of this conversation").count(), 1, "{head}");
        assert!(head.starts_with("request\n\n[") && head.contains("said <39>"), "{head}");
    }

    #[test]
    fn units_count_like_javascript() {
        assert_eq!(units("è"), 1);
        assert_eq!(units("😀"), 2);
        assert_eq!(head_units("a😀b", 2), "a");
        assert_eq!(tail_units("a😀b", 2), "b");
        assert_eq!(head_units("abc", 5), "abc");
    }

    #[test]
    fn too_long_is_parsed_and_anything_else_is_not() {
        assert_eq!(prompt_too_long("API 400: {\"message\":\"prompt is too long: 1000176 tokens > 1000000 maximum\"}"), Some((1_000_176, 1_000_000)));
        assert_eq!(prompt_too_long("Prompt is too long: 5 token>4 maximum"), Some((5, 4)));
        assert_eq!(prompt_too_long("API 400: bad request"), None);
    }

    #[test]
    fn ceiling_only_ever_lowers_the_trigger() {
        assert_eq!(thresholds(1_000_000.0, false, None), (0.75, 0.40));
        assert_eq!(thresholds(200_000.0, true, Some(500_000.0)), (0.85, 0.40));
        let (at, to) = thresholds(1_000_000.0, false, Some(100_000.0));
        assert!((at - 0.1).abs() < 1e-12 && (to - 0.1 * 0.40 / 0.85).abs() < 1e-12);
    }

    #[test]
    fn a_lightened_argument_is_not_lightened_again() {
        let long = "x".repeat(500);
        let once = lighten_input(&json!({"content": long, "path": "a"})).unwrap();
        assert!(already_lightened(once["content"].as_str().unwrap()));
        assert!(lighten_input(&once).is_none());
    }

    #[test]
    fn windows_follow_the_shared_table() {
        assert_eq!(window_for("claude-sonnet-5-5"), 1_000_000.0);
        assert_eq!(window_for("claude-sonnet-5"), 200_000.0);
        assert_eq!(window_for("claude-opus-4[1m]"), 1_000_000.0);
        assert_eq!(window_for("mystery"), 200_000.0);
    }

    #[test]
    fn image_words_are_matched_whole() {
        assert!(image_failure(400, "API 400: image/png does not match"));
        assert!(!image_failure(400, "API 400: images are fine"));
        assert!(image_failure(413, ""));
    }

    #[test]
    fn iso_instant() {
        assert_eq!(iso_now(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_now(1_766_275_200_123), "2025-12-21T00:00:00.123Z");
    }
}
