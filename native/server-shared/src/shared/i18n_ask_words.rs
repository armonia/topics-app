//! The words a question to a person is read by, one list for each language. Few and declared: everything else the rules
//! of `ask_shape` read is punctuation. A language is added here.

/// What a text says when it asks nothing.
pub const NOTHING_TO_DECIDE: &[(&str, &[&str])] = &[
    ("it", &["niente da decidere", "nulla da decidere", "nessuna decisione da prendere"]), // allow-italian: matched against an agent's words
    ("en", &["nothing to decide", "no decision needed"]),
];

/// Abbreviations whose full stop is followed by a capital and ends no sentence.
pub const ABBREVIATIONS: &[(&str, &[&str])] = &[
    ("it", &["sig", "sigg", "dott", "ing", "avv", "prof", "geom", "arch", "rag", "gent", "spett", "es"]), // allow-italian: matched against an agent's words
    ("en", &["mr", "mrs", "ms", "dr", "st", "vs"]),
];

/// The first of `words` that `holds` takes, in any language.
pub fn any_word(words: &[(&str, &'static [&'static str])], holds: impl Fn(&str) -> bool) -> Option<&'static str> {
    words.iter().flat_map(|(_, all)| all.iter().copied()).find(|w| holds(w))
}
