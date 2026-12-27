//! `shared/reasoning-sentences.ts`: the sentence units of a reasoning block.
//! Both sides must cut the same text the same way (UAX 29).

use std::sync::LazyLock;

use regex::Regex;
use unicode_segmentation::UnicodeSegmentation;

use crate::shared::views_util::{is_js_space, js_trim};

/// Below this many letters a sentence is not worth a translation.
const MIN_LETTERS: usize = 8;

static LETTER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\p{L}").expect("a fixed pattern"));

/// The raw segments, whitespace kept, so joining them gives `text` back.
pub fn split_sentences(text: &str) -> Vec<&str> {
    text.split_sentence_bounds().collect()
}

pub fn is_translatable_sentence(sentence: &str) -> bool {
    let core = js_trim(sentence);
    core.contains(is_js_space) && LETTER.find_iter(core).count() >= MIN_LETTERS
}
