//! What a job of the channels service really does (PERMPOL-13). Its action is a
//! launcher, the same for every job; the work is the definition the launcher
//! gets on stdin. That definition is what is judged, in the folder it happens
//! in, and only when nothing else could change what the launcher does.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use topics_server_metering::schedule::channel_job::{self, FIRE, HOME_VAR, LOOK_UP};
use topics_server_metering::schedule::command::normalize_command_action;
use topics_server_metering::schedule::deliver::send::Sender;
use topics_server_metering::schedule::deliver::settings::Destination;
use topics_server_metering::schedule::ports::CommandSpec;
use topics_server_native_agent::guard::review;

use super::ports::registry_home;
use super::routes::channels_program;
use crate::App;

const PROGRAM: &str = "jarvis-channels";
/// The agent of a turn that names none, as the service reads it.
const MAIN_AGENT: &str = "main";
/// The owner's chat, by the name the service gives it.
const OWNER_CHAT: &str = "principale"; // allow-italian: a word of the service's own file
/// Left behind when the work of the service moved, or may move, to another machine.
const HANDOFF: [&str; 4] = ["host-role-floor", "handoff-out", "handoff-at", "handoff-epoch"];
/// The role of a machine that runs every job.
const ONLY_MACHINE: &str = "tutti"; // allow-italian: a word of the service's own file

/// The channels service of this installation.
pub struct Channels {
    /// The folder of its jobs and its configuration.
    pub home: PathBuf,
    /// `$HOME`, which the service writes out in a command.
    pub user_home: PathBuf,
    /// Where the person has the outcomes sent, as they wrote it in Topics.
    pub owner: Option<Destination>,
}

/// The work behind a launcher.
pub struct Work {
    /// A `command` as any other, or `{kind:"turn"}`: a text an agent carries out.
    pub action: Value,
    pub folder: String,
    /// Who hears of it, when that is not the owner.
    pub away: Option<String>,
}

pub enum Opening {
    /// Not a launcher: the action says what it does.
    Plain,
    /// A launcher that does not say what it will do, and why.
    Closed(String),
    Open(Box<Work>),
}

fn read(path: &Path) -> Option<Value> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

/// `discord:work` is an account of `discord`.
fn channel_of(text: &str) -> &str {
    text.split(':').next().unwrap_or(text)
}

/// The person whose private chat this is, as the service names them: on Discord only
/// `user:<id>` is one, a WhatsApp number comes with and without its tail.
fn person_of(channel: &str, chat: &str) -> Option<String> {
    let chat = if channel_of(channel) == "discord" { chat.strip_prefix("user:")? } else { chat };
    let (id, tail) = chat.trim().split_once('@').unwrap_or((chat.trim(), ""));
    let id = id.trim_start_matches('+').to_lowercase();
    (!id.is_empty() && ["", "s.whatsapp.net", "lid"].contains(&tail)).then_some(id)
}

impl Channels {
    pub fn of(app: &App) -> Self {
        let owner = app.services.find::<Sender>().and_then(|sender| sender.settings().owner);
        Self { home: registry_home(&app.ctx.home), user_home: app.ctx.home.clone(), owner }
    }

    /// How this action starts a round of the service, if it does: the program must be
    /// the service's own.
    pub fn verb<'a>(&self, action: &'a Value) -> Option<&'a str> {
        let argv = action["argv"].as_array().filter(|_| action["kind"] == "command")?;
        let verb = argv.get(1)?.as_str().filter(|v| channel_job::is_fire(action) || LOOK_UP.contains(v))?;
        let asked = std::fs::canonicalize(argv[0].as_str()?).ok()?;
        let own = |program: &Path| std::fs::canonicalize(program).is_ok_and(|program| program == asked);
        (own(&self.home.join(PROGRAM)) || channels_program(&self.user_home).is_some_and(|found| own(Path::new(&found)))).then_some(verb)
    }

    /// What this action does, `start` being the folder its process begins in.
    pub fn open(&self, job_id: Option<&str>, action: &Value, start: Option<&str>) -> Opening {
        match self.verb(action) {
            // Shown the definition, a reviewer would judge a work this program may not do.
            None if channel_job::is_fire(action) => Opening::Closed("it hands a definition of the channels to a program that is not theirs".into()),
            None => Opening::Plain,
            Some(FIRE) => self.work(job_id, action, start).map_or_else(Opening::Closed, |work| Opening::Open(Box::new(work))),
            Some(_) => Opening::Closed("what it runs is kept by the channels service. Topics reads it there and judges it within a minute.".into()),
        }
    }

    fn work(&self, job_id: Option<&str>, action: &Value, start: Option<&str>) -> Result<Work, String> {
        // Any other variable could hand the service another configuration, and with it another command.
        let env = action["env"].as_object().filter(|env| env.len() == 1).and_then(|env| env.get(HOME_VAR)).and_then(Value::as_str);
        let same = |a: &Path, b: &Path| std::fs::canonicalize(a).is_ok_and(|a| std::fs::canonicalize(b).is_ok_and(|b| a == b));
        if !env.is_some_and(|home| same(Path::new(home), &self.home)) {
            return Err("it starts the channels service with variables of its own".into());
        }
        let job: Value = serde_json::from_str(action["stdin"].as_str().unwrap_or_default()).map_err(|_| "its definition cannot be read".to_string())?;
        if let Some(field) = channel_job::unknown_field(&job) {
            return Err(format!("its definition has a field Topics does not know, \"{field}\""));
        }
        // The id names the chat the turn goes on in: another job's is not this one's to use.
        if job_id.is_none() || job["id"].as_str() != job_id {
            return Err("its definition carries the id of another job".into());
        }
        if !job["host"].is_null() && self.is_shared() {
            return Err("it is tied to one of several machines, and only the channels service knows which one this is".into());
        }
        let start = start.ok_or("the command has no directory")?;
        let run = &job["run"];
        let (action, folder) = match run["kind"].as_str() {
            Some("command") => self.command(run, start)?,
            Some("agent") => self.turn(&job)?,
            _ => return Err("its definition runs neither a command nor an agent".into()),
        };
        Ok(Work { action, folder, away: self.away(&job["deliver"]) })
    }

    /// The fixed rules on a command about to start, whoever switched its job on: what
    /// a launcher gets on stdin is no line of a shell, what it starts may be.
    pub fn fixed_refusal(&self, spec: &CommandSpec, production: Option<&str>) -> Option<String> {
        let action = json!({ "kind": "command", "argv": spec.argv, "cwd": spec.cwd, "env": spec.env, "stdin": spec.stdin });
        let (argv, stdin, cwd) = match self.open(Some(&spec.job_id), &action, Some(&spec.cwd)) {
            Opening::Plain => (spec.argv.clone(), spec.stdin.clone(), spec.cwd.clone()),
            Opening::Open(work) if work.action["kind"] == "command" => {
                let words = work.action["argv"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_string);
                (words.collect(), work.action["stdin"].as_str().map(str::to_string), work.folder)
            }
            _ => (spec.argv.clone(), None, spec.cwd.clone()),
        };
        review::scheduled_command_refusal(&argv, stdin.as_deref(), &cwd, production)
    }

    /// The command as the service starts it: no shell, and the home written out.
    fn command(&self, run: &Value, start: &str) -> Result<(Value, String), String> {
        let text = |v: &Value| v.as_str().map(|s| self.written_out(s));
        let words = run["argv"].as_array().into_iter().flatten().map(text).collect::<Option<Vec<_>>>().ok_or("its command is not a list of words")?;
        let folder = text(&run["cwd"]).map_or_else(|| start.to_string(), |cwd| Path::new(start).join(cwd).to_string_lossy().into_owned());
        let env: serde_json::Map<String, Value> = run["env"].as_object().into_iter().flatten().map(|(k, v)| (k.clone(), text(v).map_or(Value::Null, Value::from))).collect();
        let action = json!({ "kind": "command", "argv": words, "cwd": folder, "env": env, "stdin": text(&run["input"]) });
        let action = normalize_command_action(&action).map_err(|e| e.0)?;
        // One launcher inside another would hide the work again.
        if self.verb(&action).is_some() {
            return Err("it starts another job of the channels service".into());
        }
        Ok((action, folder))
    }

    /// A turn of an agent happens in the folder of that agent, whatever the job says.
    fn turn(&self, job: &Value) -> Result<(Value, String), String> {
        let run = &job["run"];
        let Some(text) = run["prompt"].as_str() else { return Err("its definition has no text for the agent".into()) };
        let agent = run["agent"].as_str().unwrap_or(MAIN_AGENT);
        let folder = self.workspace(agent).ok_or("its agent has no folder in the configuration of the channels service")?;
        Ok((json!({ "kind": "turn", "name": job["name"], "text": text, "agent": agent, "model": run["model"] }), folder))
    }

    /// The folder of this agent, or of the one that answers for an unknown name.
    pub fn workspace(&self, agent: &str) -> Option<String> {
        let engine = read(&self.home.join("engine.json"))?;
        let fallback = engine["default_agent"].as_str().unwrap_or(MAIN_AGENT);
        let of = |agent: &str| engine["agents"][agent]["workspace"].as_str().map(|w| match w.strip_prefix("~/") {
            Some(rest) => self.user_home.join(rest).to_string_lossy().into_owned(),
            None => w.to_string(),
        });
        of(agent).or_else(|| of(fallback)).filter(|w| Path::new(w).is_absolute())
    }

    /// Who hears of it, unless that is proved to be the owner. On Discord a thread is the
    /// place that is written to, and the chat beside it is not even read: with one, only
    /// the whole destination the person wrote in Topics is theirs.
    fn away(&self, deliver: &Value) -> Option<String> {
        let text = |part: &str| deliver[part].as_str().unwrap_or_default();
        let (channel, chat, thread) = (text("channel"), text("chat"), text("thread"));
        let written = |o: &Destination| channel_of(&o.channel) == channel_of(channel) && o.thread == thread && !chat.is_empty() && (o.chat == chat || person_of(&o.channel, &o.chat).is_some_and(|p| person_of(channel, chat) == Some(p)));
        let alone = deliver["thread"].is_null();
        if deliver.is_null() || self.owner.as_ref().is_some_and(written) || (alone && (chat == OWNER_CHAT || self.is_owner(channel, chat))) {
            return None;
        }
        Some(if alone { format!("{channel} {chat}") } else { format!("{channel} {chat}, thread {thread}") })
    }

    /// A private chat of somebody the service knows as its owner.
    fn is_owner(&self, channel: &str, chat: &str) -> bool {
        let Some(person) = person_of(channel, chat) else { return false };
        let config = read(&self.home.join("config.json")).unwrap_or_default();
        let mut owners = config["rules"]["owners"].as_array().into_iter().flatten().filter_map(Value::as_str).filter_map(|o| o.split_once(':'));
        owners.any(|(c, id)| c == channel_of(channel) && id.trim().trim_start_matches('+').to_lowercase() == person)
    }

    fn is_shared(&self) -> bool {
        let role = std::fs::read_to_string(self.home.join("host-role"));
        role.is_ok_and(|role| !role.contains(ONLY_MACHINE)) || HANDOFF.iter().any(|name| self.home.join(name).exists())
    }

    /// `expand_home` of the service: the home of this machine in every word of a command.
    fn written_out(&self, text: &str) -> String {
        let home = self.user_home.to_string_lossy();
        let text = match text.strip_prefix('~') {
            Some(rest) if rest.is_empty() || rest.starts_with('/') => format!("{home}{rest}"),
            _ => text.to_string(),
        };
        let text = text.replace("${HOME}", &home);
        let mut parts = text.split("$HOME");
        let mut out = parts.next().unwrap_or_default().to_string();
        for after in parts {
            // `$HOMEBREW` is another variable.
            let longer = after.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_');
            out.push_str(if longer { "$HOME" } else { &home });
            out.push_str(after);
        }
        out
    }

    /// The definitions the service has now, by id.
    pub fn definitions(&self) -> HashMap<String, Value> {
        let Some(Value::Array(jobs)) = read(&self.home.join("jobs.json")) else { return HashMap::new() };
        jobs.into_iter().filter_map(|job| Some((job["id"].as_str()?.to_string(), job))).collect()
    }

    /// `action`, made to carry out this definition; `None` when its agent has no folder.
    pub fn carrying(&self, action: &Value, definition: &Value) -> Option<Value> {
        let run = &definition["run"];
        let named = run["cwd"].as_str().map(|c| self.written_out(c)).filter(|c| Path::new(c).is_absolute());
        let folder = named.or_else(|| self.workspace(run["agent"].as_str().unwrap_or(MAIN_AGENT)))?;
        Some(channel_job::fire(action, definition, &folder))
    }
}
