//! `shared/modelMergeKey.ts`: the key that makes one row of the same model
//! served by different engines, and the family/version rule.

use serde::Serialize;

use crate::shared::model_maker::bare_model_id;

/// Where a `-YYYYMMDD` that is followed by `[` or by the end starts.
fn date_at(text: &str) -> Option<usize> {
    let bytes = text.as_bytes();
    (0..bytes.len()).find(|&i| {
        bytes[i] == b'-'
            && bytes.get(i + 1..i + 9).is_some_and(|d| d.iter().all(u8::is_ascii_digit))
            && matches!(bytes.get(i + 9), None | Some(b'['))
    })
}

/// Runtime prefix and `vendor/` off, lower-case, `:latest` off, `:` and `.` to
/// `-`, a trailing date off.
pub fn merge_key(id: &str) -> String {
    let mut m = bare_model_id(id);
    if let Some(slash) = m.find('/').filter(|&at| at > 0) {
        m = m[slash + 1..].to_string();
    }
    let mut out = m.strip_suffix(":latest").unwrap_or(&m).replace([':', '.'], "-");
    if let Some(at) = date_at(&out) {
        out.replace_range(at..at + 9, "");
    }
    out
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FamilyVersion {
    pub family: String,
    pub version: Option<Vec<f64>>,
}

/// Length of the `\[[^\]]*\]$` tail: it starts at the first `[` after the last
/// `]` that precedes the closing one.
fn tail_start(key: &str) -> Option<usize> {
    let body = key.strip_suffix(']')?;
    let from = body.rfind(']').map_or(0, |at| at + 1);
    body[from..].find('[').map(|at| from + at)
}

fn is_number(word: &str) -> bool {
    !word.is_empty() && word.bytes().all(|b| b.is_ascii_digit())
}

/// The family is the key without its first run of bare numbers (at most two).
pub fn family_version(key: &str) -> FamilyVersion {
    let (base, tail) = key.split_at(tail_start(key).unwrap_or(key.len()));
    let words: Vec<&str> = base.split('-').filter(|w| !(w.len() == 8 && is_number(w))).collect();
    let Some(at) = words.iter().position(|w| is_number(w)) else {
        return FamilyVersion { family: format!("{base}{tail}"), version: None };
    };
    let mut end = at;
    while end < words.len() && end - at < 2 && is_number(words[end]) {
        end += 1;
    }
    let version = words[at..end].iter().map(|w| w.parse().unwrap_or(f64::INFINITY)).collect();
    let family = [&words[..at], &words[end..]].concat().join("-") + tail;
    FamilyVersion { family, version: Some(version) }
}

/// Number by number, a missing one reading 0.
pub fn compare_versions(a: &[f64], b: &[f64]) -> f64 {
    (0..a.len().max(b.len()))
        .map(|i| a.get(i).copied().unwrap_or(0.0) - b.get(i).copied().unwrap_or(0.0))
        .find(|diff| *diff != 0.0 && !diff.is_nan())
        .unwrap_or(0.0)
}
