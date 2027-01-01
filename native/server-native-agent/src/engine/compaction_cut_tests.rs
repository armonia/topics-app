//! The cut of the oldest turns against the one it replaces, kept here as it was: the same
//! bytes come out, without reading the person's words again at every message.

use std::time::Instant;

use super::*;

/// The notice written out whole at every possible cut.
fn cut_as_before(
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
    let quoted = person_words.map(said_words);
    for i in 2..last_cut {
        // `suffix` holds the weights of `messages[i..]`.
        if i > 2 {
            if let Some(gone) = weights.get(i - 1) {
                suffix = (suffix.0 - gone.0, suffix.1 - gone.1);
            }
        }
        if messages.get(i).is_none_or(|m| m.role != ChatRole::Assistant) {
            continue;
        }
        best = Some(i);
        // Weighed with every word quoted: at most what the kept request will carry.
        let noticed = match &quoted {
            Some(words) => with_notice(&head, before + i - 1, words, budget),
            None => with_notice(&head, before + i - 1, &removed(i), budget),
        };
        let tokens = tokens_of(overhead + message_chars(&noticed) + suffix.0, head_images + suffix.1, ratio);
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

struct NoImages;

impl ImageNotes for NoImages {
    fn image_size(&self, _: &[u8]) -> Option<(u64, u64)> {
        None
    }
    fn image_caption_path(&self, _: &str) -> Option<String> {
        None
    }
}

/// Numbers that are the same at every run.
struct Dice(u64);

impl Dice {
    fn below(&mut self, n: usize) -> usize {
        self.0 = self.0.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
        (self.0 >> 33) as usize % n.max(1)
    }

    /// `units` UTF-16 units of words, accents and pairs among them.
    fn text(&mut self, units: usize) -> String {
        let pieces = ["word ", "perché ", "line\n", "🙂", "a", "  ", "`shot.png` ", "1. [x] "];
        let mut out = String::new();
        let mut left = units;
        while left > 0 {
            let piece = pieces[self.below(pieces.len())];
            let piece = if len16(piece) <= left { piece } else { "z" };
            out.push_str(piece);
            left -= len16(piece);
        }
        out
    }
}

fn message(role: ChatRole, content: Content) -> AgentMessage {
    AgentMessage { role, content }
}

fn same(messages: &[AgentMessage], target: f64, overhead: usize, words: Option<&[PersonWord]>, case: &str) -> usize {
    let before = cut_as_before(messages, target, overhead, 4.0, words, &NoImages);
    let after = drop_oldest(messages, target, overhead, 4.0, words, &NoImages);
    let bytes = |cut: &Option<(Vec<AgentMessage>, usize)>| serde_json::to_vec(cut).expect("a cut is written");
    assert!(bytes(&before) == bytes(&after), "{case}: another conversation comes out");
    after.map_or(0, |cut| cut.1)
}

/// @covers CHAT-COMPACT-08
#[test]
fn a_cut_weighed_once_leaves_the_same_conversation() {
    let mut dice = Dice(7);
    let mut cuts = std::collections::BTreeSet::new();
    for case in 0..600 {
        let (mut messages, mut words) = (Vec::new(), Vec::new());
        for i in 0..4 + dice.below(60) {
            let size = [0, 3, 90, 700, 5_000][dice.below(5)];
            let text = dice.text(size);
            let text = match dice.below(12) {
                0 => format!("{text}\n\n[{} earlier messages of this conversation were removed to fit]", dice.below(2_000)),
                1 => format!("[Topics] {text}"),
                _ => text,
            };
            if i % 2 == 0 {
                if dice.below(3) > 0 {
                    let at = (dice.below(2) == 0).then(|| "2026-12-25T18:03:09.000Z".to_owned());
                    let files = (0..dice.below(3)).map(|n| format!("/tmp/{n}.png")).collect();
                    words.push(PersonWord { at, text: text.trim().to_owned(), files });
                }
                let blocks = dice.below(3) == 0;
                messages.push(message(ChatRole::User, if blocks { Content::Blocks(vec![text_block(text), text_block("more")]) } else { Content::Text(text) }));
            } else {
                messages.push(message(ChatRole::Assistant, Content::Text(text)));
            }
        }
        let weight = estimate_tokens(&messages, None, &NoImages) as f64;
        let target = weight * dice.below(110) as f64 / 100.0;
        let overhead = dice.below(2) * 1_000;
        for words in [Some(words.as_slice()), Some(&[][..]), None] {
            cuts.insert(same(&messages, target, overhead, words, &format!("case {case}, {} words", words.map_or(0, <[_]>::len))));
        }
    }
    assert!(cuts.len() > 20, "the cases all cut alike: {cuts:?}");
}

/// Chats of a real server, by role and length alone: 0 a person, 1 the machine, 2 an answer
/// with the lengths of its results. The time is the other half of the promise: the longest one
/// held a core for seconds at every restart.
/// @covers CHAT-COMPACT-08
#[test]
fn a_real_chat_is_cut_alike_in_a_tenth_of_the_time() {
    let shapes: Vec<Vec<Vec<usize>>> = serde_json::from_str(include_str!("../../tests/real-chat-shapes.json")).expect("the shapes");
    let mut dice = Dice(11);
    let mut slowest = (0.0, 0.0);
    for (n, shape) in shapes.iter().enumerate() {
        let (mut messages, mut words) = (vec![message(ChatRole::User, Content::Text("the request".into()))], Vec::new());
        for row in shape {
            let text = dice.text(row[1]);
            if row[0] == 0 {
                words.push(PersonWord { at: None, text: text.trim().to_owned(), files: Vec::new() });
            }
            let role = if row[0] == 2 { ChatRole::Assistant } else { ChatRole::User };
            messages.push(message(role, Content::Text(text)));
            for size in &row[2..] {
                let result = Block { kind: "tool_result".into(), content: Some("r".repeat(*size).into()), ..Block::default() };
                messages.push(message(ChatRole::User, Content::Blocks(vec![result])));
                messages.push(message(ChatRole::Assistant, Content::Text("next".into())));
            }
        }
        let target = crate::engine::history_rehydrate::REHYDRATE_WINDOW_TOKENS as f64 * COMPACT_TO;
        same(&messages, target, 0, Some(&words), &format!("chat {n}"));
        let time = |cut: &dyn Fn()| {
            let started = Instant::now();
            cut();
            started.elapsed().as_secs_f64()
        };
        let before = time(&|| drop(cut_as_before(&messages, target, 0, 4.0, Some(&words), &NoImages)));
        let after = time(&|| drop(drop_oldest(&messages, target, 0, 4.0, Some(&words), &NoImages)));
        println!("chat {n}: {} messages, {} words, {before:.3} s -> {after:.3} s", messages.len(), words.len());
        if before > slowest.0 {
            slowest = (before, after);
        }
    }
    assert!(slowest.1 * 10.0 < slowest.0, "{:.3} s, it was {:.3}", slowest.1, slowest.0);
}
