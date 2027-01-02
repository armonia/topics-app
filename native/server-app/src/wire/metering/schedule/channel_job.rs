//! A job of the channels reaches Topics as a launcher (`jarvis-channels cron-run <id>`):
//! what it will do is the definition in the channels' `jobs.json`. It is read here, so
//! that the judgement of an unsigned start is about the content and follows its changes.

use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use topics_server_core::rusqlite::{Connection, OpenFlags};

const BINARY: &str = "jarvis-channels";
const HOME_VAR: &str = "JARVIS_CHANNELS_HOME";

/// The channels installation this server trusts. A launcher that names another
/// binary or another home is not read: it is judged as the command it is.
pub struct Channels {
    pub home: PathBuf,
    pub binaries: Vec<PathBuf>,
    /// What `~` and `$HOME` stand for in a definition.
    pub user_home: PathBuf,
}

/// What the launcher of one job will run.
pub enum Launched {
    /// A launcher of ours whose definition cannot be read.
    Unreadable(String),
    Job {
        /// `run` and `deliver`: the part whose change asks for a new judgement.
        content: Value,
        /// The command as `cron-run` starts it, or `None` for an agent turn.
        command: Option<Value>,
        prompt: Option<String>,
        owner_only: bool,
    },
}

impl Channels {
    pub fn of(user_home: &Path) -> Self {
        let home = super::ports::registry_home(user_home);
        let vars: Vec<(String, String)> = super::process_env().into_iter().collect();
        let platform = if cfg!(target_os = "macos") { "darwin" } else { "linux" };
        let path = topics_server_agents_around::terminals::pty_bridge_platform::augmented_path(&vars, &user_home.to_string_lossy(), platform).value;
        let found = topics_server_agents_around::machine::cli_bin::which(BINARY, &|name| (name == "PATH").then(|| path.clone()));
        let binaries = found.map(PathBuf::from).into_iter().chain([home.join(BINARY)]).filter_map(|p| std::fs::canonicalize(p).ok()).collect();
        Self { home, binaries, user_home: user_home.to_path_buf() }
    }

    /// The id the action launches, when it is exactly the clock the channels write.
    fn clock_id<'a>(&self, action: &'a Value) -> Option<&'a str> {
        let argv = action["argv"].as_array().filter(|a| a.len() == 3)?;
        let (binary, verb, id) = (argv[0].as_str()?, argv[1].as_str()?, argv[2].as_str()?);
        let ours = action["kind"] == "command"
            && verb == "cron-run"
            && action["cwd"] == "/"
            && action["stdin"].as_str().is_none_or(str::is_empty)
            && std::fs::canonicalize(binary).is_ok_and(|b| self.binaries.contains(&b))
            // One more variable could change what runs, and another home other definitions.
            && action["env"].as_object().is_none_or(|env| env.iter().all(|(k, v)| k == HOME_VAR && v.as_str().is_some_and(|v| Path::new(v) == self.home)));
        ours.then_some(id)
    }

    /// `None` for an action that is not a launcher of ours.
    pub fn launched(&self, action: &Value) -> Option<Launched> {
        let id = self.clock_id(action)?;
        let jobs = read_json(&self.home.join("jobs.json"));
        let Some(job) = jobs.as_ref().and_then(Value::as_array).and_then(|jobs| jobs.iter().find(|j| j["id"] == id)) else {
            return Some(Launched::Unreadable("the job it launches has no readable definition in jobs.json".into()));
        };
        let (run, deliver) = (&job["run"], &job["deliver"]);
        let (mut command, mut prompt) = (None, None);
        match run["kind"].as_str() {
            Some("command") => command = self.command_of(run),
            Some("agent") => prompt = run["prompt"].as_str().filter(|p| !p.is_empty()).map(str::to_string),
            _ => {}
        }
        if command.is_none() && prompt.is_none() {
            return Some(Launched::Unreadable("the definition it launches names no command and no prompt".into()));
        }
        let content = json!({ "run": run, "deliver": deliver });
        Some(Launched::Job { content, command, prompt, owner_only: self.reaches_only_owner(deliver) })
    }

    /// `expand_home` of the channels.
    fn expanded(&self, text: &str) -> String {
        let home = self.user_home.to_string_lossy();
        let text = match text.strip_prefix('~') {
            Some(rest) if rest.is_empty() || rest.starts_with('/') => format!("{home}{rest}"),
            _ => text.to_string(),
        };
        text.replace("${HOME}", &home).replace("$HOME", &home)
    }

    fn command_of(&self, run: &Value) -> Option<Value> {
        let argv: Vec<String> = run["argv"].as_array()?.iter().map(|w| w.as_str().map(|w| self.expanded(w))).collect::<Option<_>>()?;
        if argv.is_empty() {
            return None;
        }
        let env: serde_json::Map<String, Value> = run["env"].as_object().into_iter().flatten().filter_map(|(k, v)| Some((k.clone(), json!(self.expanded(v.as_str()?))))).collect();
        // `cron-run` is started in `/`, and a command with no directory stays there.
        let cwd = run["cwd"].as_str().map_or_else(|| "/".to_string(), |c| self.expanded(c));
        let stdin = run["input"].as_str().map(|i| self.expanded(i));
        Some(json!({ "kind": "command", "argv": argv, "env": env, "cwd": cwd, "stdin": stdin }))
    }

    /// Nowhere, the main chat, or a direct chat of an owner (`turn::owner_direct_chat`).
    fn reaches_only_owner(&self, deliver: &Value) -> bool {
        if deliver.is_null() {
            return true;
        }
        let (Some(channel), Some(chat)) = (deliver["channel"].as_str(), deliver["chat"].as_str()) else { return false };
        // `principale` is resolved to the main chat at send time.
        if chat == "principale" {
            return true;
        }
        let config = read_json(&self.home.join("config.json")).unwrap_or_default();
        let field = |v: &Value, name: &str, alias: &str| if v[name].is_null() { v[alias].clone() } else { v[name].clone() };
        let main = field(&config, "main", "principale");
        if main["channel"] == channel && main["chat"] == chat {
            return true;
        }
        let rules = field(&config, "rules", "regole");
        let owners = field(&rules, "owners", "proprietari");
        let base = channel.split(':').next().unwrap_or(channel);
        let norm = |id: &str| id.trim().trim_start_matches('+').split('@').next().unwrap_or("").to_lowercase();
        let id = norm(chat.strip_prefix("user:").unwrap_or(chat));
        let listed = owners.as_array().into_iter().flatten().filter_map(Value::as_str).any(|owner| match owner.split_once(':') {
            Some((c, v)) => c == base && norm(v) == id,
            None => norm(owner) == id,
        });
        (listed && !chat.ends_with("@g.us")) || self.owner_wrote_there(channel, chat)
    }

    /// A Discord DM channel has an id of its own: it is the owner's once they wrote there as `dm`.
    fn owner_wrote_there(&self, channel: &str, chat: &str) -> bool {
        let sql = "SELECT 1 FROM turns WHERE channel = ?1 AND chat = ?2 AND chat_type = 'dm' AND COALESCE(json_extract(meta, '$.owner'), 0) = 1 LIMIT 1";
        Connection::open_with_flags(self.home.join("channels.sqlite"), OpenFlags::SQLITE_OPEN_READ_ONLY)
            .and_then(|db| db.query_row(sql, [channel, chat], |_| Ok(())))
            .is_ok()
    }
}

fn read_json(file: &Path) -> Option<Value> {
    serde_json::from_str(&std::fs::read_to_string(file).ok()?).ok()
}
