//! `compaction.ts`: making a conversation fit the window. Old tool results and
//! long arguments are emptied, then the recent results are clipped, and last the
//! oldest turns are cut. No summary is asked to the model.

use std::sync::LazyLock;

use base64::Engine;
use regex::Regex;
use serde_json::{Map, Value};

use super::deps::ImageNotes;
use super::long_window::split_long_window;
use super::text::{head_units, json_len, len16, tail_units};
use super::user_words::{
    dropped_notice, notice_chars, said_words, without_notice, words_in_history, words_not_in, PersonWord, PERSON_WORDS_BUDGET,
};
use super::wire::text_block;
use crate::image_views;
use crate::api::{AgentMessage, Block, ChatRole, Content};
use crate::ports::EngineHost;

/// How much of the window may be used before compacting; lower while the
/// characters-per-token ratio is still a guess.
pub const COMPACT_AT: f64 = 0.85;
pub const COMPACT_AT_UNMEASURED: f64 = 0.75;
/// Where compaction brings the conversation back to, below the threshold so the
/// next round does not compact again and the prompt cache can hold.
pub const COMPACT_TO: f64 = 0.40;
/// The last messages that are never touched.
const KEEP_RECENT: usize = 6;
pub const DROPPED: &str = "[risultato rimosso per fare spazio: la conversazione era troppo lunga]"; // allow-italian: text the model reads
pub const DEFAULT_CHARS_PER_TOKEN: f64 = 4.0;
/// The measured ratio is followed down to this, and never above the assumed one.
const MIN_CHARS_PER_TOKEN: f64 = 1.0;
pub const RESULT_HEAD_CHARS: usize = 40_000;
pub const RESULT_TAIL_CHARS: usize = 8_000;
const TAIL_RESULT_HEAD: usize = 6_000;
const TAIL_RESULT_TAIL: usize = 2_000;
/// An argument shorter than this is a path or a flag and stays.
const ARG_KEEP_CHARS: usize = 200;
/// Base64 characters that cover the 64 KB an image header is read from.
const SHAPE_HEAD_B64_CHARS: usize = 87_382;
const IMAGE_TOKEN_FALLBACK: u64 = 1600;
pub const IMAGE_HISTORY_BYTE_BUDGET: usize = 20 * 1024 * 1024;
pub const IMAGE_HISTORY_COUNT_BUDGET: usize = 20;
/// A prune goes down to half the budget: each one rewrites the cached prefix.
pub const IMAGE_HISTORY_COUNT_TARGET: usize = 10;
pub const IMAGE_HISTORY_BYTE_TARGET: usize = 10 * 1024 * 1024;

/// The trigger and the target as fractions of the window; an absolute ceiling in
/// tokens can only lower them.
pub fn compaction_thresholds(window_tokens: f64, calibrated: bool, cap_tokens: Option<f64>) -> (f64, f64) {
    let compact_at = if calibrated { COMPACT_AT } else { COMPACT_AT_UNMEASURED };
    match cap_tokens {
        Some(cap) if cap.is_finite() && cap > 0.0 && window_tokens > 0.0 => {
            let cap_at = cap / window_tokens;
            if cap_at >= compact_at {
                (compact_at, COMPACT_TO)
            } else {
                (cap_at, cap_at * (COMPACT_TO / COMPACT_AT))
            }
        }
        _ => (compact_at, COMPACT_TO),
    }
}

/// The ratio the API's own count implies.
pub fn chars_per_token_from(chars: f64, real_tokens: f64) -> f64 {
    if !chars.is_finite() || !real_tokens.is_finite() || chars <= 0.0 || real_tokens <= 0.0 {
        return DEFAULT_CHARS_PER_TOKEN;
    }
    (chars / real_tokens).clamp(MIN_CHARS_PER_TOKEN, DEFAULT_CHARS_PER_TOKEN)
}

fn message_chars(m: &AgentMessage) -> usize {
    let blocks = match &m.content {
        Content::Text(text) => return len16(text),
        Content::Blocks(blocks) => blocks,
    };
    blocks
        .iter()
        .map(|b| {
            let text = b.text.as_deref().map_or(0, len16) + b.thinking.as_deref().map_or(0, len16);
            let content = match &b.content {
                Some(Value::String(s)) => len16(s),
                // Image bytes are base64, not text: their tokens are added apart.
                Some(Value::Array(items)) => items.iter().filter(|i| i["type"] != "image").map(json_len).sum(),
                Some(Value::Null) | None => 0,
                Some(other) => json_len(other),
            };
            let input = b.input.as_ref().map_or(0, |input| json_len(&Value::Object(input.clone())));
            text + content + input
        })
        .sum()
}

/// The characters that reach the API, `overhead_chars` (system and tool
/// schemas) included.
pub fn estimate_chars(messages: &[AgentMessage], overhead_chars: usize) -> usize {
    overhead_chars + messages.iter().map(message_chars).sum::<usize>()
}

/// Base64 as `Buffer.from` reads it: what is not in the alphabet is skipped.
fn lenient_base64(text: &str) -> Vec<u8> {
    let mut clean: String = text
        .chars()
        .take_while(|&c| c != '=')
        .filter_map(|c| match c {
            'A'..='Z' | 'a'..='z' | '0'..='9' | '+' | '/' => Some(c),
            '-' => Some('+'),
            '_' => Some('/'),
            _ => None,
        })
        .collect();
    if clean.len() % 4 == 1 {
        clean.pop();
    }
    let engine = base64::engine::GeneralPurpose::new(
        &base64::alphabet::STANDARD,
        base64::engine::GeneralPurposeConfig::new()
            .with_decode_padding_mode(base64::engine::DecodePaddingMode::Indifferent)
            .with_decode_allow_trailing_bits(true),
    );
    engine.decode(clean).unwrap_or_default()
}

/// Anthropic's formula from the pixel size, a flat guess when it cannot be read.
fn image_tokens(data: &str, notes: &dyn ImageNotes) -> u64 {
    match notes.image_size(&lenient_base64(head_units(data, SHAPE_HEAD_B64_CHARS))) {
        Some((width, height)) => width.div_ceil(28).saturating_mul(height.div_ceil(28)),
        None => IMAGE_TOKEN_FALLBACK,
    }
}

fn message_image_tokens(m: &AgentMessage, notes: &dyn ImageNotes) -> u64 {
    let Content::Blocks(blocks) = &m.content else { return 0 };
    blocks
        .iter()
        .filter_map(|b| b.content.as_ref()?.as_array())
        .flatten()
        .filter(|sub| sub["type"] == "image")
        .filter_map(|sub| sub["source"]["data"].as_str())
        .map(|data| image_tokens(data, notes))
        .sum()
}

pub fn estimate_image_tokens_total(messages: &[AgentMessage], notes: &dyn ImageNotes) -> u64 {
    messages.iter().map(|m| message_image_tokens(m, notes)).sum()
}

fn tokens_of(chars: usize, images: u64, chars_per_token: f64) -> u64 {
    let ratio = if chars_per_token > 0.0 { chars_per_token } else { DEFAULT_CHARS_PER_TOKEN };
    (chars as f64 / ratio).ceil() as u64 + images
}

/// An estimate, not a count: `chars_per_token` is the ratio measured on the last round.
pub fn estimate_tokens_with(
    messages: &[AgentMessage],
    overhead_chars: usize,
    chars_per_token: f64,
    notes: &dyn ImageNotes,
) -> u64 {
    tokens_of(estimate_chars(messages, overhead_chars), estimate_image_tokens_total(messages, notes), chars_per_token)
}

/// `estimateTokens(messages)` with no system prompt or tools to add.
pub fn estimate_tokens(messages: &[AgentMessage], chars_per_token: Option<f64>, notes: &dyn ImageNotes) -> u64 {
    estimate_tokens_with(messages, 0, chars_per_token.unwrap_or(DEFAULT_CHARS_PER_TOKEN), notes)
}

pub fn needs_compaction(
    messages: &[AgentMessage],
    window_tokens: f64,
    overhead_chars: usize,
    chars_per_token: f64,
    compact_at: f64,
    notes: &dyn ImageNotes,
) -> bool {
    estimate_tokens_with(messages, overhead_chars, chars_per_token, notes) as f64 > window_tokens * compact_at
}

static TOO_LONG: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"(?i)prompt is too long:\s*([0-9]+)\s*tokens?\s*>\s*([0-9]+)\s*maximum").ok()
});

/// The count and the ceiling of a "prompt is too long" refusal.
pub fn prompt_too_long(message: &str) -> Option<(f64, f64)> {
    let found = TOO_LONG.as_ref()?.captures(message)?;
    Some((found[1].parse().ok()?, found[2].parse().ok()?))
}

/// Head and tail of a result, with how much is missing and how to read it back.
pub fn clip_tool_result(text: &str, head: usize, tail: usize) -> String {
    let len = len16(text);
    if len <= head + tail {
        return text.to_string();
    }
    format!(
        "{}\n\n[... {} chars omitted: read a slice with offset/limit or max_chars ...]\n\n{}",
        head_units(text, head),
        len - head - tail,
        tail_units(text, tail)
    )
}

#[derive(Debug, Clone, Copy, Default)]
pub struct CompactOptions {
    pub window_tokens: Option<f64>,
    pub overhead_chars: usize,
    pub chars_per_token: Option<f64>,
    pub compact_at: Option<f64>,
    pub compact_to: Option<f64>,
    /// Where clipping the recent results starts; `compact_at` when absent.
    pub clip_at: Option<f64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Compaction {
    pub messages: Vec<AgentMessage>,
    pub before: u64,
    pub after: u64,
    pub dropped_messages: usize,
}

/// Lightens a conversation and returns a new one.
pub fn compact(messages: &[AgentMessage], options: CompactOptions, notes: &dyn ImageNotes) -> Compaction {
    compact_with_words(messages, options, None, notes)
}

/// `compact` told what the person wrote in this chat, from the sender recorded
/// on each row. `None`: it is read off the removed messages.
pub fn compact_with_words(
    messages: &[AgentMessage],
    options: CompactOptions,
    person_words: Option<&[PersonWord]>,
    notes: &dyn ImageNotes,
) -> Compaction {
    let overhead = options.overhead_chars;
    let ratio = options.chars_per_token.unwrap_or(DEFAULT_CHARS_PER_TOKEN);
    let compact_at = options.compact_at.unwrap_or(COMPACT_AT_UNMEASURED);
    let estimate = |m: &[AgentMessage]| estimate_tokens_with(m, overhead, ratio, notes);
    let before = estimate(messages);
    let ceiling = options.window_tokens.map(|w| w * options.clip_at.unwrap_or(compact_at));
    let target = options.window_tokens.map(|w| w * options.compact_to.unwrap_or(COMPACT_TO));

    let mut next = messages.to_vec();
    if messages.len() > KEEP_RECENT + 1 {
        lighten_middle(&mut next, notes);
    }
    let mut after = estimate(&next);

    // The weight is in the results that just arrived: clip them against the
    // ceiling, not the target, since the model has not read them yet.
    let still_over = match ceiling {
        Some(ceiling) => after as f64 > ceiling,
        None => after >= before,
    };
    if still_over {
        clip_tail_results(&mut next);
        after = estimate(&next);
    }

    // Lightening has a floor that can sit above the ceiling: cut the oldest turns.
    let mut dropped_messages = 0;
    if let Some(target) = target {
        if after as f64 > target {
            if let Some((cut, dropped)) = drop_oldest(&next, target, overhead, ratio, person_words, notes) {
                next = cut;
                dropped_messages = dropped;
                after = estimate(&next);
            }
        }
    }
    Compaction { messages: next, before, after, dropped_messages }
}

/// The budget is the target: for a history this loop will not send (the handoff).
pub fn compact_to_budget(
    messages: &[AgentMessage],
    budget_tokens: u64,
    person_words: Option<&[PersonWord]>,
    notes: &dyn ImageNotes,
) -> Compaction {
    let window_tokens = Some(budget_tokens as f64 / COMPACT_TO);
    compact_with_words(messages, CompactOptions { window_tokens, ..CompactOptions::default() }, person_words, notes)
}

/// Cuts from the second message up to an `assistant` boundary, keeping the
/// opening request (with a notice) and the recent tail.
fn drop_oldest(
    messages: &[AgentMessage],
    target: f64,
    overhead: usize,
    ratio: f64,
    person_words: Option<&[PersonWord]>,
    notes: &dyn ImageNotes,
) -> Option<(Vec<AgentMessage>, usize)> {
    let first = messages.first()?;
    if messages.len() <= KEEP_RECENT + 1 {
        return None;
    }
    // With the record of who wrote what, the notice of an earlier cut is
    // rewritten whole; without it, that notice is the only copy of its words.
    let (head, before) = match person_words {
        Some(_) => without_notice(first),
        None => (first.clone(), 0),
    };
    // Kept notices share one budget, or each cut would add another to the head.
    let budget = match person_words {
        Some(_) => PERSON_WORDS_BUDGET,
        None => PERSON_WORDS_BUDGET.saturating_sub(notice_chars(&head)),
    };
    let removed = |i: usize| words_in_history(messages.get(1..i).unwrap_or_default());
    let last_cut = messages.len() - KEEP_RECENT;
    // Weighed once: every candidate cut is a suffix of the same messages.
    let weights: Vec<(usize, u64)> = messages.iter().map(|m| (message_chars(m), message_image_tokens(m, notes))).collect();
    let mut suffix = weights.iter().skip(2).fold((0, 0), |sum, w| (sum.0 + w.0, sum.1 + w.1));
    let head_images = weights.first().map_or(0, |w| w.1);
    let mut best = None;
    let head_chars = message_chars(&head);
    // The notices of two cuts differ in the number they open with and, when the words are read
    // off the removed messages, in the words of those between. Written out whole at every cut,
    // they read all the person ever said once per message: seconds of a core for a long chat.
    let mut cut_words = Vec::new();
    let mut notice = person_words.map(|words| notice_size(&said_words(words), budget));
    for i in 2..last_cut {
        // `suffix` holds the weights of `messages[i..]`.
        if i > 2 {
            if let Some(gone) = weights.get(i - 1) {
                suffix = (suffix.0 - gone.0, suffix.1 - gone.1);
            }
        }
        if person_words.is_none() {
            let more = words_in_history(messages.get(i - 1..i).unwrap_or_default());
            if !more.is_empty() {
                cut_words.extend(more);
                notice = None;
            }
        }
        if messages.get(i).is_none_or(|m| m.role != ChatRole::Assistant) {
            continue;
        }
        best = Some(i);
        // Weighed with every word quoted: at most what the kept request will carry.
        let fixed = *notice.get_or_insert_with(|| notice_size(&cut_words, budget));
        let noticed = head_chars + fixed + digits(before + i - 1);
        let tokens = tokens_of(overhead + noticed + suffix.0, head_images + suffix.1, ratio);
        if tokens as f64 <= target {
            break;
        }
    }
    let i = best?;
    let tail = messages.get(i..).unwrap_or_default();
    let words = match person_words {
        Some(words) => {
            let kept: Vec<&AgentMessage> = std::iter::once(&head).chain(tail).collect();
            words_not_in(words, &kept)
        }
        None => removed(i),
    };
    let mut kept = vec![with_notice(&head, before + i - 1, &words, budget)];
    kept.extend_from_slice(tail);
    Some((kept, i - 1))
}

/// What a notice weighs without the digits of its count.
fn notice_size(words: &[PersonWord], budget: usize) -> usize {
    len16(&dropped_notice(0, words, budget)) - digits(0)
}

fn digits(n: usize) -> usize {
    n.checked_ilog10().unwrap_or(0) as usize + 1
}

/// The initial request with the notice appended.
fn with_notice(head: &AgentMessage, dropped: usize, words: &[PersonWord], budget: usize) -> AgentMessage {
    let notice = dropped_notice(dropped, words, budget);
    let content = match &head.content {
        Content::Text(text) => Content::Text(format!("{text}{notice}")),
        Content::Blocks(blocks) => {
            let mut blocks = blocks.clone();
            blocks.push(text_block(notice));
            Content::Blocks(blocks)
        }
    };
    AgentMessage { role: head.role, content }
}

fn clip_tail_results(messages: &mut [AgentMessage]) {
    for m in messages.iter_mut().skip(1) {
        let Content::Blocks(blocks) = &mut m.content else { continue };
        for b in blocks.iter_mut().filter(|b| b.kind == "tool_result") {
            if let Some(Value::String(text)) = &b.content {
                if len16(text) > TAIL_RESULT_HEAD + TAIL_RESULT_TAIL {
                    b.content = Some(clip_tool_result(text, TAIL_RESULT_HEAD, TAIL_RESULT_TAIL).into());
                }
            }
        }
    }
}

fn has_image(blocks: &[Value]) -> bool {
    blocks.iter().any(|b| b["type"] == "image")
}

/// The path `read_file` or `browser_screenshot` wrote beside the image.
fn image_placeholder(blocks: &[Value], notes: &dyn ImageNotes, seen: bool) -> String {
    let caption = blocks.iter().find(|b| b["type"] == "text").and_then(|b| b["text"].as_str()).filter(|t| !t.is_empty());
    let path = caption.and_then(|text| {
        notes.image_caption_path(text).filter(|p| !p.is_empty()).or_else(|| {
            // A screenshot's caption is the handler's raw JSON, not prose.
            serde_json::from_str::<Value>(text).ok()?.get("path")?.as_str().map(str::to_owned)
        })
    });
    image_views::placeholder_text(path.as_deref().filter(|p| !p.is_empty()), caption, seen)
}

fn lighten_middle(messages: &mut [AgentMessage], notes: &dyn ImageNotes) {
    let end = messages.len().saturating_sub(KEEP_RECENT);
    for index in 1..end {
        let seen = image_views::was_sent(messages, index);
        let Some(Content::Blocks(blocks)) = messages.get_mut(index).map(|m| &mut m.content) else { continue };
        for b in blocks.iter_mut() {
            lighten_block(b, notes, seen);
        }
    }
}

/// The block stays with its id, so call and result still pair.
fn lighten_block(b: &mut Block, notes: &dyn ImageNotes, seen: bool) {
    if b.kind == "tool_result" {
        match &b.content {
            // An image placeholder stays: it is short, and it is what counts the looks.
            Some(Value::String(s)) if len16(s) > len16(DROPPED) && !image_views::is_placeholder(s) => {
                b.content = Some(DROPPED.into())
            }
            Some(Value::Array(items)) if has_image(items) => b.content = Some(image_placeholder(items, notes, seen).into()),
            _ => {}
        }
    }
    if b.kind == "tool_use" {
        if let Some(light) = b.input.as_ref().and_then(lighten_input) {
            b.input = Some(light);
        }
    }
}

static LIGHTENED_ARG: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"… \[[0-9]+ chars dropped to fit the context window\]$").ok());

/// Every key survives, and the beginning of each long value. `None`: nothing to lighten.
fn lighten_input(input: &Map<String, Value>) -> Option<Map<String, Value>> {
    let mut touched = false;
    let mut out = Map::new();
    for (key, value) in input {
        let light = match value {
            Value::String(s) if len16(s) > ARG_KEEP_CHARS && !LIGHTENED_ARG.as_ref().is_some_and(|re| re.is_match(s)) => {
                Some(format!(
                    "{}… [{} chars dropped to fit the context window]",
                    head_units(s, ARG_KEEP_CHARS),
                    len16(s) - ARG_KEEP_CHARS
                ))
            }
            Value::Array(_) | Value::Object(_) => {
                let len = json_len(value);
                (len > ARG_KEEP_CHARS).then(|| format!("[{len} chars dropped to fit the context window]"))
            }
            _ => None,
        };
        touched |= light.is_some();
        out.insert(key.clone(), light.map_or_else(|| value.clone(), Value::from));
    }
    touched.then_some(out)
}

/// The model's window in tokens; an unknown model gets the cautious number.
pub fn window_for(model: &str, host: &dyn EngineHost) -> u64 {
    // The long variant wins over any family.
    if split_long_window(model).1 || model.ends_with("-1m") {
        return 1_000_000;
    }
    host.context_window_for(model).unwrap_or(200_000)
}

fn images_of(b: &Block) -> Option<&Vec<Value>> {
    b.content.as_ref()?.as_array().filter(|items| b.kind == "tool_result" && has_image(items))
}

fn replace_images(messages: &[AgentMessage], targets: &[(usize, usize)], notes: &dyn ImageNotes) -> Vec<AgentMessage> {
    let mut out = messages.to_vec();
    for &(mi, bi) in targets {
        let seen = image_views::was_sent(messages, mi);
        let Some(Content::Blocks(blocks)) = out.get_mut(mi).map(|m| &mut m.content) else { continue };
        if let Some(b) = blocks.get_mut(bi) {
            if let Some(placeholder) = images_of(b).map(|items| image_placeholder(items, notes, seen)) {
                b.content = Some(placeholder.into());
            }
        }
    }
    out
}

/// Every `tool_result` with images: where it is, how many, how many base64 bytes.
fn image_refs(messages: &[AgentMessage]) -> Vec<((usize, usize), usize, usize)> {
    let mut refs = Vec::new();
    for (mi, m) in messages.iter().enumerate() {
        let Content::Blocks(blocks) = &m.content else { continue };
        for (bi, b) in blocks.iter().enumerate() {
            if let Some(items) = images_of(b) {
                let images = items.iter().filter(|c| c["type"] == "image");
                let bytes = images.clone().map(|c| c["source"]["data"].as_str().map_or(0, len16)).sum();
                refs.push(((mi, bi), images.count(), bytes));
            }
        }
    }
    refs
}

/// Over either budget, the oldest images become placeholders; the newest stays.
/// `None`: nothing changed.
pub fn enforce_image_history_budget(messages: &[AgentMessage], notes: &dyn ImageNotes) -> Option<Vec<AgentMessage>> {
    let refs = image_refs(messages);
    let mut count: usize = refs.iter().map(|r| r.1).sum();
    let mut bytes: usize = refs.iter().map(|r| r.2).sum();
    if count <= IMAGE_HISTORY_COUNT_BUDGET && bytes <= IMAGE_HISTORY_BYTE_BUDGET {
        return None;
    }
    let mut targets = Vec::new();
    for r in refs.iter().take(refs.len().saturating_sub(1)) {
        if count <= IMAGE_HISTORY_COUNT_TARGET && bytes <= IMAGE_HISTORY_BYTE_TARGET {
            break;
        }
        targets.push(r.0);
        count -= r.1;
        bytes -= r.2;
    }
    (!targets.is_empty()).then(|| replace_images(messages, &targets, notes))
}

/// Every image out, captions kept: the last resort after the API refused one.
pub fn strip_all_images(messages: &[AgentMessage], notes: &dyn ImageNotes) -> Vec<AgentMessage> {
    let targets: Vec<_> = image_refs(messages).into_iter().map(|r| r.0).collect();
    replace_images(messages, &targets, notes)
}

#[cfg(test)]
#[path = "compaction_cut_tests.rs"]
mod cut_tests;
