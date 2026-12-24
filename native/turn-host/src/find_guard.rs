//! `find-guard.ts`: reading a `find` command line for what it deletes.

use crate::js_path::basename;

#[derive(Default)]
pub struct Plan {
    pub roots: Vec<usize>,
    pub follow: bool,
    pub follow_all: bool,
    pub deletes: bool,
    pub only_empty: bool,
    pub extras: Vec<usize>,
    pub embedded: bool,
    pub execdir: bool,
    /// The git, mv and ln each `-exec` runs: the index of the command word and the end of its words.
    pub runs: Vec<(usize, usize)>,
}

const EXEC: &[&str] = &["-exec", "-execdir", "-ok", "-okdir"];
/// Commands an `-exec` runs that lose or move work without being rm.
const EFFECTS: &[&str] = &["git", "mv", "ln"];
const BEFORE_COMMAND: &[&str] = &["sudo", "doas", "env", "nice", "nohup", "timeout", "command", "ionice", "stdbuf"];

pub fn read(values: &[Option<String>], texts: &[&str]) -> Plan {
    let mut plan = Plan::default();
    let value = |k: usize| values.get(k).and_then(|v| v.as_deref());
    let mut i = 0;
    while i < values.len() {
        let v = value(i).unwrap_or("");
        if v == "-L" {
            plan.follow = true;
            plan.follow_all = true;
        } else if v == "-H" {
            plan.follow = true;
        } else if v == "-D" {
            i += 1;
        } else if v != "-P" && !v.strip_prefix("-O").is_some_and(|n| n.bytes().all(|c| c.is_ascii_digit())) {
            break;
        }
        i += 1;
    }
    while i < values.len() {
        let v = value(i).unwrap_or(texts[i]);
        if (v.len() > 1 && v.starts_with('-')) || matches!(v, "(" | "!" | ")" | ",") {
            break;
        }
        plan.roots.push(i);
        i += 1;
    }
    let (mut empty, mut bypass, mut unguarded) = (false, false, false);
    while i < values.len() {
        match value(i) {
            Some("-o" | "-or" | "!" | "-not" | ",") => bypass = true,
            Some("-empty") => empty = true,
            Some("-follow") => {
                plan.follow = true;
                plan.follow_all = true;
            }
            Some("-delete") => {
                plan.deletes = true;
                unguarded |= !empty;
            }
            Some(v) if EXEC.contains(&v) => {
                let mut end = i + 1;
                while end < values.len() && value(end) != Some(";") && !(value(end) == Some("+") && value(end - 1) == Some("{}")) {
                    end += 1;
                }
                let is_rm = |k: usize| basename(value(k).unwrap_or("")) == "rm";
                let is_effect = |k: usize| EFFECTS.contains(&basename(value(k).unwrap_or("")));
                let mut at = i + 1;
                if BEFORE_COMMAND.contains(&basename(value(at).unwrap_or(""))) {
                    while at < end && !is_rm(at) && !is_effect(at) {
                        at += 1;
                    }
                }
                if at < end && is_effect(at) {
                    plan.runs.push((at, end));
                }
                if at < end && is_rm(at) {
                    plan.deletes = true;
                    unguarded |= !empty;
                    plan.execdir |= v.ends_with("dir");
                    for k in at + 1..end {
                        match value(k) {
                            Some(word) if word == "{}" || word.starts_with('-') => {}
                            Some(word) if word.contains("{}") => plan.embedded = true,
                            _ => plan.extras.push(k),
                        }
                    }
                }
                i = end;
            }
            _ => {}
        }
        i += 1;
    }
    plan.only_empty = plan.deletes && !unguarded && !bypass;
    plan
}
