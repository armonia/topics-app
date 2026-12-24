//! `shared/spec-duplicate-ids.ts`: a requirement id defined twice in a merged
//! spec file. Offsets are in UTF-16 units, as JavaScript counts them.

use std::collections::HashSet;
use std::sync::LazyLock;

use regex::Regex;

use crate::ports::js_text;

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequirementOccurrence {
    pub id: String,
    pub title: String,
    pub id_start: usize,
    pub id_end: usize,
    pub heading_line: String,
}

/// `REQUIREMENT_HEADING`, for a text whose line terminators are all `\n`.
static HEADING: LazyLock<Option<Regex>> = LazyLock::new(|| {
    let s = js_text::SPACE;
    Regex::new(&format!(r"(?m)^###[{s}]+Requirement:[{s}]*([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-[0-9]+[a-z]?)[{s}]*[—–-]*[{s}]*(.*)$")).ok()
});

pub fn read_headings(text: &str) -> Vec<RequirementOccurrence> {
    let Some(heading) = HEADING.as_ref() else { return Vec::new() };
    // `\s` matches the other terminators too, `.` and the anchors treat them as `\n`.
    let normal: String = text.chars().map(|c| if js_text::is_terminator(c) { '\n' } else { c }).collect();
    let units: Vec<u16> = text.encode_utf16().collect();
    let (mut bytes, mut count) = (0, 0);
    let mut utf16_at = |at: usize| {
        count += js_text::len(&normal[bytes..at]);
        bytes = at;
        count
    };
    let original = |a: usize, b: usize| String::from_utf16_lossy(&units[a..b]);
    heading
        .captures_iter(&normal)
        .filter_map(|c| {
            let (all, id, title) = (c.get(0)?, c.get(1)?, c.get(2)?);
            let start = utf16_at(all.start());
            let id_start = utf16_at(id.start());
            let id_end = utf16_at(id.end());
            let title_start = utf16_at(title.start());
            let end = utf16_at(all.end());
            Some(RequirementOccurrence {
                id: id.as_str().to_string(),
                title: js_text::trim(&original(title_start, end)).to_string(),
                id_start,
                id_end,
                heading_line: js_text::trim(&original(start, end)).to_string(),
            })
        })
        .collect()
}

/// `-digits[letter]` at the end: where it starts, and its digits.
fn suffix(id: &str) -> Option<(usize, &str)> {
    let body = id.strip_suffix(|c: char| c.is_ascii_lowercase()).unwrap_or(id);
    let head = body.trim_end_matches(|c: char| c.is_ascii_digit());
    (head.len() < body.len() && head.ends_with('-')).then(|| (head.len() - 1, &body[head.len()..]))
}

fn id_prefix(id: &str) -> &str {
    suffix(id).map_or(id, |(at, _)| &id[..at])
}

fn id_digits(id: &str) -> &str {
    suffix(id).map_or("0", |(_, digits)| digits)
}

/// The first free number for `prefix`, padded like `sample_digits` while it fits.
pub fn next_free_id(ids: &[String], prefix: &str, sample_digits: &str) -> String {
    let max = ids
        .iter()
        .filter(|id| id_prefix(id) == prefix)
        .filter_map(|id| id_digits(id).parse::<f64>().ok())
        .fold(0.0, f64::max);
    let next = topics_server_core::js::number(max + 1.0);
    format!("{prefix}-{next:0>width$}", width = sample_digits.len())
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(tag = "kind", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum DuplicatePlan {
    Renumber { id: String, new_id: String, branch_occurrence: RequirementOccurrence },
    Ambiguous { id: String, free_id: String },
}

pub fn is_renumber_plan(plan: &DuplicatePlan) -> bool {
    matches!(plan, DuplicatePlan::Renumber { .. })
}

pub fn is_ambiguous_plan(plan: &DuplicatePlan) -> bool {
    matches!(plan, DuplicatePlan::Ambiguous { .. })
}

/// What to do about every id defined more than once; `main_text` is the file on
/// `main`, `None` when it is not there.
pub fn plan_duplicate_ids(merged_text: &str, main_text: Option<&str>) -> Vec<DuplicatePlan> {
    let merged = read_headings(merged_text);
    let all_ids: Vec<String> = merged.iter().map(|h| h.id.clone()).collect();
    let mut by_id: Vec<(String, Vec<RequirementOccurrence>)> = Vec::new();
    for h in merged {
        match by_id.iter_mut().find(|(id, _)| *id == h.id) {
            Some((_, list)) => list.push(h),
            None => by_id.push((h.id.clone(), vec![h])),
        }
    }
    let main_lines: Option<HashSet<String>> = main_text.map(|t| read_headings(t).into_iter().map(|h| h.heading_line).collect());
    by_id
        .into_iter()
        .filter(|(_, occurrences)| occurrences.len() >= 2)
        .map(|(id, occurrences)| {
            let free_id = next_free_id(&all_ids, id_prefix(&id), id_digits(&id));
            let Some(lines) = &main_lines else { return DuplicatePlan::Ambiguous { id, free_id } };
            let mut new: Vec<_> = occurrences.into_iter().filter(|o| !lines.contains(&o.heading_line)).collect();
            match (new.pop(), new.is_empty()) {
                (Some(branch_occurrence), true) => DuplicatePlan::Renumber { id, new_id: free_id, branch_occurrence },
                _ => DuplicatePlan::Ambiguous { id, free_id },
            }
        })
        .collect()
}

pub fn apply_renumber(text: &str, occurrence: &RequirementOccurrence, new_id: &str) -> String {
    let end = js_text::len(text);
    format!("{}{new_id}{}", js_text::slice(text, 0, occurrence.id_start), js_text::slice(text, occurrence.id_end, end))
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct Rewritten {
    pub text: String,
    pub ambiguous: bool,
}

/// Whole-word replacement of `old_id` on the lines the branch owns (1-indexed).
pub fn rewrite_id_references(text: &str, old_id: &str, new_id: &str, owned_lines: &HashSet<i64>, collapsed_lines: &HashSet<i64>) -> Rewritten {
    let mut ambiguous = false;
    let word = (!owned_lines.is_empty()).then(|| Regex::new(&format!(r"(?-u:\b){}(?-u:\b)", regex::escape(old_id))).ok()).flatten();
    let Some(word) = word else { return Rewritten { text: text.to_string(), ambiguous } };
    let out: Vec<String> = text
        .split('\n')
        .enumerate()
        .map(|(i, line)| {
            let number = i as i64 + 1;
            if !owned_lines.contains(&number) || !word.is_match(line) {
                return line.to_string();
            }
            if collapsed_lines.contains(&number) {
                ambiguous = true;
                return line.to_string();
            }
            // `$$` and `$&` in the new id mean what they mean to `String.replace`.
            word.replace_all(line, |_: &regex::Captures| new_id.replace("$$", "\0").replace("$&", old_id).replace('\0', "$")).into_owned()
        })
        .collect();
    Rewritten { text: out.join("\n"), ambiguous }
}
