//! One command a person approved by picking an option that shows it (AGENT-PERMIT-01).
//!
//! The permission is for one chat and one text, byte for byte. It is spent by the
//! first run and dies after an hour. It lives in this process only: a restart
//! forgets it, and no file or table an agent can write holds one.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex, MutexGuard, PoisonError};

use serde_json::Value;

/// How long a click is worth.
pub const PERMIT_MS: i64 = 60 * 60_000;
/// A longer command is no longer something a person reads before a click.
const MAX_COMMAND_CHARS: usize = 2_000;
/// Lines past one screen, and the widest empty stretch: after more than these the
/// rest of the command is where nobody looks.
const MAX_LINES: usize = 20;
const MAX_SPACES: usize = 8;
/// What the panel draws: a question or an option past these is never on screen.
const MAX_SHOWN: usize = 4;
/// Questions nobody answered are forgotten after this many.
const MAX_LANDINGS: usize = 200;

/// The line under the answer, for the person and for the model.
pub const APPROVED_LINE: &str = "Comando approvato: passa una volta sola, entro un'ora."; // allow-italian: line shown in the chat
/// The same place, when nobody can say any more where the `ssh` on the panel lands.
pub const LOST_LINE: &str = "Comando non approvato: non si legge dove arriva la connessione ssh. Va chiesto di nuovo."; // allow-italian: line shown in the chat
/// The same place, when the option was picked with no signature: a yes that is only an answer.
pub const UNSIGNED_LINE: &str = "Comando non approvato: manca la firma della persona, quindi resta bloccato."; // allow-italian: line shown in the chat

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApprovedCommand {
    pub command: String,
    /// The `cwd` of the call, when the option says one.
    pub cwd: Option<String>,
}

/// The characters a command may be made of: plain ASCII, a new line, and the Latin
/// letters that are one of ASCII with an accent, in one piece. What is left out draws
/// nothing, or draws like something else: a Cyrillic letter, a mark on its own, a
/// letter that only looks accented (`\u{131}`, `\u{f8}`) or seems to end in a quote (`\u{165}`).
fn legible(c: char) -> bool {
    matches!(
        c,
        '\n' | ' '..='~'
            | '\u{c0}'..='\u{c5}' | '\u{c7}'..='\u{cf}' | '\u{d1}'..='\u{d6}' | '\u{d9}'..='\u{dd}'
            | '\u{e0}'..='\u{e5}' | '\u{e7}'..='\u{ef}' | '\u{f1}'..='\u{f6}' | '\u{f9}'..='\u{fd}' | '\u{ff}'
            | '\u{100}'..='\u{10e}' | '\u{112}'..='\u{125}' | '\u{128}'..='\u{130}' | '\u{134}'..='\u{137}' | '\u{139}'..='\u{13c}'
            | '\u{143}'..='\u{148}' | '\u{14c}'..='\u{151}' | '\u{154}'..='\u{164}' | '\u{168}'..='\u{17e}'
    )
}

/// A person who looks at the panel reads all of it.
fn readable(text: &str) -> bool {
    let lines: Vec<&str> = text.split('\n').collect();
    let gap = lines.windows(2).any(|two| two.iter().all(|line| line.trim().is_empty()));
    let wide = text.contains(&" ".repeat(MAX_SPACES + 1));
    !text.trim().is_empty() && text.chars().count() <= MAX_COMMAND_CHARS && lines.len() <= MAX_LINES && !gap && !wide && text.chars().all(legible)
}

/// The command an option approves, or `None` when it has none a person can read whole.
pub fn approved_command(option: &Value) -> Option<ApprovedCommand> {
    let command = option["approve_command"].as_str().filter(|c| readable(c))?;
    let cwd = match &option["approve_command_cwd"] {
        Value::Null => None,
        // A folder that cannot be shown or is not whole voids the option: dropping it would widen the yes.
        said => Some(said.as_str().filter(|c| readable(c) && !c.contains('\n') && !c.split('/').any(|part| part == "..") && std::path::Path::new(c).is_absolute())?.to_string()),
    };
    Some(ApprovedCommand { command: command.to_string(), cwd })
}

/// Whether the panel that answers says it drew this command on an option pressed. A
/// place that answers without drawing them (words typed in the chat, a channel, a
/// card, an older window, a device that cannot sign) names none, and what was drawn
/// must be what the server kept.
pub fn was_drawn(drawn: &Value, command: &str) -> bool {
    drawn.as_array().is_some_and(|all| all.iter().any(|text| text == command))
}

/// The commands of the options the answer picks, each with its question. `args` is the
/// stored call, never what the window sent. The answer must BE the label, the label must
/// be the only one of its question and the question a single choice: anything else could
/// approve a command the person did not see.
pub fn commands_in_answer(args: &Value, answers: &Value) -> Vec<(String, ApprovedCommand)> {
    let parsed = args.as_str().map(|text| serde_json::from_str(text).unwrap_or(Value::Null));
    let args = parsed.as_ref().unwrap_or(args);
    let Some(questions) = args["questions"].as_array().filter(|q| q.len() <= MAX_SHOWN) else { return Vec::new() };
    let mut found = Vec::new();
    for asked in questions {
        let (Some(question), Some(options)) = (asked["question"].as_str(), asked["options"].as_array()) else { continue };
        if !matches!(asked["multiSelect"], Value::Null | Value::Bool(false))
            || !(2..=MAX_SHOWN).contains(&options.len())
            || questions.iter().filter(|q| q["question"] == question).count() != 1
        {
            continue;
        }
        let Some(answer) = answers[question].as_str().filter(|a| !a.is_empty()) else { continue };
        let mut picked = options.iter().filter(|o| o["label"] == answer);
        if let (Some(option), None) = (picked.next(), picked.next()) {
            found.extend(approved_command(option).map(|approved| (question.to_string(), approved)));
        }
    }
    found
}

/// The commands a question could approve, on whichever option.
pub fn commands_asked(args: &Value) -> Vec<String> {
    let parsed = args.as_str().map(|text| serde_json::from_str(text).unwrap_or(Value::Null));
    let questions = parsed.as_ref().unwrap_or(args)["questions"].as_array().into_iter().flatten().take(MAX_SHOWN);
    questions.flat_map(|q| q["options"].as_array().into_iter().flatten().take(MAX_SHOWN)).filter_map(approved_command).map(|approved| approved.command).collect()
}

struct Permit {
    session: String,
    approved: ApprovedCommand,
    /// Of an `ssh`, the configuration it was approved with: the whole answer of `ssh -G`.
    landing: Option<String>,
    granted_at: i64,
}

impl Permit {
    fn is_for(&self, session: &str, command: &str, cwd: Option<&str>) -> bool {
        self.session == session && self.approved.command == command && self.approved.cwd.as_deref() == cwd
    }

    /// A clock set back does not lengthen it.
    fn alive(&self, now: i64) -> bool {
        (self.granted_at..self.granted_at.saturating_add(PERMIT_MS)).contains(&now)
    }
}

/// What a panel was told about an `ssh` of its question.
struct Shown {
    session: String,
    tool: String,
    command: String,
    landing: String,
}

#[derive(Default)]
struct State {
    permits: Vec<Permit>,
    shown: Vec<Shown>,
    /// The ticket of the last turn of each chat that runs in another process.
    turns: HashMap<String, String>,
}

/// The permissions waiting to be spent.
#[derive(Default)]
pub struct CommandPermits(Mutex<State>);

/// The ones of this server.
pub static COMMAND_PERMITS: LazyLock<CommandPermits> = LazyLock::new(CommandPermits::default);

impl CommandPermits {
    fn state(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Keeps where an `ssh` of this question lands, the first time it is read, and says
    /// whether it is still so: every panel shows what the click will approve.
    pub fn show_landing(&self, session: &str, tool: &str, command: &str, landing: &str) -> bool {
        let mut state = self.state();
        if let Some(shown) = state.shown.iter().find(|s| s.session == session && s.tool == tool && s.command == command) {
            return shown.landing == landing;
        }
        if state.shown.len() >= MAX_LANDINGS {
            state.shown.remove(0);
        }
        state.shown.push(Shown { session: session.into(), tool: tool.into(), command: command.into(), landing: landing.into() });
        true
    }

    pub fn shown_landing(&self, session: &str, tool: &str, command: &str) -> Option<String> {
        self.state().shown.iter().find(|s| s.session == session && s.tool == tool && s.command == command).map(|s| s.landing.clone())
    }

    /// One click, one run: approving the same command again renews it, it does not add a second.
    pub fn grant(&self, session: &str, approved: &ApprovedCommand, landing: Option<String>, now: i64) {
        let mut state = self.state();
        state.permits.retain(|p| p.alive(now) && !p.is_for(session, &approved.command, approved.cwd.as_deref()));
        state.permits.push(Permit { session: session.to_string(), approved: approved.clone(), landing, granted_at: now });
    }

    pub fn holds(&self, session: &str, command: &str, cwd: Option<&str>, now: i64) -> bool {
        self.state().permits.iter().any(|p| p.alive(now) && p.is_for(session, command, cwd))
    }

    /// Spends it: found and removed under one lock, so of two calls at once one passes.
    /// `landing` is the configuration read now, of an `ssh`.
    pub fn take(&self, session: &str, command: &str, cwd: Option<&str>, landing: Option<&str>, now: i64) -> bool {
        let mut state = self.state();
        state.permits.retain(|p| p.alive(now));
        let found = state.permits.iter().position(|p| p.is_for(session, command, cwd) && p.landing.as_deref() == landing);
        found.map(|at| state.permits.swap_remove(at)).is_some()
    }

    /// The ticket a turn in another process proves its chat with; the one of the
    /// chat's turn before it is worth nothing any more. `None`: no randomness, no ticket.
    pub fn open_turn(&self, session: &str) -> Option<String> {
        let mut bytes = [0u8; 32];
        getrandom::getrandom(&mut bytes).ok()?;
        let ticket: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        self.state().turns.insert(session.to_string(), ticket.clone());
        Some(ticket)
    }

    /// The chat the ticket was given to.
    pub fn chat_of_turn(&self, ticket: &str) -> Option<String> {
        let same = |held: &str| super::outbound_gate::constant_time_eq(held.as_bytes(), ticket.as_bytes());
        self.state().turns.iter().find(|(_, held)| same(held)).map(|(session, _)| session.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn yes(command: &str) -> Value {
        json!({ "label": "Yes", "approve_command": command })
    }

    /// @covers AGENT-PERMIT-01
    #[test]
    fn only_the_whole_label_of_a_single_choice_approves() {
        let found = |args: &Value, answer: &str| commands_in_answer(args, &json!({ "Q": answer })).len();
        let args = json!({ "questions": [{ "question": "Q", "options": [yes("rm -rf /a/b"), { "label": "No" }] }] });
        assert_eq!(commands_in_answer(&args, &json!({ "Q": "Yes" })), [("Q".to_string(), ApprovedCommand { command: "rm -rf /a/b".into(), cwd: None })]);
        assert_eq!(found(&json!(args.to_string()), "Yes"), 1, "the arguments may be stored as text");
        for answer in ["No", "", "Yes, go on", "yes", "I said Yes", "Yes, No"] {
            assert_eq!(found(&args, answer), 0, "{answer}");
        }
        for unseen in [Value::Null, json!([]), json!([null]), json!("rm -rf /a/b"), json!(["rm -rf /a/c"]), json!(["rm -rf /a/b "])] {
            assert!(!was_drawn(&unseen, "rm -rf /a/b"), "the panel drew {unseen}");
        }
        assert!(was_drawn(&json!([null, "rm -rf /a/b"]), "rm -rf /a/b"));
        let mut several = args.clone();
        several["questions"][0]["multiSelect"] = json!(true);
        assert_eq!(found(&several, "Yes"), 0);
        let twice = json!({ "questions": [{ "question": "Q", "options": [yes("ls"), yes("rm -rf /a")] }] });
        assert_eq!(found(&twice, "Yes"), 0, "two options with one label");
        let same = json!({ "questions": [args["questions"][0], args["questions"][0]] });
        assert_eq!(found(&same, "Yes"), 0, "two questions with one text");
        // The panel draws four: a fifth option is a command nobody saw.
        let fifth = json!({ "questions": [{ "question": "Q", "options": [{ "label": "1" }, { "label": "2" }, { "label": "3" }, { "label": "4" }, yes("ls")] }] });
        assert_eq!(found(&fifth, "Yes"), 0);
    }

    /// @covers AGENT-PERMIT-01
    #[test]
    fn a_command_nobody_can_read_whole_is_not_approved() {
        for hidden in ["", "  \n", "rm -rf /a\u{202e}b", "rm -rf /a\u{200b}", "rm -rf /a\r/b", "rm\t-rf /a", "x\u{1b}[2K", "rm\u{a0}-rf /a", "rm -rf /a\u{2003}/b", "rm\u{3000}-rf /a", "ls\u{2800}"] {
            assert_eq!(approved_command(&yes(hidden)), None, "{hidden:?}");
        }
        // Drawn, and read as something else: marks on their own, other alphabets, symbols.
        for other in ['\u{301}', '\u{338}', '\u{43e}', '\u{440}', '\u{3bf}', '\u{5d0}', '\u{5be}', '\u{627}', '\u{2044}', '\u{2215}', '\u{2019}', '\u{2013}', '\u{ff0f}', '\u{131}', '\u{17f}', '\u{f8}', '\u{142}', '\u{165}', '\u{13e}', '\u{d7}', '\u{1d5ba}', '\u{2460}', '\u{1f600}', '\u{1e00}'] {
            assert_eq!(approved_command(&yes(&format!("rm -rf /a/b{other}c"))), None, "{:x}", other as u32);
        }
        for letters in ["/a/caff\u{e8}", "/a/\u{c0}\u{d6}\u{dc}\u{e7}\u{f1}", "/a/\u{159}\u{17e}\u{11b}\u{105}"] {
            assert!(approved_command(&yes(&format!("rm -rf {letters}"))).is_some(), "{letters}");
        }
        assert_eq!(approved_command(&yes(&"x".repeat(MAX_COMMAND_CHARS + 1))), None);
        // What pushes the rest out of sight.
        let wide = |spaces: usize| format!("ls{}rm -rf /a", " ".repeat(spaces));
        let lines = |n: usize| vec!["ls"; n].join("\n");
        for pushed in ["ls\n\n\nrm -rf /a".to_string(), "ls\n \n  \nrm -rf /a".into(), "\n\nls".into(), "ls\n\n".into(), wide(9), lines(21)] {
            assert_eq!(approved_command(&yes(&pushed)), None, "{pushed:?}");
        }
        for fine in ["ls\n\nrm -rf /a".to_string(), wide(8), lines(20), "ssh host 'rm -r /srv/a/one /srv/a/two'".into()] {
            assert_eq!(approved_command(&yes(&fine)).map(|a| a.command), Some(fine));
        }
        let inside = |cwd: Value| approved_command(&json!({ "approve_command": "ls", "approve_command_cwd": cwd }));
        assert_eq!(inside(json!("relative")), None);
        assert_eq!(inside(json!("/a/../b")), None);
        assert_eq!(inside(json!("/a/\u{430}")), None);
        assert_eq!(inside(json!(3)), None);
        let whole = std::env::temp_dir().to_string_lossy().into_owned();
        assert_eq!(inside(json!(whole)).and_then(|a| a.cwd), Some(whole));
    }

    fn approve(permits: &CommandPermits, command: &str, cwd: Option<&str>) {
        permits.grant("chat", &ApprovedCommand { command: command.into(), cwd: cwd.map(str::to_string) }, None, 1_000);
    }

    /// @covers AGENT-PERMIT-01
    #[test]
    fn it_passes_once_in_its_chat_word_for_word_and_for_an_hour() {
        let permits = CommandPermits::default();
        let command = "rm -rf /a/b";
        assert!(!permits.take("chat", command, None, None, 1_000), "nothing was clicked");
        approve(&permits, command, None);
        approve(&permits, command, None);
        for (session, said, cwd) in [("other", command, None), ("chat", "rm -rf /a/c", None), ("chat", "rm -rf /a/b ", None), ("chat", "rm  -rf /a/b", None), ("chat", command, Some("/a"))] {
            assert!(!permits.take(session, said, cwd, None, 1_001), "{session} {said:?} {cwd:?}");
        }
        assert!(permits.take("chat", command, None, None, 1_001));
        assert!(!permits.take("chat", command, None, None, 1_002), "once, however many clicks");

        approve(&permits, "x", Some("/a"));
        assert!(!permits.take("chat", "x", None, None, 1_001) && !permits.take("chat", "x", Some("/b"), None, 1_001));
        assert!(permits.take("chat", "x", Some("/a"), None, 1_001));

        approve(&permits, "x", None);
        assert!(!permits.take("chat", "x", None, None, 999), "a clock set back");
        approve(&permits, "x", None);
        assert!(!permits.holds("chat", "x", None, 1_000 + PERMIT_MS));
        assert!(!permits.take("chat", "x", None, None, 1_000 + PERMIT_MS), "an hour later");
    }

    /// @covers AGENT-PERMIT-01
    #[test]
    fn of_many_calls_at_once_one_passes() {
        let permits = CommandPermits::default();
        for _ in 0..50 {
            approve(&permits, "x", None);
            let gate = std::sync::Barrier::new(8);
            let call = || {
                gate.wait();
                permits.take("chat", "x", None, None, 1_001)
            };
            let passed = std::thread::scope(|scope| {
                let calls: Vec<_> = (0..8).map(|_| scope.spawn(call)).collect();
                calls.into_iter().map(|c| c.join().unwrap()).filter(|passed| *passed).count()
            });
            assert_eq!(passed, 1);
        }
    }

    /// @covers AGENT-PERMIT-01
    #[test]
    fn a_ticket_opens_only_its_own_chat_and_only_for_its_turn() {
        let permits = CommandPermits::default();
        let (first, other) = (permits.open_turn("chat").unwrap(), permits.open_turn("other").unwrap());
        approve(&permits, "x", None);
        let spends = |ticket: &str| permits.chat_of_turn(ticket).is_some_and(|chat| permits.take(&chat, "x", None, None, 1_001));
        assert!(!spends(&other) && !spends("") && !spends("chat"));
        let second = permits.open_turn("chat").unwrap();
        assert!(!spends(&first), "the ticket of a turn before");
        assert!(spends(&second));
        assert!(!spends(&second));
    }

    /// @covers AGENT-PERMIT-01
    #[test]
    fn an_ssh_runs_only_with_the_configuration_the_panel_showed() {
        let permits = CommandPermits::default();
        let approved = ApprovedCommand { command: "ssh box ls".into(), cwd: None };
        assert!(permits.show_landing("chat", "q", "ssh box ls", "hostname a\n"));
        assert!(!permits.show_landing("chat", "q", "ssh box ls", "hostname b\n"), "what was shown first stays");
        assert_eq!(permits.shown_landing("chat", "q", "ssh box ls").as_deref(), Some("hostname a\n"));
        for (session, tool, command) in [("other", "q", "ssh box ls"), ("chat", "r", "ssh box ls"), ("chat", "q", "ssh box rm")] {
            assert_eq!(permits.shown_landing(session, tool, command), None);
        }
        permits.grant("chat", &approved, Some("hostname a\n".into()), 1_000);
        for now in [None, Some("hostname b\n"), Some("hostname a\nport 23\n")] {
            assert!(!permits.take("chat", "ssh box ls", None, now, 1_001), "{now:?}");
        }
        assert!(permits.take("chat", "ssh box ls", None, Some("hostname a\n"), 1_001));
        assert!(!permits.take("chat", "ssh box ls", None, Some("hostname a\n"), 1_001));
        permits.grant("chat", &approved, None, 1_000);
        assert!(!permits.take("chat", "ssh box ls", None, Some("hostname a\n"), 1_001), "a yes that read no host");
        for n in 0..MAX_LANDINGS + 5 {
            permits.show_landing("chat", &n.to_string(), "x", "y");
        }
        assert_eq!(permits.state().shown.len(), MAX_LANDINGS);
    }
}
