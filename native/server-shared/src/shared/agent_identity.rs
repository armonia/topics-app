//! `shared/agent-identity.ts`: an agent's name and job in its `IDENTITY.md`,
//! in either of the two formats; a write keeps every other byte.

use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::shared::types::{js_trim, JS_SPACE};

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct AgentIdentity {
    pub name: String,
    pub job: String,
}

/// `Partial<AgentIdentity>`.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
pub struct AgentIdentityChange {
    pub name: Option<String>,
    pub job: Option<String>,
}

const NAME_LABEL: &str = "Name";
const JOB_LABELS: [&str; 3] = ["Creature", "Role", "Job"];

/// `^(\s*[-*]?\s*\*\*Label:\*\*[ \t]*)(.*)$` with the `m` flag: JavaScript also
/// breaks a line at `\r`, U+2028 and U+2029, so the anchors are written out.
/// Group 1 is the lead, group 2 the value.
fn field_line(label: &str) -> Regex {
    let space = JS_SPACE;
    let pattern = format!(r"(?:\A|[\n\r\x{{2028}}\x{{2029}}])({space}*[-*]?{space}*\*\*{label}:\*\*[ \t]*)([^\n\r\x{{2028}}\x{{2029}}]*)");
    Regex::new(&pattern).expect("a constant pattern")
}

static NAME_LINE: LazyLock<Regex> = LazyLock::new(|| field_line(NAME_LABEL));
static JOB_LINES: LazyLock<[Regex; 3]> = LazyLock::new(|| JOB_LABELS.map(field_line));
static ID_NOTE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!(r"{JS_SPACE}*\((?i-u:id){JS_SPACE}[^)]*\){JS_SPACE}*\z")).expect("a constant pattern"));

/// `Visione (id `gtm`)` -> `Visione`.
fn clean_name(value: &str) -> &str {
    js_trim(match ID_NOTE.find(value) {
        Some(note) => &value[..note.start()],
        None => value,
    })
}

fn value_of<'t>(re: &Regex, text: &'t str) -> Option<&'t str> {
    re.captures(text).and_then(|c| c.get(2)).map(|m| m.as_str())
}

/// The heading line and the job line under it.
fn heading_lines(lines: &[&str]) -> (Option<usize>, Option<usize>) {
    let Some(heading) = lines.iter().position(|l| js_trim(l).starts_with("# ")) else { return (None, None) };
    for (i, line) in lines.iter().enumerate().skip(heading + 1) {
        let line = js_trim(line);
        if line.is_empty() {
            continue;
        }
        return (Some(heading), (!line.starts_with('#')).then_some(i));
    }
    (Some(heading), None)
}

pub fn parse_identity(text: &str) -> AgentIdentity {
    if NAME_LINE.is_match(text) {
        let name = clean_name(value_of(&NAME_LINE, text).unwrap_or("")).to_string();
        let job = JOB_LINES.iter().find_map(|re| value_of(re, text)).map_or("", js_trim).to_string();
        return AgentIdentity { name, job };
    }
    let lines: Vec<&str> = text.split('\n').collect();
    let (heading, job) = heading_lines(&lines);
    AgentIdentity {
        // `trim().slice(2)`: the line starts with "# ".
        name: heading.map_or("", |h| js_trim(&js_trim(lines[h])[2..])).to_string(),
        job: job.map_or("", |j| js_trim(lines[j])).to_string(),
    }
}

/// `text.replace(re, (_m, lead) => lead + value)`: the first match only.
fn replace_value(re: &Regex, text: &str, value: &str) -> String {
    match re.captures(text).and_then(|c| c.get(2)) {
        Some(old) => format!("{}{value}{}", &text[..old.start()], &text[old.end()..]),
        None => text.to_string(),
    }
}

/// The same text with the name and/or the job replaced, in the format it
/// already uses. An empty text becomes `# name\njob\n`.
pub fn write_identity(text: &str, change: &AgentIdentityChange) -> String {
    if NAME_LINE.is_match(text) {
        let mut out = text.to_string();
        if let Some(name) = &change.name {
            let current = value_of(&NAME_LINE, &out).unwrap_or("");
            // `current.slice(cleanName(current).length)`: by length, as Bun does,
            // even when the clean name is not a prefix of the value.
            let skip = clean_name(current).encode_utf16().count();
            let note: Vec<u16> = current.encode_utf16().skip(skip).collect();
            let value = format!("{name}{}", String::from_utf16_lossy(&note));
            out = replace_value(&NAME_LINE, &out, &value);
        }
        if let Some(job) = &change.job {
            match JOB_LINES.iter().find(|re| re.is_match(&out)) {
                Some(re) => out = replace_value(re, &out, job),
                None => {
                    if let Some(line) = NAME_LINE.captures(&out).and_then(|c| c.get(2)) {
                        let at = line.end();
                        out.insert_str(at, &format!("\n- **{}:** {job}", JOB_LABELS[0]));
                    }
                }
            }
        }
        return out;
    }
    let name = change.name.as_deref().unwrap_or("");
    let job_text = change.job.as_deref().unwrap_or("");
    if js_trim(text).is_empty() {
        return format!("# {name}\n{job_text}\n");
    }
    let mut lines: Vec<String> = text.split('\n').map(str::to_string).collect();
    let (heading, job) = heading_lines(&text.split('\n').collect::<Vec<_>>());
    let Some(heading) = heading else { return format!("# {name}\n{job_text}\n\n{text}") };
    if let Some(name) = &change.name {
        lines[heading] = format!("# {name}");
    }
    if let Some(value) = &change.job {
        match job {
            Some(at) => lines[at] = value.clone(),
            None => lines.insert(heading + 1, value.clone()),
        }
    }
    lines.join("\n")
}
