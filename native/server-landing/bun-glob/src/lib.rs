//! `Bun.Glob`, the syntax a board writes its own paths in. `matcher.rs` is
//! Bun's matcher as it is, so that no rule of a board reads differently in Rust:
//! `src/glob/matcher.rs` of oven-sh/bun at the version the server runs on
//! (1.4.5, a7733435c; MIT, see its header). Only its two `use` lines differ.
//! `support.rs` has the few helpers it takes from the rest of Bun.

#[allow(dead_code, unused_imports, clippy::all)]
#[rustfmt::skip]
mod matcher;
mod support;

/// `new Bun.Glob(pattern).match(path)`.
pub fn matches(pattern: &str, path: &str) -> bool {
    matcher::r#match(pattern.as_bytes(), path.as_bytes()).matches()
}
