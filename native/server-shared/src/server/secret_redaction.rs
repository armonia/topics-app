//! `server/lib/secret-redaction.ts` (SEC-02): secrets in tool arguments and
//! output are masked before they are stored or sent back to the model. The
//! rule list is closed on purpose.

use std::borrow::Cow;
use std::sync::LazyLock;

use regex::{Captures, Regex};
use serde_json::Value;

use crate::shared::views_util::JS_SPACE;

/// What replaces a secret value. Part of the spec, do not translate.
pub const REDACTED: &str = "[oscurato]"; // allow-italian: literal marker fixed by the SEC-02 spec

type Replace = fn(&Captures) -> String;

fn head_then_marker(c: &Captures) -> String {
    format!("{}{REDACTED}", &c[1])
}

static RULES: LazyLock<Vec<(Regex, Replace)>> = LazyLock::new(|| {
    // `{S}` is JavaScript's `\s`, `{B}` its ASCII `\b`.
    let rules: [(&str, Replace); 6] = [
        (r#"({B}sshpass[{S}]+-p[{S}]*)(?:'[^']*'|"[^"]*"|[^{S}'"]+)"#, |c| format!("{}'{REDACTED}'", &c[1])),
        (r#"(--(?:password|passwd|pass)(?:=|[{S}]+))(?:'[^']*'|"[^"]*"|[^{S}'"]+)"#, head_then_marker),
        (r#"({B}(?:mysql|mysqldump|mysqladmin|mariadb){B}[^\n|;&]*?[{S}]-p)(?:'[^']*'|"[^"]*"|[^{S}'"]+)"#, head_then_marker),
        (
            r#"({B}(?i-u:Authorization)[{S}]*[:=][{S}]*["']?(?:(?:(?i-u:Bearer|Basic|Token|Digest))[{S}]+)?)[^{S}"'\\]+"#,
            head_then_marker,
        ),
        (r"(-----BEGIN [A-Z ]*PRIVATE KEY-----)(?s:.)*?(?:(-----END [A-Z ]*PRIVATE KEY-----)|\z)", |c| {
            format!("{}\n{REDACTED}\n{}", &c[1], c.get(2).map_or("", |m| m.as_str()))
        }),
        (
            r"{B}(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|sk-ant-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{32,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|glpat-[A-Za-z0-9_-]{20}|npm_[A-Za-z0-9]{36}){B}",
            |_| REDACTED.to_string(),
        ),
    ];
    rules
        .into_iter()
        .map(|(pattern, replace)| {
            let pattern = pattern.replace("{S}", JS_SPACE).replace("{B}", r"(?-u:\b)");
            (Regex::new(&pattern).expect("a fixed pattern"), replace)
        })
        .collect()
});

/// Masks every secret in a string.
pub fn redact_secrets(text: &str) -> Cow<'_, str> {
    let mut out = Cow::Borrowed(text);
    for (pattern, replace) in RULES.iter() {
        if let Cow::Owned(next) = pattern.replace_all(&out, replace) {
            out = Cow::Owned(next);
        }
    }
    out
}

const MAX_DEPTH: usize = 16;

/// Masks the strings found anywhere inside a JSON value; `Cow::Borrowed` when
/// Bun returns the same reference.
pub fn redact_deep(value: &Value) -> Cow<'_, Value> {
    deep(value, 0)
}

fn deep(value: &Value, depth: usize) -> Cow<'_, Value> {
    match value {
        Value::String(s) => match redact_secrets(s) {
            // A rule that rewrites a text into itself leaves it the same string.
            out if out == s.as_str() => Cow::Borrowed(value),
            out => Cow::Owned(out.into_owned().into()),
        },
        _ if depth >= MAX_DEPTH => Cow::Borrowed(value),
        Value::Array(items) => {
            let out: Vec<_> = items.iter().map(|v| deep(v, depth + 1)).collect();
            if out.iter().all(|c| matches!(c, Cow::Borrowed(_))) {
                Cow::Borrowed(value)
            } else {
                Cow::Owned(out.into_iter().map(Cow::into_owned).collect())
            }
        }
        Value::Object(map) => {
            let mut next = None;
            for (k, v) in map {
                if let Cow::Owned(masked) = deep(v, depth + 1) {
                    let next = next.get_or_insert_with(|| map.clone());
                    next.insert(k.clone(), masked);
                }
            }
            next.map_or(Cow::Borrowed(value), |map| Cow::Owned(Value::Object(map)))
        }
        _ => Cow::Borrowed(value),
    }
}
