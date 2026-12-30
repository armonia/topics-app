//! The reading half of `shared/agent-identity.ts` (name and job from
//! `IDENTITY.md`, in either of its two formats).

use regex::{Regex, RegexBuilder};

use crate::jsx;

/// `[\s]` of JavaScript, for a regex.
pub(crate) use topics_server_js::SPACE_CLASS as JS_SPACE;

/// CRLF mode: as in JavaScript, `^`, `$` and `.` treat `\r` as a line terminator.
fn field(label: &str) -> Option<Regex> {
    let s = JS_SPACE;
    RegexBuilder::new(&format!(r"^({s}*[-*]?{s}*\*\*{label}:\*\*[ \t]*)([^\r\n\u{{2028}}\u{{2029}}]*)$"))
        .multi_line(true)
        .crlf(true)
        .build()
        .ok()
}

fn value<'t>(label: &str, text: &'t str) -> Option<&'t str> {
    field(label)?.captures(text)?.get(2).map(|m| m.as_str())
}

/// `(name, job)`.
pub(crate) fn parse(text: &str) -> (String, String) {
    if let Some(name) = value("Name", text) {
        let note = RegexBuilder::new(&format!(r"{s}*\(id{s}[^)]*\){s}*\z", s = JS_SPACE)).case_insensitive(true).build();
        let name = match note {
            Ok(re) => jsx::trim(&re.replace(name, "")).to_string(),
            Err(_) => jsx::trim(name).to_string(),
        };
        let job = ["Creature", "Role", "Job"].iter().find_map(|label| value(label, text)).map(|v| jsx::trim(v).to_string());
        return (name, job.unwrap_or_default());
    }
    let lines: Vec<&str> = text.split('\n').map(jsx::trim).collect();
    let Some(heading) = lines.iter().position(|l| l.starts_with("# ")) else { return Default::default() };
    let name = jsx::trim(&lines[heading][2..]).to_string();
    let job = lines[heading + 1..].iter().find(|l| !l.is_empty()).filter(|l| !l.starts_with('#'));
    (name, job.map(|l| l.to_string()).unwrap_or_default())
}
