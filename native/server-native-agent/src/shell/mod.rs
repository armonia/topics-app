//! Shell parsing, a port of `unbash` 4.0.10 as far as the guards read the AST.
//!
//! Ported from <https://github.com/webpro-nl/unbash>, ISC License,
//! Copyright (c) Lars Kappert. Permission to use, copy, modify, and/or
//! distribute this software for any purpose with or without fee is hereby
//! granted, provided that the above copyright notice and this permission notice
//! appear in all copies. The full text, disclaimer included, is in
//! `LICENSE.unbash` next to this file.
//!
//! Strings are UTF-16 code units, so every offset matches JavaScript's.
//! Not ported: the printer, `shebang`. Of an unquoted heredoc body only the
//! expansions are read (`Redirect::body_expansions`).

mod ansi_c;
mod arith;
mod ast;
mod dump;
mod lexer;
mod parser;

use std::cell::Cell;

pub use ast::*;
pub use dump::dump_script;
pub use parser::parse;

/// Nested levels past which a command is not read any further. The JavaScript
/// parser would overflow its stack on such input; here the caller fails closed.
const MAX_DEPTH: u32 = 6_000;
/// Code units parsed in one decision past which the walk stops (re-reading of
/// `ssh ssh ssh …` is exponential).
const MAX_WORK: u64 = 20_000_000;
/// Stack of the thread that parses and judges: `MAX_DEPTH` levels fit in it.
const STACK: usize = 256 * 1024 * 1024;

thread_local! {
    static DEPTH: Cell<u32> = const { Cell::new(0) };
    static BLOWN: Cell<bool> = const { Cell::new(false) };
    static WORK: Cell<u64> = const { Cell::new(0) };
}

/// One level of recursion, given back on drop.
pub struct Frame(());

impl Drop for Frame {
    fn drop(&mut self) {
        DEPTH.with(|d| d.set(d.get().saturating_sub(1)));
    }
}

/// `None` once the budget is spent: the caller returns without recursing.
pub fn enter() -> Option<Frame> {
    if blown() {
        return None;
    }
    DEPTH.with(|d| {
        if d.get() >= MAX_DEPTH {
            BLOWN.with(|b| b.set(true));
            None
        } else {
            d.set(d.get() + 1);
            Some(Frame(()))
        }
    })
}

/// Says that something was not read: `blown()` is true from here on.
pub fn give_up() {
    blow();
}

pub(crate) fn blow() {
    BLOWN.with(|b| b.set(true));
}

pub fn charge(units: usize) {
    WORK.with(|w| {
        w.set(w.get().saturating_add(units as u64 + 1));
        if w.get() > MAX_WORK {
            blow();
        }
    });
}

/// True when something was left unread: whatever was concluded must be discarded.
pub fn blown() -> bool {
    BLOWN.with(|b| b.get())
}

/// Runs `f` with a stack deep enough for the parser, on fresh budgets.
/// `None` when the thread cannot be made or `f` panicked: fail closed on it.
pub fn with_parser_stack<T: Send>(f: impl FnOnce() -> T + Send) -> Option<T> {
    std::thread::scope(|scope| {
        std::thread::Builder::new().stack_size(STACK).spawn_scoped(scope, f).ok().and_then(|handle| handle.join().ok())
    })
}

/// A JavaScript string.
pub type U = Vec<u16>;

pub fn u(s: &str) -> U {
    s.encode_utf16().collect()
}

pub fn s(units: &[u16]) -> String {
    String::from_utf16_lossy(units)
}

/// `source.slice(a, b)` for offsets that are never negative.
pub fn slice(src: &[u16], a: usize, b: usize) -> &[u16] {
    let b = b.min(src.len());
    let a = a.min(b);
    src.get(a..b).unwrap_or(&[])
}

/// `\s` and `String.prototype.trim` of JavaScript.
pub fn js_space(c: u16) -> bool {
    matches!(c, 9..=13 | 32 | 0xa0 | 0x1680 | 0x2000..=0x200a | 0x2028 | 0x2029 | 0x202f | 0x205f | 0x3000 | 0xfeff)
}

pub(crate) fn trim(s: &[u16]) -> &[u16] {
    let start = s.iter().position(|&c| !js_space(c)).unwrap_or(s.len());
    let end = s.iter().rposition(|&c| !js_space(c)).map_or(start, |i| i + 1);
    slice(s, start, end)
}
