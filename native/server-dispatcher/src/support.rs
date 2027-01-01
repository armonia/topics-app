//! Module-level constants and pure helpers of the dispatcher
//! (`task-dispatcher-support.ts`).

use std::future::Future;
use std::sync::LazyLock;
use std::time::Duration;

use regex::Regex;
use serde_json::{json, Map, Value};
use topics_server_core::js;

use crate::api::MIRROR_KEY_PREFIX;
use crate::ports_helpers::SupportHost;

/// A character of the JavaScript `\s` class (and of `String.prototype.trim`).
pub fn is_js_space(c: char) -> bool {
    matches!(c, '\t'..='\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

/// `String.prototype.trim`.
pub fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

/// `s.slice(0, units)`, in UTF-16 units. A cut through a surrogate pair leaves U+FFFD.
pub fn utf16_prefix(s: &str, units: usize) -> String {
    let wide: Vec<u16> = s.encode_utf16().take(units).collect();
    String::from_utf16_lossy(&wide)
}

pub fn is_mirror_card(task: Option<&Value>) -> bool {
    task.and_then(|t| t.get("claudeTaskId")).and_then(Value::as_str).is_some_and(|id| id.starts_with(MIRROR_KEY_PREFIX))
}

/// The user's clock as one sentence for every envelope an agent starts from.
pub fn user_clock_line(host: &dyn SupportHost, now_ms: i64) -> String {
    let (zone, day, clock) = host.user_clock(now_ms);
    format!("THE USER'S CLOCK: their time zone is {zone} and it is {day} {clock} there now. Every time of day you tell the user (a deadline, a \"ready by\", a scheduled run) is in THAT zone and names it when it could be misread; a time that belongs to a client or a third party stays in its own zone.")
}

pub const DEFAULT_RETRY_CAP: u32 = 2;
pub const WAITING_MEMORY: &str = "waiting-memory";
pub const PLAN_SPENT_NOTE: &str = "Le card non ripartono da sole: serve cambiare il modello della board o l'account."; // allow-italian: task queue reason

pub fn dispatcher_log_line(message: &str) -> String {
    format!("{} [dispatcher] {message}", js::iso_time(js::now_ms()))
}

const LIVE_TOOL_INPUT_CHARS: usize = 200;

fn cut(v: &str) -> String {
    let one = js_trim(v).split(is_js_space).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ");
    utf16_prefix(&one, LIVE_TOOL_INPUT_CHARS)
}

/// The values of an object in the order of `Object.values`: integer keys first.
fn object_values(map: &Map<String, Value>) -> impl Iterator<Item = &Value> {
    let index = |k: &str| k.parse::<u32>().ok().filter(|n| *n != u32::MAX && n.to_string() == k);
    let mut numbered: Vec<(u32, &Value)> = map.iter().filter_map(|(k, v)| Some((index(k)?, v))).collect();
    numbered.sort_by_key(|e| e.0);
    numbered.into_iter().map(|e| e.1).chain(map.iter().filter(move |(k, _)| index(k).is_none()).map(|e| e.1))
}

/// `shared/command-preview.ts`: how much of a command leaves the server, as in
/// the history of a chat.
pub const COMMAND_PREVIEW_CHARS: usize = 2_048;

/// The command among a tool's arguments, cut to what travels and with its lines.
pub fn command_preview(input: &Value) -> Option<String> {
    let command = js_trim(input["command"].as_str()?);
    (!command.is_empty()).then(|| utf16_prefix(command, COMMAND_PREVIEW_CHARS))
}

/// The one line that says what a tool is doing, taken from its input.
pub fn summarize_tool_input(name: &str, input: &Value) -> Option<String> {
    let text = |v: &Value| v.as_str().filter(|s| !js_trim(s).is_empty()).map(cut);
    let map = match input {
        Value::String(s) => return Some(cut(s)),
        Value::Array(items) => return items.iter().find_map(text),
        Value::Object(map) => map,
        _ => return None,
    };
    let is = |names: &[&str]| names.iter().any(|n| name.eq_ignore_ascii_case(n));
    let keys: &[&str] = if is(&["bash"]) {
        &["command", "description"]
    } else if is(&["edit", "write", "read", "notebookedit", "multiedit"]) {
        &["file_path", "notebook_path", "path"]
    } else if is(&["grep", "glob", "websearch", "webfetch"]) {
        &["pattern", "query", "url"]
    } else if is(&["task", "agent"]) {
        &["description", "prompt"]
    } else {
        &["command", "file_path", "path", "pattern", "query", "url", "description", "prompt"]
    };
    keys.iter().filter_map(|k| map.get(*k)).find_map(text).or_else(|| object_values(map).find_map(text))
}

pub const DEFAULT_AUTO_EFFORT: &str = "medium";
pub const FREE_PROVIDER_ERRORS: u32 = 3;
pub const MAX_EMPTY_REVIEW_ROUNDS: u32 = 3;
pub const EMPTY_REVIEW_NOTE: &str = "Consegna vuota dopo errori del provider"; // allow-italian: card thread text
pub const EMPTY_REVIEW_AVOIDED: &str = "evitato: "; // allow-italian: card thread text

fn str_of<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or_default()
}

/// The empty-review notes the card got since the last human comment, newest first.
fn empty_review_notes_since_human(comments: &[Value]) -> impl Iterator<Item = &str> {
    comments
        .iter()
        .rev()
        .take_while(|c| str_of(c, "author") != "user")
        .map(|c| str_of(c, "content"))
        .filter(|content| content.starts_with(EMPTY_REVIEW_NOTE))
}

pub fn empty_review_rounds(comments: &[Value]) -> usize {
    empty_review_notes_since_human(comments).count()
}

pub fn empty_review_avoided_provider(comments: &[Value]) -> Option<String> {
    let last = empty_review_notes_since_human(comments).next()?;
    let (_, rest) = last.split_once(&format!("({EMPTY_REVIEW_AVOIDED}"))?;
    let provider = js_trim(rest.split_once(')').map_or(rest, |p| p.0));
    (!provider.is_empty()).then(|| provider.to_owned())
}

pub const ATTEMPT_STATS_DEADLINE_MS: u64 = 15_000;

/// `None` when the future did not settle in time.
pub async fn with_deadline<T>(future: impl Future<Output = T>, ms: u64) -> Option<T> {
    tokio::time::timeout(Duration::from_millis(ms), future).await.ok()
}

pub const HEAVY_MAX_LOAD_PER_CORE: f64 = 1.0;
pub const HEAVY_MAX_OWN_LOAD_PER_CORE: f64 = 0.5;
pub const HEAVY_HOLD_MAX_MS: i64 = 15 * 60_000;
pub const RESUME_SLOT_RETRY_MS: i64 = 5_000;
pub const HELD_RESUME_REFRESH_MS: i64 = 60_000;
/// A held resume keeps the words on its row this long while its wait stands.
pub const HELD_RESUME_WORDS_MS: i64 = 5 * 60_000;
/// A worktree reading younger than this answers "it stays here" without asking git again.
pub const HELD_WORKTREE_REREAD_MS: i64 = 60_000;

static FIGURES: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"[0-9]+(?:[.,][0-9]+)*").ok());

/// Which wait a held resume's sentence describes.
pub fn hold_key(kind: Option<&str>, reason: Option<&str>, floor: Option<&str>) -> String {
    let k = kind.unwrap_or("null");
    let Some(reason) = reason else { return format!("{k}:") };
    if kind == Some("resources") {
        return format!("{k}:{}", floor.unwrap_or("?"));
    }
    let words = FIGURES.as_ref().map_or_else(|| reason.into(), |re| re.replace_all(reason, "#"));
    format!("{k}:{words}")
}

/// The openings of every sentence a held resume can write.
pub const RESUME_WAIT_OPENINGS: [&str; 17] = [
    "Memoria quasi finita:", "Memoria in risalita:", "Memoria: la sto misurando", "Memoria oltre la soglia", // allow-italian: sentence openings
    "Tetto di consumo giornaliero raggiunto", "Tetto di consumo per card raggiunto", // allow-italian: sentence openings
    "Disco quasi pieno:", "Tetto di spesa giornaliero raggiunto", "Tetto di spesa per card raggiunto:", // allow-italian: sentence openings
    "Topics usa ", "Topics è al tetto di memoria", "Non c'è memoria per un altro agent:", // allow-italian: sentence openings
    "Riavvio del server in arrivo (", "In attesa di uno slot:", "In pausa:", // allow-italian: sentence openings
    "Claude: ", "Codex: ",
];

pub const BOOT_QUEUED_NOTE: &str = "Server ripartito mentre la card aspettava uno slot"; // allow-italian: opening of the boot note
/// The two other resume notes that repeat while a card waits for a seat, each as
/// its own slot: every restart wrote one again.
pub const REJECTION_RESUME_NOTE: &str = "Riprendo la stessa sessione con la tua bocciatura, che il turno precedente non aveva ancora ricevuto: nessun tentativo consumato."; // allow-italian: note on the card
pub const NO_LIVE_TURN_NOTE: &str = "Nessun turno vivo su questa card (riciclato o finito senza consegna): riprendo la stessa sessione, nessun tentativo consumato."; // allow-italian: note on the card

/// The note of a card left waiting on its person's answer, and the openings its
/// slot empties: the second one is the old wording, kept so a pile already in a
/// thread goes away. The poll reaches it every few seconds.
pub const OPEN_QUESTION_NOTE: &str = "La card aspetta una tua risposta: non la riprendo da sola, riparte quando rispondi."; // allow-italian: note on the card
pub const OPEN_QUESTION_OPENINGS: [&str; 2] = [
    "La card aspetta una tua risposta", // allow-italian: opening of the note above
    "Server ripartito mentre la card aspettava una tua risposta", // allow-italian: opening of the old note
];
/// The note of a card kept while dispatch is off, as a slot: "said once" lives
/// in memory, so every restart wrote one again.
pub const DISPATCH_OFF_NOTE: &str = "Dispatch spento: tengo la sessione e il worktree di questa card, riparte da sola (stessa sessione) quando riaccendi il dispatch."; // allow-italian: note on the card

/// The same list, starting from the element at `cursor`.
pub fn rotate_from<T: Clone>(items: &[T], cursor: i64) -> Vec<T> {
    let mut out = items.to_vec();
    if out.len() > 1 {
        let from = cursor.rem_euclid(out.len() as i64) as usize;
        out.rotate_left(from);
    }
    out
}

pub const CHIP_QUEUED: &str = "queued";
pub const CHIP_WORKING: &str = "working";
pub const CHIP_NEEDS_INPUT: &str = "needs_input";
pub const CHIP_DELIVERED: &str = "delivered";
pub const CHIP_FAILED: &str = "failed";
pub const CHIP_BLOCKED: &str = "blocked";
pub const CHIP_WAITING: &str = "waiting";
/// `PARKED_WAITED_OUT` of the board contract.
pub const PARKED_WAITED_OUT: &str = "waited_out";

/// Why a dependent parks on a blocker's session with another routing.
pub fn reused_session_route_reason(conflict: &str) -> Option<&'static str> {
    Some(match conflict {
        "switch-on" => "This task has Topics routing off, but the previous session runs with the switch on, through the Topics engine. Turn the switch on or turn off session reuse before starting the task.",
        "switch-off" => "This task has Topics routing on, but the previous session runs with the switch off. Turn the switch off or turn off session reuse before starting the task.",
        "engine" => "This task has Topics routing off and asks for a direct run, but the previous session runs on the Topics engine. Turn off session reuse before starting the task.",
        "direct" => "This task names the Topics engine as its runtime, but the previous session runs directly on its provider. Turn off session reuse before starting the task.",
        _ => return None,
    })
}

pub const LIVENESS_DEAD_SWEEPS: u32 = 2;
pub const RECOVERABLE_DISPATCH_STATES: [&str; 3] = [CHIP_WORKING, "starting", CHIP_QUEUED];

/// Openings of the external-session notes: one slot per card.
pub const EXTERNAL_SESSION_NOTE_OPENINGS: [&str; 4] = [
    "Attenzione: c'è una sessione Claude esterna", // allow-italian: quoted note opening
    "Attenzione: ci sono", // allow-italian: quoted note opening
    "Dispatch in attesa: c'è una sessione Claude esterna", // allow-italian: quoted note opening
    "Dispatch in attesa: ci sono", // allow-italian: quoted note opening
];

/// How many external sessions, where and on which branch: `(cwd, branch)`.
pub fn describe_intruders(intruders: &[(String, Option<String>)]) -> String {
    let location = intruders.first().map_or_else(String::new, |(cwd, branch)| match branch.as_deref() {
        Some(b) if !b.is_empty() => format!("{cwd} (branch {b})"),
        _ => cwd.clone(),
    });
    let n = intruders.len();
    if n == 1 {
        return format!("c'è una sessione Claude esterna viva su {location}"); // allow-italian: thread note
    }
    format!("ci sono {n} sessioni Claude esterne vive su questo repo (la più recente su {location})") // allow-italian: thread note
}

/// Long commands as a board agent runs them. `platform` is `process.platform`.
pub fn long_commands_rule(platform: &str) -> String {
    let cmd = platform != "win32";
    let start = if cmd { "run_command (run_script for a script the manifest declares)" } else { "run_script" };
    let wake = if cmd { " (started with run_command, pass wake=false)" } else { "" };
    format!("LONG COMMANDS (build, test, install >~2 min): start them with {start}, never with `&` or a background Bash, and get their outcome with wait_for_process in this SAME turn, calling it again while it answers 'timeout'. \
Never end your turn while one of them still runs, even when the tool says it will wake you: the board reads the end of your turn as the end of your work. \
A dev server you leave up for the reviewer's tab is not one of them: it keeps serving after your turn{wake}.")
}

/// The terminal edge of a failure: only a card that stops and stays stopped.
pub fn parked_edge_event(task: &Value, requeue: bool, reason: Option<&str>, park_state: Option<&str>) -> Option<Value> {
    if requeue {
        return None;
    }
    let title = task.get("text").and_then(Value::as_str).filter(|t| !t.is_empty()).unwrap_or("Task");
    let state = match park_state {
        Some(CHIP_BLOCKED) => "blocked",
        Some(PARKED_WAITED_OUT) => "waited_out",
        _ => "failed",
    };
    let mut event = json!({ "type": "task:parked" });
    if let Some(map) = event.as_object_mut() {
        for (from, to) in [("projectId", "projectId"), ("id", "taskId")] {
            if let Some(v) = task.get(from) {
                map.insert(to.into(), v.clone());
            }
        }
        map.insert("taskTitle".into(), title.into());
        map.insert("state".into(), state.into());
        if let Some(reason) = reason.filter(|r| !r.is_empty()) {
            map.insert("reason".into(), reason.into());
        }
    }
    Some(event)
}

/// The persistent role of the task-scoped topic.
pub fn role_prompt(host: &dyn SupportHost, lang: Option<&str>) -> String {
    let base = "You are an agent working ONE SINGLE task of a Kanban board, in the current working directory, \
up to the `review` state. Minimal communication: short status comments at the milestones. \
You cannot take the task to `done` (that needs the human's ok).";
    let directive = host.language_directive(lang.filter(|l| !l.is_empty()));
    if directive.is_empty() { base.to_owned() } else { format!("{base} {directive}") }
}

/// The effective language of a board: its override, else the global preference.
pub fn board_language(host: &dyn SupportHost, language: Option<&str>) -> String {
    let raw = js_trim(language.unwrap_or_default()).to_lowercase();
    if matches!(raw.as_str(), "auto" | "it" | "en") { raw } else { host.output_language() }
}
