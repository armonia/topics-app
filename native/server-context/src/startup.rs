//! `server/context/startup.ts`: what a Claude Code session read before its first
//! word, layer by layer, from its transcript.

use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::SystemTime;

use regex::Regex;
use serde_json::{json, Map, Value};

use crate::js;

pub const RECORDED_SINCE: &str = "2.1.334";

const GROUPS: [&str; 8] = ["harness", "tools", "instructions", "memory", "listings", "style", "hooks", "prompt"];
/// Characters per token by kind of text.
const INSTRUCTIONS: f64 = 2.15;
const DEFERRED: f64 = 2.05;
const LISTING: f64 = 2.75;
const TOOLS: f64 = 2.9;
const PROSE: f64 = 3.1;
const HOOKS: f64 = 2.6;

fn text_of(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}

fn list(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}

fn strings(v: &Value) -> Vec<&str> {
    list(v).iter().filter_map(Value::as_str).collect()
}

fn compiled(cell: &'static OnceLock<Option<Regex>>, pattern: &str) -> Option<&'static Regex> {
    cell.get_or_init(|| Regex::new(pattern).ok()).as_ref()
}

/// The lines the measure needs, up to the first `assistant` one: the file can be large.
pub fn read_lines(path: &Path) -> std::io::Result<Vec<Value>> {
    let mut reader = BufReader::with_capacity(256 * 1024, File::open(path)?);
    let mut lines = Vec::new();
    let mut bytes = Vec::new();
    loop {
        bytes.clear();
        if reader.read_until(b'\n', &mut bytes)? == 0 {
            return Ok(lines);
        }
        let Ok(line) = serde_json::from_str::<Value>(&String::from_utf8_lossy(&bytes)) else {
            continue;
        };
        let kind = text_of(&line["type"]);
        if !matches!(
            kind,
            "api-request-shape" | "api-request-blob" | "api-request" | "attachment" | "assistant"
        ) {
            continue;
        }
        let done = kind == "assistant";
        lines.push(line);
        if done {
            return Ok(lines);
        }
    }
}

/// `mcp__<server>__<tool>` gives `<server>`.
pub(crate) fn mcp_server(tool: &str) -> Option<&str> {
    let rest = tool.strip_prefix("mcp__")?;
    // Lazy, and at least one character before the separator.
    let first = rest.chars().next()?.len_utf8();
    let at = rest[first..].find("__")? + first;
    Some(&rest[..at])
}

fn basename(path: &str) -> &str {
    let path = path.trim_end_matches('/');
    path.rsplit('/').next().unwrap_or(path)
}

/// The first program a hook command runs, never the whole command.
pub fn hook_label(command: &str) -> String {
    static SEGMENT: OnceLock<Option<Regex>> = OnceLock::new();
    static WORD: OnceLock<Option<Regex>> = OnceLock::new();
    static INTERPRETER: OnceLock<Option<Regex>> = OnceLock::new();
    static INLINE: OnceLock<Option<Regex>> = OnceLock::new();
    static PROGRAM: OnceLock<Option<Regex>> = OnceLock::new();
    static ASSIGNMENT: OnceLock<Option<Regex>> = OnceLock::new();
    let (Some(segment), Some(word_re), Some(interpreters), Some(inline), Some(program), Some(assignment)) = (
        compiled(&SEGMENT, r"&&|\|\||[;|]"),
        compiled(&WORD, r#""[^"]*"|'[^']*'|\S+"#),
        compiled(
            &INTERPRETER,
            r"^(python[0-9.]*|node|bun|deno|ruby|perl|bash|sh|zsh|fish|npx|bunx|uv|uvx|tsx|ts-node)$",
        ),
        compiled(&INLINE, r"^(-[A-Za-z]*[ceEp][A-Za-z]*|--eval|--print|--command)$"),
        compiled(&PROGRAM, r"^[0-9A-Za-z_@+-][0-9A-Za-z_.@+-]{0,63}$"),
        compiled(&ASSIGNMENT, r"^[0-9A-Za-z_]+="),
    ) else {
        return "hook".into();
    };
    for part in segment.split(command) {
        let words: Vec<&str> = word_re
            .find_iter(part)
            .map(|m| {
                let w = m.as_str();
                let quoted = w.len() >= 2 && (w.starts_with('"') && w.ends_with('"') || w.starts_with('\'') && w.ends_with('\''));
                if quoted {
                    &w[1..w.len() - 1]
                } else {
                    w
                }
            })
            .collect();
        if words
            .first()
            .is_none_or(|w| matches!(*w, "[" | "[[" | "test" | "true" | "false" | ":"))
        {
            continue;
        }
        let mut interpreter = "";
        for word in words {
            if assignment.is_match(word) || matches!(word, "env" | "exec" | "nohup" | "command" | "time" | "sudo") {
                continue;
            }
            let name = basename(word);
            if interpreter.is_empty() && interpreters.is_match(name) {
                interpreter = name;
                continue;
            }
            if !interpreter.is_empty() {
                if inline.is_match(word) || word == "eval" {
                    return interpreter.into();
                }
                if word.starts_with('-') || word == "run" {
                    continue;
                }
            }
            let fallback = if interpreter.is_empty() { "hook" } else { interpreter };
            return if program.is_match(name) { name.into() } else { fallback.into() };
        }
        if !interpreter.is_empty() {
            return interpreter.into();
        }
    }
    "hook".into()
}

/// The text a hook put into the context.
fn hook_text(stdout: &str, event: &str) -> String {
    let trimmed = js::trim(stdout);
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.starts_with('{') {
        if let Ok(answer) = serde_json::from_str::<Value>(trimmed) {
            return text_of(&answer["hookSpecificOutput"]["additionalContext"]).to_string();
        }
    }
    if event == "SessionStart" {
        trimmed.to_string()
    } else {
        String::new()
    }
}

struct Piece {
    id: String,
    group: &'static str,
    kind: &'static str,
    label: String,
    ratio: f64,
    chars: usize,
    /// What this layer put into the messages, taken out before the remainder is split.
    texts: Vec<String>,
    path: Option<String>,
    deny: Option<String>,
    items: Vec<(String, usize)>,
}

impl Piece {
    fn new(id: impl Into<String>, group: &'static str, kind: &'static str, label: impl Into<String>, ratio: f64) -> Self {
        Piece {
            id: id.into(),
            group,
            kind,
            label: label.into(),
            ratio,
            chars: 0,
            texts: Vec::new(),
            path: None,
            deny: None,
            items: Vec::new(),
        }
    }
    fn text(mut self, text: &str) -> Self {
        self.chars = js::len(text);
        self.texts = if text.is_empty() { Vec::new() } else { vec![text.to_string()] };
        self
    }
}

#[derive(Default)]
struct Pieces {
    all: Vec<Piece>,
    at: HashMap<String, usize>,
}

impl Pieces {
    fn add(&mut self, piece: Piece) {
        if piece.chars == 0 {
            return;
        }
        match self.at.get(&piece.id) {
            Some(&i) => {
                let previous = &mut self.all[i];
                previous.chars += piece.chars;
                previous.texts.extend(piece.texts);
                previous.items.extend(piece.items);
            }
            None => {
                self.at.insert(piece.id.clone(), self.all.len());
                self.all.push(piece);
            }
        }
    }
}

fn tool_pieces(pieces: &mut Pieces, tools: &[Value]) {
    for tool in tools {
        let name = text_of(&tool["name"]);
        if name.is_empty() || name == "DeferredToolPlaceholder" || tool["defer_loading"] == json!(true) {
            continue;
        }
        let or = |key: &str, default: Value| if tool[key].is_null() { default } else { tool[key].clone() };
        let chars = js::len(
            &json!({ "name": name, "description": or("description", json!("")), "input_schema": or("input_schema", json!({})) })
                .to_string(),
        );
        let mut piece = match mcp_server(name) {
            Some(server) => {
                let mut piece = Piece::new(format!("tools:{server}"), "tools", "tool-server", server, TOOLS);
                piece.deny = Some(format!("mcp__{server}"));
                piece
            }
            None => Piece::new("tools:builtin", "tools", "builtin-tools", "builtin", TOOLS),
        };
        piece.chars = chars;
        piece.items = vec![(name.to_string(), chars)];
        pieces.add(piece);
    }
}

/// One item per `- name: description` line of the skill listing.
fn skill_items(content: &str) -> Vec<(String, usize)> {
    static LINE: OnceLock<Option<Regex>> = OnceLock::new();
    let Some(line_re) = compiled(&LINE, r"^- (\S+?)(?::\s|:$| \()") else {
        return Vec::new();
    };
    content
        .split('\n')
        .filter_map(|line| Some((line_re.captures(line)?[1].to_string(), js::len(line) + 1)))
        .collect()
}

const OPAQUE: &str = r"(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";

/// A name a person can read for a server registered under an opaque id.
fn readable_name(server: &str, block: &str) -> Option<String> {
    static ID: OnceLock<Option<Regex>> = OnceLock::new();
    if !compiled(&ID, OPAQUE)?.is_match(server) {
        return None;
    }
    let first = block.split('\n').map(js::trim).find(|l| !l.is_empty() && !l.starts_with('#'))?;
    let name = first.split([':', '.']).next().unwrap_or("").replace(['*', '_', '`'], "");
    let name = js::trim(&name);
    (2..=40).contains(&js::len(name)).then(|| name.to_string())
}

fn attachment_pieces(pieces: &mut Pieces, attachments: &[&Value], names: &mut Map<String, Value>) {
    let hook_texts: Vec<(String, String)> = attachments
        .iter()
        .filter(|a| a["type"] == "hook_success")
        .filter_map(|a| {
            let text = hook_text(text_of(&a["stdout"]), text_of(&a["hookEvent"]));
            (!text.is_empty()).then(|| (hook_label(text_of(&a["command"])), text))
        })
        .collect();
    let mut counted: Vec<String> = Vec::new();
    let file_label = |path: &str| {
        let parent = Path::new(path)
            .parent()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();
        let parent = if parent.is_empty() { "." } else { basename(&parent) };
        format!("{parent}/{}", basename(path))
    };

    for a in attachments {
        match text_of(&a["type"]) {
            "instructions" => {
                for file in list(&a["files"]) {
                    let path = text_of(&file["path"]);
                    let text = text_of(&file["content"]);
                    let mut piece = if file["type"] == "AutoMem" {
                        Piece::new(format!("memory:{path}"), "memory", "memory-index", file_label(path), INSTRUCTIONS)
                    } else {
                        Piece::new(
                            format!("instructions:{path}"),
                            "instructions",
                            "instruction-file",
                            file_label(path),
                            INSTRUCTIONS,
                        )
                    };
                    piece.path = Some(path.to_string());
                    pieces.add(piece.text(text));
                }
            }
            "skill_listing" => {
                let text = text_of(&a["content"]);
                let mut piece = Piece::new("listings:skills", "listings", "skills", "skills", LISTING).text(text);
                piece.items = skill_items(text);
                pieces.add(piece);
            }
            "deferred_tools_delta" => {
                let mut lines = strings(&a["addedLines"]);
                if lines.is_empty() {
                    lines = strings(&a["addedNames"]);
                }
                pieces.add(Piece::new("listings:deferred", "listings", "deferred-tools", "deferred", DEFERRED).text(&lines.join("\n")));
            }
            "agent_listing_delta" => {
                pieces.add(
                    Piece::new("listings:agents", "listings", "agents", "agents", LISTING).text(&strings(&a["addedLines"]).join("\n")),
                );
            }
            "mcp_instructions_delta" => {
                let servers = strings(&a["addedNames"]);
                for (i, text) in strings(&a["addedBlocks"]).into_iter().enumerate() {
                    let server = servers.get(i).map_or_else(|| format!("server-{}", i + 1), |s| s.to_string());
                    pieces.add(Piece::new(format!("listings:mcp:{server}"), "listings", "mcp-instructions", &server, PROSE).text(text));
                    if let Some(name) = readable_name(&server, text) {
                        names.insert(server, json!(name));
                    }
                }
            }
            "output_style_instructions" => {
                let name = text_of(&a["style"]["name"]);
                let name = if name.is_empty() { "style" } else { name };
                pieces.add(Piece::new(format!("style:{name}"), "style", "style", name, PROSE).text(text_of(&a["style"]["prompt"])));
            }
            "hook_success" if a["hookEvent"] == "SessionStart" => {
                let text = hook_text(text_of(&a["stdout"]), "SessionStart");
                if text.is_empty() {
                    continue;
                }
                let label = hook_label(text_of(&a["command"]));
                counted.push(js::trim(&text).to_string());
                pieces.add(Piece::new(format!("hooks:{label}"), "hooks", "hook", label, HOOKS).text(&text));
            }
            _ => {}
        }
    }

    // Context a hook added that no record above already counted.
    for a in attachments {
        if a["type"] != "hook_additional_context" {
            continue;
        }
        for text in strings(&a["content"]) {
            let key = js::trim(text);
            if key.is_empty() || counted.iter().any(|c| c == key) {
                continue;
            }
            counted.push(key.to_string());
            let label = hook_texts
                .iter()
                .find(|h| js::trim(&h.1) == key)
                .map(|h| h.0.clone())
                .unwrap_or_else(|| {
                    let name = text_of(&a["hookName"]);
                    if name.is_empty() { "hook" } else { name }.to_string()
                });
            pieces.add(Piece::new(format!("hooks:{label}"), "hooks", "hook", label, HOOKS).text(text));
        }
    }
}

fn block_text(block: &Value) -> String {
    if let Some(text) = block.as_str() {
        return text.to_string();
    }
    match text_of(&block["type"]) {
        "text" => text_of(&block["text"]).to_string(),
        "tool_use" if block["input"].is_null() => "{}".to_string(),
        "tool_use" => block["input"].to_string(),
        "tool_result" => match block["content"].as_str() {
            Some(text) => text.to_string(),
            None => list(&block["content"]).iter().map(block_text).collect::<Vec<_>>().join("\n"),
        },
        _ => String::new(),
    }
}

/// Shorter texts are not taken out: a few characters can match inside a tag.
const MIN_REMOVED_CHARS: usize = 16;

/// What the messages carry beyond the attributed layers: (harness, prompt).
fn remainder(messages: &[&Value], attributed: &[&String]) -> (usize, usize) {
    static REMINDER: OnceLock<Option<Regex>> = OnceLock::new();
    let mut blocks: Vec<(bool, Vec<String>)> = messages
        .iter()
        .map(|m| {
            let texts = match m["content"].as_str() {
                Some(text) => vec![text.to_string()],
                None => list(&m["content"]).iter().map(block_text).collect(),
            };
            (matches!(text_of(&m["role"]), "user" | "assistant"), texts)
        })
        .collect();
    let mut removable: Vec<&&String> = attributed.iter().filter(|t| js::len(t) >= MIN_REMOVED_CHARS).collect();
    removable.sort_by_key(|t| std::cmp::Reverse(js::len(t)));
    for text in removable {
        if let Some(found) = blocks.iter_mut().flat_map(|b| b.1.iter_mut()).find(|t| t.contains(text.as_str())) {
            *found = found.replacen(text.as_str(), "", 1);
        }
    }
    let (mut harness, mut prompt) = (0, 0);
    let reminder = compiled(&REMINDER, r"<system-reminder>(?s:.)*?(?:</system-reminder>|\z)");
    for (conversation, texts) in &blocks {
        for text in texts {
            if !conversation {
                harness += js::len(text);
                continue;
            }
            let inside: usize = reminder.map_or(0, |r| r.find_iter(text).map(|m| js::len(m.as_str())).sum());
            harness += inside;
            prompt += js::len(text) - inside;
        }
    }
    (harness, prompt)
}

/// One factor so the layers add up to `total`; what rounding leaves goes to the biggest.
pub(crate) fn scale(estimates: &[f64], total: f64) -> Vec<f64> {
    let sum: f64 = estimates.iter().sum();
    if estimates.is_empty() || sum <= 0.0 {
        return vec![0.0; estimates.len()];
    }
    let mut out: Vec<f64> = estimates.iter().map(|e| js::round(e * total / sum)).collect();
    let mut biggest = 0;
    for i in 1..out.len() {
        if out[i] > out[biggest] {
            biggest = i;
        }
    }
    out[biggest] += total - out.iter().sum::<f64>();
    out
}

#[derive(Clone)]
pub struct Startup {
    pub body: Value,
}

/// The startup of one session from its lines; `None` when no request was recorded.
pub fn measure(lines: &[Value], session: &str) -> Option<Startup> {
    let answer = lines.iter().find(|l| l["type"] == "assistant");
    let requests: Vec<&Value> = lines.iter().filter(|l| l["type"] == "api-request").collect();
    let referred = answer.map(|a| &a["requestRef"]);
    let request = requests
        .iter()
        .find(|r| !text_of(&r["id"]).is_empty() && Some(&r["id"]) == referred)
        .or(requests.first())
        .copied();
    let shapes: Vec<&Value> = lines.iter().filter(|l| l["type"] == "api-request-shape").collect();
    let hash = request.map(|r| &r["shapeHash"]);
    let shape_line = shapes
        .iter()
        .find(|s| !text_of(&s["shapeHash"]).is_empty() && Some(&s["shapeHash"]) == hash)
        .or(shapes.first())
        .copied()?;
    let shape = &shape_line["shape"];

    let mut blob_order: Vec<&str> = Vec::new();
    let mut blobs: HashMap<&str, &Value> = HashMap::new();
    for line in lines {
        if line["type"] == "api-request-blob" && line["message"].is_object() {
            let hash = text_of(&line["hash"]);
            if blobs.insert(hash, &line["message"]).is_none() {
                blob_order.push(hash);
            }
        }
    }
    let null = Value::Null;
    let mut tail = strings(request.map_or(&null, |r| &r["tail"]));
    if tail.is_empty() {
        tail = blob_order;
    }
    let messages: Vec<&Value> = tail.iter().filter_map(|h| blobs.get(h).copied()).collect();
    let attachments: Vec<&Value> = lines
        .iter()
        .filter(|l| l["type"] == "attachment")
        .map(|l| &l["attachment"])
        .filter(|a| a.is_object())
        .collect();

    let mut pieces = Pieces::default();
    tool_pieces(&mut pieces, list(&shape["tools"]));
    let mut names = Map::new();
    attachment_pieces(&mut pieces, &attachments, &mut names);

    let mut system: usize = list(&shape["system"]).iter().map(|b| js::len(text_of(&b["text"]))).sum();
    if system == 0 {
        // An empty shape: the recorded prompt sections are the next best count.
        static MARKER: OnceLock<Option<Regex>> = OnceLock::new();
        let marker = compiled(&MARKER, r"^__[0-9A-Za-z_]+__$");
        let snapshot = attachments.iter().find(|a| a["type"] == "prompt_snapshot");
        system = strings(snapshot.map_or(&null, |s| &s["systemPrompt"]))
            .into_iter()
            .filter(|s| !marker.is_some_and(|m| m.is_match(s)))
            .map(js::len)
            .sum();
    }
    let attributed: Vec<&String> = pieces.all.iter().flat_map(|p| &p.texts).collect();
    let (harness, prompt) = remainder(&messages, &attributed);
    let mut piece = Piece::new("harness", "harness", "harness", "harness", PROSE);
    piece.chars = system + harness;
    pieces.add(piece);
    let mut piece = Piece::new("prompt", "prompt", "prompt", "prompt", PROSE);
    piece.chars = prompt;
    pieces.add(piece);

    let estimates: Vec<f64> = pieces.all.iter().map(|p| p.chars as f64 / p.ratio).collect();
    let exact = answer.map(|a| &a["message"]["usage"]).filter(|u| u.is_object()).map(|u| {
        ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"]
            .iter()
            .filter_map(|k| u[k].as_f64())
            .sum::<f64>()
    });
    let exact = exact.filter(|t| *t > 0.0);
    let tokens = match exact {
        Some(total) => scale(&estimates, total),
        None => estimates.iter().map(|e| js::round(*e)).collect(),
    };

    let mut layers: Vec<(usize, f64, Value)> = pieces
        .all
        .iter()
        .zip(&tokens)
        .map(|(p, &t)| {
            let named = matches!(p.kind, "tool-server" | "mcp-instructions")
                .then(|| names.get(&p.label))
                .flatten();
            let label = named.cloned().unwrap_or_else(|| json!(p.label));
            let mut layer = json!({ "id": p.id, "group": p.group, "kind": p.kind, "label": label, "chars": p.chars, "tokens": js::num(t) });
            if let Some(path) = p.path.as_deref().filter(|s| !s.is_empty()) {
                layer["path"] = json!(path);
            }
            if let Some(deny) = &p.deny {
                layer["deny"] = json!(deny);
            }
            if !p.items.is_empty() {
                let mut items: Vec<(&String, f64)> = p
                    .items
                    .iter()
                    .map(|(name, chars)| (name, js::round(t * *chars as f64 / p.chars as f64)))
                    .collect();
                items.sort_by(|a, b| b.1.total_cmp(&a.1));
                layer["items"] = items
                    .into_iter()
                    .map(|(name, t)| json!({ "name": name, "tokens": js::num(t) }))
                    .collect();
            }
            (GROUPS.iter().position(|g| *g == p.group).unwrap_or(0), t, layer)
        })
        .collect();
    layers.sort_by(|a, b| a.0.cmp(&b.0).then(b.1.total_cmp(&a.1)));

    let first_with = |key: &str| lines.iter().map(|l| text_of(&l[key])).find(|v| !v.is_empty());
    let either = |a: Option<&str>, b: &str| {
        a.filter(|v| !v.is_empty())
            .or(Some(b).filter(|v| !v.is_empty()))
            .map(str::to_string)
    };
    let session = either(Some(session), text_of(&shape_line["sessionId"]))
        .or_else(|| first_with("sessionId").map(str::to_string))
        .unwrap_or_default();
    let mut body = json!({
        "harness": "claude-code",
        "session": session,
        "at": either(request.map(|r| text_of(&r["timestamp"])), text_of(&shape_line["timestamp"])),
        "cwd": first_with("cwd"),
        "version": either(request.map(|r| text_of(&r["version"])), text_of(&shape_line["version"])),
        "model": request.and_then(|r| r["params"]["model"].as_str()).filter(|m| !m.is_empty()),
        "total": js::num(exact.unwrap_or_else(|| tokens.iter().sum())),
        "estimated": exact.is_none(),
        "layers": layers.into_iter().map(|l| l.2).collect::<Vec<_>>(),
    });
    if !names.is_empty() {
        body["serverNames"] = Value::Object(names);
    }
    Some(Startup { body })
}

pub struct Transcript {
    pub path: PathBuf,
    pub session: String,
    pub modified: SystemTime,
}

/// Every session transcript under the projects folder, newest first.
pub fn transcripts(projects: &Path) -> Vec<Transcript> {
    let mut out = Vec::new();
    for dir in std::fs::read_dir(projects).into_iter().flatten().filter_map(Result::ok) {
        for entry in std::fs::read_dir(dir.path()).into_iter().flatten().filter_map(Result::ok) {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some(session) = name.strip_suffix(".jsonl") else { continue };
            let path = entry.path();
            // `metadata` of the path follows a link, as `statSync` does.
            let Ok(stat) = std::fs::metadata(&path) else { continue };
            let Ok(modified) = stat.modified() else { continue };
            if stat.is_file() {
                out.push(Transcript {
                    session: session.to_string(),
                    path,
                    modified,
                });
            }
        }
    }
    out.sort_by_key(|t| std::cmp::Reverse(t.modified));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hooks_are_named_by_their_program() {
        assert_eq!(hook_label(r#"[ -n "$X" ] || tool --flag"#), "tool");
        assert_eq!(hook_label("python3 /opt/hooks/hook.py"), "hook.py");
        assert_eq!(hook_label("node -e \"console.log(1)\""), "node");
        assert_eq!(hook_label("FOO=1 env /usr/bin/thing start"), "thing");
    }

    #[test]
    fn layers_add_up_to_the_exact_count() {
        assert_eq!(scale(&[1.0, 1.0, 1.0], 10.0).iter().sum::<f64>(), 10.0);
        assert_eq!(mcp_server("mcp__a_b__do"), Some("a_b"));
        assert_eq!(mcp_server("Bash"), None);
    }
}
