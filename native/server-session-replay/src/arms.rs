//! The four ways a session starts: a chat of a topic, a chat a channel drives, a
//! card of the board, and Claude Code with nothing around it.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::model::{FakeModel, FILLER_FILE};
use crate::recording::{filler, Recording, Round};
use crate::server::{Scratch, Server};

/// The model every arm asks for: the four are compared on the same one.
const MODEL: &str = "claude-sonnet-5-5";
/// How long a card may take from the queue to the end of its recording.
const CARD_WAIT: Duration = Duration::from_secs(120);

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Arm {
    Chat,
    Channel,
    Card,
    ClaudeCode,
}

pub const ARMS: [Arm; 4] = [Arm::Card, Arm::Chat, Arm::Channel, Arm::ClaudeCode];

impl Arm {
    pub fn name(self) -> &'static str {
        match self {
            Arm::Chat => "chat",
            Arm::Channel => "channel",
            Arm::Card => "card",
            Arm::ClaudeCode => "claude-code",
        }
    }

    pub fn named(name: &str) -> Option<Self> {
        ARMS.into_iter().find(|arm| arm.name() == name)
    }

    /// The recording it plays. Claude Code plays the chat's: same words, same tools.
    pub fn recording(self) -> &'static str {
        match self {
            Arm::ClaudeCode => "chat",
            other => other.name(),
        }
    }

    /// Whether the `claude` program has to be on this machine: one arm is it, and the
    /// board does not start a card without it, though Topics' own engine runs the card.
    pub fn needs_claude(self) -> bool {
        matches!(self, Arm::Card | Arm::ClaudeCode)
    }
}

/// What one arm sent, and how long it took outside the model.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Outcome {
    pub requests: usize,
    /// The first request: tools, system prompt, messages.
    pub first: [usize; 3],
    pub input: usize,
    /// What the cache did not have.
    pub uncached: usize,
    /// Where a request stopped matching the one before, as "request N: place".
    pub breaks: Vec<String>,
    /// Tokens of the requests that are not the conversation, a title for one.
    pub aside: usize,
    /// From the message (or the card in the queue) to the first request.
    pub start_ms: f64,
    /// From an answer of the model to the next request, tools included: the median.
    pub between_ms: f64,
}

impl Outcome {
    pub fn first_total(&self) -> usize {
        self.first.iter().sum()
    }

    pub fn hit_pct(&self) -> f64 {
        if self.input == 0 { 0.0 } else { 100.0 * (self.input - self.uncached) as f64 / self.input as f64 }
    }

    pub fn to_json(&self) -> Value {
        let ms = |v: f64| (v * 10.0).round() / 10.0;
        json!({
            "requests": self.requests,
            "first_request": { "total": self.first_total(), "tools": self.first[0], "system": self.first[1], "messages": self.first[2] },
            "input_tokens": self.input,
            "uncached_tokens": self.uncached,
            "cache_hit_pct": ms(self.hit_pct()),
            "prefix_breaks": self.breaks,
            "aside_tokens": self.aside,
            "start_ms": ms(self.start_ms),
            "between_ms": ms(self.between_ms),
        })
    }
}

pub struct Programs {
    pub server: PathBuf,
    pub checkout: PathBuf,
    pub claude: Option<PathBuf>,
}

fn run(command: &mut Command) -> Result<(), String> {
    let out = command.output().map_err(|e| format!("{command:?}: {e}"))?;
    if out.status.success() { Ok(()) } else { Err(format!("{command:?}: {}", String::from_utf8_lossy(&out.stderr))) }
}

/// A repository of one commit, with the file the tools read.
fn project(root: &Path) -> Result<PathBuf, String> {
    let dir = root.join("project");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    std::fs::write(dir.join(FILLER_FILE), filler(400_000)).map_err(|e| e.to_string())?;
    std::fs::write(dir.join("README.md"), "# Project\n").map_err(|e| e.to_string())?;
    let git = |args: &[&str]| run(Command::new("git").args(["-c", "user.name=replay", "-c", "user.email=replay@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"]).args(args).current_dir(&dir));
    git(&["init", "-q", "-b", "main"])?;
    git(&["add", "."])?;
    git(&["commit", "-qm", "Start"])?;
    Ok(dir)
}

pub fn play(arm: Arm, recording: &Recording, programs: &Programs) -> Result<Outcome, String> {
    let rounds: Vec<Round> = recording.turns.iter().flat_map(|t| t.rounds.clone()).collect();
    let model = FakeModel::start(rounds).map_err(|e| e.to_string())?;
    let scratch = Scratch::new(arm.name())?;
    let project = project(&scratch.root)?;
    if let Some(claude) = &programs.claude {
        #[cfg(unix)]
        std::os::unix::fs::symlink(claude, scratch.root.join("home/.local/bin/claude")).map_err(|e| e.to_string())?;
        #[cfg(not(unix))]
        let _ = claude;
    }
    let mut sent = Vec::new();
    match arm {
        Arm::ClaudeCode => bare(recording, &scratch, &project, &model, programs, &mut sent)?,
        _ => {
            let server = Server::start(&programs.server, &programs.checkout, scratch, &model.url)?;
            let played = if arm == Arm::Card { card(recording, &server, &project, &model, &mut sent) } else { chat(arm, recording, &server, &project, &mut sent) };
            played.map_err(|e| format!("{e}\n{}", server.log_tail()))?;
            if !model.finished() {
                return Err(format!("the recording was not played to its end: {} requests\n{}", model.heard().asked.len(), server.log_tail()));
            }
        }
    }
    outcome(&model, &sent)
}

fn chat(arm: Arm, recording: &Recording, server: &Server, project: &Path, sent: &mut Vec<Instant>) -> Result<(), String> {
    let mut topic = json!({ "name": "Replay", "provider": "topics", "model": MODEL, "projectPath": project });
    if arm == Arm::Channel {
        topic["systemPrompt"] = json!(filler(recording.system));
        // As `services/channels` makes its chats.
        topic["disabledContextSources"] = json!(["user:CLAUDE.md", "template:AGENTS.md", "synthetic:topic-switch-directory", "synthetic:goal-hint"]);
    }
    let topic = server.json("POST", "/api/topics", topic)?;
    let session = topic["sessionKey"].as_str().ok_or_else(|| format!("no chat: {topic}"))?.to_string();
    for (n, turn) in recording.turns.iter().enumerate() {
        let mut body = json!({ "sessionKey": session, "messages": [{ "role": "user", "content": filler(turn.person) }] });
        if arm == Arm::Channel {
            body["dispatched"] = json!(true);
            body["clientMessageId"] = json!(format!("replay-{n}"));
            body["sender"] = json!({ "channel": "whatsapp", "id": "10000000000@s.whatsapp.net", "name": "Someone", "owner": true, "kind": "person" });
        }
        sent.push(Instant::now());
        server.ask("POST", "/api/chat", &body)?;
    }
    Ok(())
}

fn card(recording: &Recording, server: &Server, project: &Path, model: &FakeModel, sent: &mut Vec<Instant>) -> Result<(), String> {
    server.json("POST", "/api/projects", json!({ "name": "project", "path": project }))?;
    let listed = server.json("GET", "/api/all-boards/projects", Value::Null)?;
    let board = board_of(&listed, project).ok_or_else(|| format!("no board for the project: {listed}"))?;
    server.json("PATCH", "/api/all-boards/settings", json!({ "autoDispatch": true, "dispatchModel": MODEL }))?;
    let made = server.json("POST", &format!("/api/boards/{board}/tasks"), json!({ "text": "Replay a recorded card", "description": filler(recording.turns[0].person) }))?;
    let id = [&made["task"]["id"], &made["id"]].iter().find_map(|v| v.as_str()).ok_or_else(|| format!("no card: {made}"))?.to_string();
    sent.push(Instant::now());
    server.json("PATCH", &format!("/api/boards/{board}/tasks/{id}"), json!({ "status": "todo" }))?;
    let deadline = Instant::now() + CARD_WAIT;
    while !model.finished() {
        if Instant::now() > deadline {
            let card = server.json("GET", &format!("/api/boards/{board}/tasks/{id}"), Value::Null)?;
            return Err(format!("the card did not play its recording: {}", card["task"]));
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    Ok(())
}

/// The board of `project` in the answer of `/api/all-boards/projects`, whatever the list is called.
fn board_of(listed: &Value, project: &Path) -> Option<String> {
    let path = project.to_string_lossy();
    listed.as_object()?.values().filter_map(Value::as_array).flatten().find(|p| p["path"] == *path).and_then(|p| p["projectId"].as_str().or(p["id"].as_str())).map(str::to_string)
}

fn bare(recording: &Recording, scratch: &Scratch, project: &Path, model: &FakeModel, programs: &Programs, sent: &mut Vec<Instant>) -> Result<(), String> {
    const SESSION: &str = "5e5510f0-0000-4000-8000-000000000001";
    let claude = programs.claude.as_deref().ok_or("the `claude` program is not on this machine")?;
    for (n, turn) in recording.turns.iter().enumerate() {
        let mut command = scratch.command(claude, &model.url);
        command.args(["-p", "--model", MODEL, "--dangerously-skip-permissions", "--output-format", "json", if n == 0 { "--session-id" } else { "--resume" }, SESSION]);
        command.arg(filler(turn.person)).current_dir(project).stdin(Stdio::null());
        sent.push(Instant::now());
        run(&mut command)?;
    }
    if model.finished() { Ok(()) } else { Err(format!("Claude Code did not play the recording to its end: {} requests", model.heard().asked.len())) }
}

fn median(mut values: Vec<f64>) -> f64 {
    values.sort_by(f64::total_cmp);
    values.get(values.len() / 2).copied().unwrap_or(0.0)
}

fn outcome(model: &FakeModel, sent: &[Instant]) -> Result<Outcome, String> {
    let heard = model.heard();
    let first = heard.asked.first().ok_or("the model was never asked")?;
    if heard.unexpected > 0 {
        return Err(format!("{} requests more than the recording has", heard.unexpected));
    }
    let ms = |from: Instant, to: Instant| to.saturating_duration_since(from).as_secs_f64() * 1_000.0;
    // A request belongs to the last message sent before it.
    let (mut starts, mut betweens) = (Vec::new(), Vec::new());
    for (n, asked) in heard.asked.iter().enumerate() {
        let message = sent.iter().rev().find(|at| **at <= asked.arrived);
        match (message, n.checked_sub(1).map(|p| heard.asked[p].answered)) {
            (Some(at), before) if before.is_none_or(|b| b <= *at) => starts.push(ms(*at, asked.arrived)),
            (_, Some(before)) => betweens.push(ms(before, asked.arrived)),
            _ => {}
        }
    }
    Ok(Outcome {
        requests: heard.asked.len(),
        first: [first.weight.tools, first.weight.system, first.weight.messages],
        input: heard.asked.iter().map(|a| a.weight.total()).sum(),
        uncached: heard.asked.iter().map(|a| a.weight.written + a.weight.fresh).sum(),
        breaks: heard.asked.iter().enumerate().filter_map(|(n, a)| a.weight.broken_at.as_ref().map(|at| format!("request {}: {at}", n + 1))).collect(),
        aside: heard.aside.iter().sum(),
        start_ms: median(starts),
        between_ms: median(betweens),
    })
}
