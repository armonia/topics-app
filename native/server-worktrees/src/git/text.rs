//! `git-relative-date.ts` and `shared/multi-edit-diff.ts`.

use serde_json::Value;

/// The "3 days ago" of git, from seconds since the epoch.
pub fn git_relative_date(author_time: i64, now: i64) -> String {
    let seconds = now.abs_diff(author_time);
    let unit = |count: u64, unit: &str| format!("{count} {unit}{}", if count == 1 { "" } else { "s" });
    let label = |days: u64, seconds: u64| {
        if days < 14 {
            return unit(days, "day");
        }
        if days < 70 {
            return unit((days + 3) / 7, "week");
        }
        let months = (days * 12 + 182) / 365;
        if days < 365 {
            return unit(months, "month");
        }
        let (years, rest) = (months / 12, months % 12);
        if years >= 5 {
            return unit((seconds + 183 * 86_400) / (365 * 86_400), "year");
        }
        if rest == 0 { unit(years, "year") } else { format!("{}, {}", unit(years, "year"), unit(rest, "month")) }
    };
    let minutes = (seconds + 30) / 60;
    let hours = (minutes + 30) / 60;
    let label = if seconds < 90 {
        unit(seconds, "second")
    } else if minutes < 90 {
        unit(minutes, "minute")
    } else if hours < 36 {
        unit(hours, "hour")
    } else {
        label((hours + 12) / 24, seconds)
    };
    if author_time > now { "in the future".to_owned() } else { format!("{label} ago") }
}

/// The unified-diff text of a batch of edits.
pub fn batch_edit_unified_diff(edits: &[Value]) -> String {
    let mut out: Vec<String> = Vec::new();
    for (i, edit) in edits.iter().enumerate() {
        out.push(format!("@@ edit {}/{} @@", i + 1, edits.len()));
        for (long, short, sign) in [("old_string", "old", '-'), ("new_string", "new", '+')] {
            let value = match &edit[long] {
                Value::Null => &edit[short],
                value => value,
            };
            if let Some(text) = value.as_str().filter(|t| !t.is_empty()) {
                out.extend(text.split('\n').map(|line| format!("{sign}{line}")));
            }
        }
    }
    out.join("\n")
}

/// The `length` of a JavaScript string.
pub(super) fn units(text: &str) -> usize {
    text.encode_utf16().count()
}

/// `text.slice(0, max)` in UTF-16 units, never half a character.
pub(super) fn prefix16(text: &str, max: usize) -> &str {
    let mut left = max;
    for (at, c) in text.char_indices() {
        match left.checked_sub(c.len_utf16()) {
            Some(rest) => left = rest,
            None => return &text[..at],
        }
    }
    text
}
