//! The `[slot]` lines a queued heavy command prints (`shared/slot-acquired.ts`).

use std::sync::LazyLock;

use regex::Regex;

use crate::js_compat::fixed;

pub const SLOT_ACQUIRED_PREFIX: &str = "[slot] acquired";
pub const SLOT_WAITING_PREFIX: &str = "[slot] waiting";

pub fn slot_waiting_line(label: &str) -> String {
    format!("{SLOT_WAITING_PREFIX} {label}: queued behind another run, the command has not started")
}

static WAITING: LazyLock<Regex> = LazyLock::new(|| fixed(r"(?:^|\n)\[slot\] waiting "));

pub fn has_slot_waiting(text: &str) -> bool {
    WAITING.is_match(text)
}

pub fn slot_acquired_line(label: &str, queued_ms: f64, run: Option<&str>) -> String {
    // `Math.round` rounds halves up.
    let seconds = (queued_ms / 1000.0 + 0.5).floor().max(0.0);
    let seconds = topics_server_core::js::number(seconds);
    let run = run.filter(|r| !r.is_empty()).map(|r| format!(" (run {r})")).unwrap_or_default();
    format!("{SLOT_ACQUIRED_PREFIX} {label}: {seconds} s in the queue, the command starts now{run}")
}

pub fn slot_queued_again_line(label: &str, run: &str, pid: &str, group: &str) -> String {
    format!("{SLOT_WAITING_PREFIX} {label}: its place was taken while frozen, the command is stopped until it holds one (run {run}, pid {pid}, group {group})")
}

static RUN: LazyLock<Regex> = LazyLock::new(|| fixed(r"\[slot\] acquired [^\n]*?: [0-9]+ s in the queue[^\n]*? \(run ([0-9a-f]+)\)"));

/// Offsets are UTF-16 units, as in JavaScript.
fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

#[derive(Debug, PartialEq)]
pub struct SlotRun {
    pub run: String,
    pub end: usize,
}

pub fn parse_slot_run(text: &str) -> Option<SlotRun> {
    let found = RUN.captures(text)?;
    Some(SlotRun { run: found.get(1)?.as_str().to_string(), end: utf16_len(&text[..found.get(0)?.end()]) })
}

#[derive(Debug, PartialEq)]
pub struct QueuedAgain {
    pub end: usize,
    pub pid: f64,
    pub group: f64,
}

/// `run` is matched as text. Bun splices it into the pattern, and every caller
/// hands over the hexadecimal id of `parse_slot_run`, where the two agree.
pub fn find_slot_queued_again(text: &str, run: &str) -> Option<QueuedAgain> {
    let pattern = format!(r"\[slot\] waiting [^\n]*\(run {}, pid ([0-9]+), group ([0-9]+)\)", regex::escape(run));
    let found = Regex::new(&pattern).ok()?.captures(text)?;
    let number = |i: usize| found.get(i).and_then(|m| m.as_str().parse::<f64>().ok());
    Some(QueuedAgain { end: utf16_len(&text[..found.get(0)?.end()]), pid: number(1)?, group: number(2)? })
}

pub fn find_slot_reacquired(text: &str, run: &str) -> Option<usize> {
    let pattern = format!(r"\[slot\] acquired [^\n]*\(run {}\)", regex::escape(run));
    let found = Regex::new(&pattern).ok()?.find(text)?;
    Some(utf16_len(&text[..found.end()]))
}

static ACQUIRED: LazyLock<Regex> = LazyLock::new(|| fixed(r"\[slot\] acquired [^\n]*?: ([0-9]+) s in the queue"));

pub fn parse_slot_acquired(text: &str) -> Option<f64> {
    ACQUIRED.captures(text)?.get(1)?.as_str().parse::<f64>().ok().map(|s| s * 1000.0)
}
