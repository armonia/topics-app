//! `/api/sessions/:sessionKey/agents/*`: the caller is the parent; `send`,
//! `read`, `stop` and `wait` reach only its own children. The only cross-session
//! control a model is given.
//!
//! These routes start `claude --dangerously-skip-permissions` with a prompt of
//! the caller: every one of them asks for the daemon token. As in Bun, the two
//! refusals about the parent session (coordinator, limited tool list) answer
//! before the token is looked at, so they tell an unauthenticated caller what
//! kind of session a key names.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{json, Map, Value};
use topics_server_chat::checks::global_orchestrator_session::is_global_orchestrator_session;
use topics_server_chat::checks::topics_agent_prompt::{resolve_claude_effort, topic_effort_for};
use topics_server_chat::external::chat_tools::read_chat_tools;
use topics_server_chat::external::verbatim_asks::with_person_asks;
use topics_server_chat::ports::PromptHost;
use topics_server_core::rusqlite::OptionalExtension;
use topics_server_core::{chat_evidence, dirs, js, paths, Db};
use topics_server_native_agent::subagent::types::{SubagentRow, Topic};
use topics_server_native_agent::subagent::{
    native_child_place, placeable_under_known_project, read_git_common_dir, ChildRuntime, NativeSpawn, Place, Profile, FOREGROUND_WAIT_MS,
};
use topics_server_shared::server::agent_profiles::read_agent_profiles;
use topics_server_shared::server::subagent_store as rows;
use topics_server_shared::services::agent_census::board_task_for_session;
use topics_server_shared::services::app_settings::{get_app_settings, setting_claude_effort};
use topics_server_shared::shared::claude_model_id::CLAUDE_NEWEST;
use topics_server_shared::utils::path_env::real_home;

use crate::store::native_row;
use crate::{discovery, lock, not_wired, write, Inner, Launcher, Refusal, RemoteAttempt, RemoteStart, RemoteTry, Subagents, Term};
use topics_server_agents_around::agents::subagent_launch::{resolve_subagent_launch, with_direct_work_preamble, AgentProfile, LaunchInput, SubagentLaunch};
use topics_server_agents_around::agents::subagent_seed::prompt_as_paste;
use topics_server_agents_around::terminals::terminal_bridge_send::resolve_terminal_send;
use topics_server_agents_around::terminals::terminal_suspend_key::without_suspend_key;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verb {
    Spawn,
    List,
    Send,
    Read,
    Stop,
    Wait,
}

/// One request of these routes, its parts decoded.
#[derive(Debug)]
pub struct Call {
    pub verb: Verb,
    pub parent_key: String,
    /// Empty for `spawn` and `list`.
    pub agent_id: String,
    pub query: HashMap<String, String>,
    /// `None`: the body is not JSON.
    pub body: Option<Value>,
    /// `agentAuthOk`: the request carries the daemon token.
    pub authorized: bool,
    /// The sending end of a `spawn` or a `send`, as its request proved it
    /// (`server-shared`, `message_route`).
    pub sender: Option<Value>,
}

/// `ctx.json` below 400, `ctx.errorResponse` from there up.
#[derive(Debug, PartialEq)]
pub struct Answer {
    pub status: u16,
    pub body: Value,
}

impl Answer {
    fn json(body: Value) -> Self {
        Answer { status: 200, body }
    }
    fn error(status: u16, message: impl Into<String>) -> Self {
        Answer { status, body: json!({ "error": message.into() }) }
    }
    /// A refusal that ends by itself: whoever holds a message waits it out.
    fn busy(message: impl Into<String>) -> Self {
        Answer { status: 409, body: json!({ "error": message.into(), "code": CHILD_BUSY }) }
    }
}

impl From<Refusal> for Answer {
    fn from((status, message): Refusal) -> Self {
        Answer::error(status, message)
    }
}

type Routed = Result<Answer, Answer>;

const PAUSED_MESSAGE_WAIT: &str = "its project is paused: the message to it is held and goes out by itself on Continue, do not send it again";
/// Already in line when the pause came: the line does not ask about projects, so it can still start.
const PAUSED_IN_LINE_WAIT: &str = "its project is paused; it was already in line for this machine and starts when a place frees, stop it if it must not spend";

/// A resume that meets a child still busy (409) is tried again: its turn ends by itself.
const CHILD_BUSY: &str = "child_busy";
const HELD_SEND_RETRY: Duration = Duration::from_millis(if cfg!(test) { 20 } else { 5_000 });

/// What the parent reads when a message held for its child cannot be delivered.
fn not_delivered(agent_id: &str, why: &str, input: &str) -> String {
    format!("[send_to_agent] The message you sent to sub-agent {agent_id} while the project was paused was not delivered: {why}\n\n{input}")
}

const PROJECT_PAUSED_SPAWN_REFUSAL: &str = "Refused: the project this sub-agent would work in is paused because it went over its 24-hour usage limit. \
Nothing was started. Wait for the window to fall back under the limit, or ask the person to press Continue or raise the limit in the project's menu.";

struct ParentTopic {
    id: String,
    model: Option<String>,
    provider: Option<String>,
    project_path: Option<String>,
    worktree_id: Option<String>,
    /// The chat as the native engine reads it.
    chat: Topic,
}

struct Prompting {
    claude_effort: Option<String>,
    home: PathBuf,
}

impl PromptHost for Prompting {
    fn env(&self, name: &str) -> Option<String> {
        std::env::var(name).ok()
    }
    fn home_dir(&self) -> PathBuf {
        self.home.clone()
    }
    fn warn_deprecated_env(&self, old: &str, new: &str) {
        eprintln!("[env] {old} is deprecated: use {new}");
    }
    fn setting_claude_effort(&self) -> Option<String> {
        self.claude_effort.clone()
    }
    fn effort_tiers(&self) -> Vec<String> {
        topics_server_shared::shared::effort::EFFORT_TIERS.iter().map(|s| s.to_string()).collect()
    }
    // The rest of the trait builds system prompts, which these routes do not.
    fn setting_codex_effort(&self) -> Option<String> {
        None
    }
    fn codex_efforts(&self) -> Vec<String> {
        Vec::new()
    }
    fn muse_efforts(&self) -> Vec<String> {
        Vec::new()
    }
    fn bind_loopback_note(&self) -> String {
        String::new()
    }
    fn run_script_bind_note(&self, _how: &str) -> String {
        String::new()
    }
    fn delegation_policy(&self) -> String {
        String::new()
    }
    fn has_command_shell(&self, _platform: &str) -> bool {
        false
    }
}

fn text<'a>(body: &'a Value, key: &str) -> Option<&'a str> {
    body.get(key).and_then(Value::as_str).filter(|s| !s.is_empty())
}

/// `Number(param || fallback)`.
fn number(query: &HashMap<String, String>, key: &str, fallback: f64) -> f64 {
    match query.get(key).filter(|v| !v.is_empty()) {
        None => fallback,
        Some(v) => {
            let v = v.trim_matches(topics_server_agents_around::machine::js_space);
            if v.is_empty() {
                0.0
            } else {
                v.parse().unwrap_or(f64::NAN)
            }
        }
    }
}

fn is_builtin_agent_id(id: &str) -> bool {
    id.strip_prefix('a').is_some_and(|rest| matches!(rest.len(), 16 | 17) && rest.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}

impl Inner {
    fn row(&self, id: &str) -> Option<SubagentRow> {
        self.read(|c| Ok(rows::get_subagent(c, id))).flatten().map(native_row)
    }

    fn not_found(&self, agent_id: &str) -> Answer {
        let message = if is_builtin_agent_id(agent_id) {
            format!("sub-agent not found: \"{agent_id}\" is the id of a built-in Agent tool call, not a spawn_agent agentId")
        } else if let Some(row) = self.row(agent_id) {
            format!(
                "sub-agent not found among this session's children: \"{agent_id}\" (\"{}\") was spawned by another session ({}), and only that session can drive it; spawn a new sub-agent from here instead",
                row.name, row.parent_session_key
            )
        } else {
            "sub-agent not found".into()
        };
        Answer::error(404, message)
    }

    /// The live child the caller is allowed to drive.
    fn owned_child(&self, parent_key: &str, agent_id: &str) -> Result<Option<Term>, Answer> {
        Ok(self.terminals.get(agent_id)?.filter(|c| c.parent_session_key.as_deref() == Some(parent_key)))
    }

    /// Spawned-agent ancestors of a session among the known terminals.
    fn spawned_depth(&self, sessions: &[Term], session_key: &str) -> u32 {
        let find = |id: &str| sessions.iter().find(|s| s.id == id);
        let mut depth = 0;
        let mut current = find(session_key);
        let mut seen = std::collections::HashSet::new();
        while let Some(session) = current {
            let Some(parent) = session.parent_session_key.as_deref().filter(|p| !p.is_empty()) else { break };
            if !seen.insert(session.id.as_str()) {
                break;
            }
            depth += 1;
            current = find(parent);
        }
        depth
    }

    fn limit_refusal(&self, sessions: &[Term], owner: &str, skip_memory: bool) -> Option<Answer> {
        let children: Vec<String> = sessions.iter().filter(|s| s.parent_session_key.as_deref() == Some(owner)).map(|s| s.id.clone()).collect();
        let depth = self.spawned_depth(sessions, owner);
        self.runtime.limit_refusal(owner, depth, &children, skip_memory).map(|r| Answer::error(429, r))
    }

    fn parent_topic(&self, parent_key: &str) -> Option<ParentTopic> {
        if !parent_key.starts_with("topic:") {
            return None;
        }
        self.read(|c| {
            c.query_row(
                "SELECT id, model, provider, project_path, worktree_id, color, autonomy_level, standalone FROM topics WHERE session_key = ? LIMIT 1",
                [parent_key],
                |r| {
                    let field = |i: usize| r.get::<_, Option<String>>(i).map(|v| v.filter(|s| !s.is_empty()));
                    let id: String = r.get(0)?;
                    let (model, provider, project_path, worktree_id) = (field(1)?, field(2)?, field(3)?, field(4)?);
                    let mut chat = Map::new();
                    chat.insert("id".into(), id.clone().into());
                    chat.insert("sessionKey".into(), parent_key.into());
                    let mut put = |key: &str, value: Option<String>| {
                        if let Some(value) = value {
                            chat.insert(key.into(), value.into());
                        }
                    };
                    put("projectPath", project_path.clone());
                    put("worktreeId", worktree_id.clone());
                    put("color", field(5)?);
                    put("autonomyLevel", field(6)?);
                    if r.get::<_, Option<i64>>(7)?.is_some_and(|v| v != 0) {
                        chat.insert("standalone".into(), true.into());
                    }
                    Ok(ParentTopic { id, model, provider, project_path, worktree_id, chat })
                },
            )
        })
    }

    /// `resolveTopicCwd`: the ready worktree, else the project's folder.
    fn topic_cwd(&self, topic: &ParentTopic) -> Option<String> {
        let worktree = topic.worktree_id.as_deref().and_then(|id| {
            self.read(|c| c.query_row("SELECT abs_path FROM worktrees WHERE id = ? AND status = 'ready'", [id], |r| r.get::<_, Option<String>>(0))).flatten()
        });
        if worktree.is_some() {
            return worktree;
        }
        let path = topic.project_path.as_deref()?;
        let expanded = match path.strip_prefix('~') {
            Some(rest) => format!("{}{rest}", self.home.display()),
            None => path.to_string(),
        };
        let resolved = paths::resolve(Path::new(&expanded));
        let real = paths::real_for_new_entry(&resolved)?;
        (!paths::is_secret(&paths::text(&resolved)) && !paths::is_secret(&paths::text(&real))).then(|| paths::text(&resolved))
    }

    fn launcher<'a>(&self, parent_key: &'a str, topic: Option<&'a ParentTopic>, parent: Option<&'a Term>, fallback: Option<&'a str>) -> Launcher<'a> {
        Launcher {
            parent_key,
            topic_id: topic.map(|t| t.id.as_str()).or_else(|| parent.and_then(|p| p.topic_id.as_deref())),
            parent_cwd: parent.map(|p| p.cwd.as_str()).filter(|c| !c.is_empty()),
            fallback_cwd: fallback,
        }
    }

    fn known_project(&self, path: &str) -> bool {
        self.read(|c| Ok(topics_server_shared::services::project_store::get_by_path(c, path).ok().flatten().is_some())).unwrap_or(false)
    }

    /// A paired node is online: Bun might send this child there.
    fn nodes_online(&self) -> bool {
        self.read(|c| c.query_row("SELECT COUNT(*) FROM machines WHERE status = 'online' AND COALESCE(base_url, '') <> ''", [], |r| r.get::<_, i64>(0)))
            .is_some_and(|n| n > 0)
    }

    fn launch_of(&self, body: &Value, prompt: &str, cwd: &str, topic: Option<&ParentTopic>, parent: Option<&Term>, who: &Launcher<'_>) -> Result<SubagentLaunch, Answer> {
        let profiles = read_agent_profiles(real_home(), Some(cwd))
            .into_iter()
            .map(|p| (p.name.clone(), AgentProfile { name: p.name, model: p.model, effort: p.effort, source: p.source }))
            .collect();
        let parent_model = match topic {
            Some(t) => self.runtime.chat_parent_model(t.model.as_deref(), t.provider.as_deref()),
            None => parent.and_then(|p| self.runtime.parent_transcript_model(&p.cwd, p.claude_session_id.as_deref())),
        };
        let topic_id = who.topic_id;
        let (claude_effort, topic_effort, belongs_to_task) = self
            .read(|c| {
                Ok((
                    setting_claude_effort(&get_app_settings(c)),
                    topic_effort_for(c, topic_id),
                    board_task_for_session(c, who.parent_key).ok().flatten().is_some(),
                ))
            })
            .unwrap_or_default();
        let effort = resolve_claude_effort(topic_effort.as_deref(), &Prompting { claude_effort, home: self.home.clone() });
        let task_model = self.server.task_subagent_model(cwd, who);
        let mut newest = topics_server_native_agent::access::newest_claude_id("sonnet");
        // The engine is not there yet: the newest tested id, as Bun's floor.
        if newest == "sonnet" {
            newest = CLAUDE_NEWEST.sonnet.to_string();
        }
        let input = LaunchInput {
            prompt: Some(prompt),
            call_model: body.get("model"),
            call_agent_type: body.get("agent_type").filter(|v| !v.is_null()).or_else(|| body.get("agentType")),
            call_effort: body.get("effort"),
            profiles,
            parent_model: parent_model.as_deref(),
            parent_effort: effort.as_deref(),
            belongs_to_task,
            task_subagent_model: task_model.as_deref(),
        };
        resolve_subagent_launch(&input, &newest).map_err(|e| Answer::error(400, e))
    }
}

fn engine_answer(launch: &SubagentLaunch, mut out: Value, foreground: bool, parent_key: &str) -> Answer {
    out["modelSource"] = launch.model_source.into();
    if let Some(note) = &launch.model_note {
        out["modelNote"] = note.as_str().into();
    }
    out["agentType"] = json!(launch.agent);
    out["effort"] = json!(launch.effort);
    out["notify"] = if parent_key.starts_with("topic:") { "chat" } else { "read_agent" }.into();
    out["runInBackground"] = (!foreground).into();
    Answer::json(out)
}

impl Subagents {
    /// One request of the agent routes.
    pub async fn answer(&self, call: Call) -> Answer {
        match self.route(call).await {
            Ok(answer) | Err(answer) => answer,
        }
    }

    async fn route(&self, call: Call) -> Routed {
        let inner = &self.inner;
        let key = call.parent_key.as_str();
        if inner.read(|c| Ok(is_global_orchestrator_session(c, key))).unwrap_or(false) {
            return Err(Answer::error(403, "global coordinator sessions cannot spawn, send to, read, or stop sub-agents"));
        }
        // Whether it has a list cannot be told: refused, not let through.
        let limited = inner.db.read_blocking(|c| read_chat_tools(Some(c), key)).map(|l| l.is_some()).unwrap_or_else(|error| {
            eprintln!("[agents] the tool list of {key} cannot be read: {error}");
            true
        });
        if limited {
            return Err(Answer::error(403, "a chat with a limited list of tools cannot use sub-agents"));
        }
        if !call.authorized {
            return Err(Answer::error(401, "unauthorized"));
        }
        match call.verb {
            Verb::Spawn => self.spawn(&call).await,
            Verb::List => self.list(&call),
            Verb::Send => self.send(&call).await,
            Verb::Read => self.read_child(&call).await,
            Verb::Wait => self.wait(&call).await,
            Verb::Stop => self.stop(&call).await,
        }
    }

    async fn spawn(&self, call: &Call) -> Routed {
        let inner = &self.inner;
        let key = call.parent_key.as_str();
        let codex = inner
            .read(|c| {
                c.query_row("SELECT provider, mcp_policy FROM topics WHERE session_key = ? LIMIT 1", [key], |r| {
                    Ok(r.get::<_, Option<String>>(0)?.as_deref() == Some("codex") && r.get::<_, Option<String>>(1)?.as_deref() == Some("bridge-only"))
                })
            })
            .unwrap_or(false);
        if codex {
            return Err(Answer::error(403, "Codex bridge-only sessions cannot spawn Claude sub-agents"));
        }
        // Bun reads `body.prompt` of a `null` when the body is not JSON, and throws.
        let Some(body) = &call.body else { return Err(Answer::error(500, "Internal server error")) };
        let Some(prompt) = text(body, "prompt") else { return Err(Answer::error(400, "prompt (string) is required")) };
        let sessions = inner.terminals.list()?;
        let parent = sessions.iter().find(|s| s.id == key);
        let topic = inner.parent_topic(key);
        let topic_cwd = topic.as_ref().and_then(|t| inner.topic_cwd(t));
        let explicit_cwd = text(body, "cwd");
        let home = std::env::var("HOME").ok().filter(|h| !h.is_empty());
        let mut cwd = explicit_cwd
            .map(str::to_string)
            .or_else(|| parent.map(|p| p.cwd.clone()).filter(|c| !c.is_empty()))
            .or_else(|| topic_cwd.clone())
            .or(home)
            .unwrap_or_else(|| "/".into());
        if !Path::new(&cwd).exists() {
            return Err(Answer::error(400, format!("working directory does not exist: {cwd}")));
        }
        // The project quota brake, before any worktree or process is paid for.
        let launcher_cwd = parent.map(|p| p.cwd.clone()).or_else(|| topic_cwd.clone()).unwrap_or_else(|| cwd.clone());
        let who = inner.launcher(key, topic.as_ref(), parent, Some(&launcher_cwd));
        let gate = inner.server.launch_gate("agent-spawn", &who, Some(&cwd));
        if !gate.allowed {
            return Err(Answer::error(429, gate.message.unwrap_or_else(|| PROJECT_PAUSED_SPAWN_REFUSAL.into())));
        }
        if explicit_cwd.is_some_and(|folder| !inner.server.folder_allowed(folder)) {
            return Err(Answer::error(429, PROJECT_PAUSED_SPAWN_REFUSAL));
        }
        let launch = inner.launch_of(body, prompt, &cwd, topic.as_ref(), parent, &who)?;
        let mandate = with_direct_work_preamble(prompt, launch.agent.as_deref());
        // The paraphrased mandate travels with the person's own words (SUBAGENT-PERSON-WORDS-01).
        // Fail-open: an unreadable row never blocks a spawn.
        let prompt = inner
            .db
            .read_blocking(|c| {
                let task = board_task_for_session(c, key)?.map(|t| t.task_id);
                with_person_asks(c, key, &mandate, js::now_ms(), task.as_deref())
            })
            .unwrap_or_else(|error| {
                eprintln!("[spawn] the person's words were not read: {error}");
                mandate.clone()
            });
        if let Some(refusal) = inner.limit_refusal(&sessions, key, true) {
            return Err(refusal);
        }
        // The board's cap and the machine budget: refused only if no paired node takes
        // the child either.
        let cap_refusal = match inner.server.board_refusal(key)? {
            Some((status, message)) if message.starts_with("sub-agent depth") => return Err(Answer::error(status, message)),
            refusal => refusal,
        };
        let worktree = text(body, "isolation") == Some("worktree");
        let asked = body.get("runtime");
        let asked_text = asked.and_then(Value::as_str);
        let machine = text(body, "machine");
        // An explicit "node" is never answered with a child of this machine: it
        // starts there or says why not.
        let refused = |status, why: &str| Answer::error(status, format!("Failed to start sub-agent on a node: machine \"node\" cannot be honoured: {why}"));
        if machine == Some("node") && asked_text == Some("claude-code") {
            return Err(refused(502, "runtime \"claude-code\" opens a PTY on this machine: no CLI road on a node yet"));
        }
        // A node run: never for a CLI or an unknown runtime.
        let may_leave = asked.is_none_or(Value::is_null) || asked_text == Some("topics");
        let remote = inner.server.remote_children().filter(|_| may_leave);
        let mut stayed = String::new();
        let attempt = |blocked: Option<String>| RemoteAttempt {
            parent_session_key: key.into(),
            cwd: cwd.clone(),
            prompt: prompt.clone(),
            name: text(body, "name").map(str::to_string),
            model: launch.model.clone(),
            effort: launch.effort.clone(),
            agent_type: launch.agent.clone(),
            machine: machine.filter(|m| matches!(*m, "local" | "node")).map(str::to_string),
            runtime_reason: if asked_text == Some("topics") { "asked" } else { "default" }.into(),
            isolated: worktree,
            blocked,
        };
        // One shot and polled, never waited on like a local PTY: always in the background.
        let on_node = |child: RemoteStart| {
            let child_cwd = (!worktree).then(|| cwd.clone());
            engine_answer(&launch, json!({ "agentId": child.agent_id, "name": child.name, "cwd": child_cwd, "branch": child.branch, "runtime": "topics", "model": launch.model, "machine": child.machine }), false, key)
        };
        let failed = |(status, why): Refusal| Answer::error(status, format!("Failed to start sub-agent on a node: {why}"));
        if !worktree || machine == Some("node") {
            if let Some(remote) = &remote {
                match remote.try_spawn(attempt(None)).await.map_err(failed)? {
                    RemoteTry::Started(child) => return Ok(on_node(child)),
                    RemoteTry::Stayed(why) => stayed = why,
                }
            } else if may_leave {
                let is_repo = Path::new(&cwd).ancestors().any(|d| d.join(".git").exists());
                if machine == Some("node") && !is_repo {
                    return Err(refused(502, "cwd is not a git repository: a node has nothing to clone or push"));
                }
                if machine == Some("node") && !inner.nodes_online() {
                    return Err(refused(502, "no node is online (no paired node with a free seat)"));
                }
                if machine != Some("local") && inner.nodes_online() && is_repo {
                    return Err(not_wired("server-nodes::spawn_remote_child (a paired node is online)").into());
                }
            }
        }
        // From here the child runs on this machine, unless this machine cannot start it
        // now (SUBAGENT-42): then a node is asked again, on the mandate alone.
        let full = cap_refusal.as_ref().map(|(_, why)| why.clone()).or_else(|| inner.server.machine_full());
        if let (Some(why), None, Some(remote)) = (&full, machine, &remote) {
            match remote.try_spawn(attempt(Some(why.clone()))).await.map_err(failed)? {
                RemoteTry::Started(child) => return Ok(on_node(child)),
                RemoteTry::Stayed(why) => stayed = why,
            }
        }
        if let Some((status, message)) = cap_refusal {
            return Err(Answer::error(status, message));
        }
        if let Some(refusal) = inner.limit_refusal(&sessions, key, false) {
            if let (None, None, Some(remote)) = (&full, machine, &remote) {
                if let RemoteTry::Started(child) = remote.try_spawn(attempt(Some("this machine has no memory for it".into()))).await.map_err(failed)? {
                    return Ok(on_node(child));
                }
            }
            return Err(refusal);
        }
        let natives = inner.server.natives();
        let cli = asked_text == Some("claude-code");
        let known = |p: &str| inner.known_project(p);
        let available = !cli && natives.as_ref().is_some_and(|n| n.available());
        let choice = topics_server_native_agent::subagent::child_runtime_for(asked, available, || {
            if worktree {
                return Place::default();
            }
            let placeable = |p: &str| placeable_under_known_project(p, &known, &read_git_common_dir);
            native_child_place(explicit_cwd, topic.as_ref().map(|t| &t.chat), parent.map(|p| p.cwd.as_str()), &placeable)
        });
        let mut place = match choice {
            ChildRuntime::Cli => None,
            ChildRuntime::Engine(place) => Some(place),
            ChildRuntime::Refused { status: 503, .. } if natives.is_none() => {
                return Err(not_wired("server-native-agent::NativeSubagents (pass runtime:\"claude-code\" to start a CLI)").into())
            }
            ChildRuntime::Refused { status, error } => return Err(Answer::error(status, error)),
        };
        let mut branch: Option<String> = None;
        if worktree {
            let from = [explicit_cwd, parent.map(|p| p.cwd.as_str()), topic_cwd.as_deref()];
            let candidates = from.into_iter().flatten().filter(|c| !c.is_empty()).map(str::to_string).collect();
            let made = inner.server.isolated_checkout(candidates).await?;
            // A native child's chat keeps the project for the sidebar and works in the checkout.
            place = place.map(|_| Place { project_path: made.project_path, worktree_id: Some(made.worktree_id), outside_cwd: None });
            (cwd, branch) = (made.path, made.branch);
        }
        let id = uuid::Uuid::new_v4().to_string();
        let chosen = text(body, "name");
        let name = chosen.map(str::to_string).unwrap_or_else(|| format!("agent {}", id.get(..8).unwrap_or(&id)));
        let foreground = ["run_in_background", "runInBackground"].iter().any(|k| body.get(*k) == Some(&Value::Bool(false)));
        let snippet = discovery::normalize_prompt_snippet(&prompt);
        if let (Some(place), Some(natives)) = (place, natives) {
            let profile = launch.agent.as_deref().and_then(|a| read_agent_profiles(real_home(), Some(&cwd)).into_iter().find(|p| p.name == a));
            let engine = natives.engine_launch_of(profile.map(|p| Profile { path: p.path, tools: p.tools }).as_ref(), launch.model.as_deref());
            if foreground {
                inner.runtime.hold_foreground(&id, key, FOREGROUND_WAIT_MS + 60_000);
            }
            let spawn = NativeSpawn {
                id: id.clone(),
                parent_session_key: key.into(),
                name: name.clone(),
                prompt: match &place.outside_cwd {
                    Some(outside) if !outside.is_empty() => topics_server_native_agent::subagent::outside_cwd_preamble(outside) + &prompt,
                    _ => prompt.clone(),
                },
                cwd: cwd.clone(),
                parent_topic: topic.map(|t| t.chat),
                project_path: place.project_path,
                worktree_id: place.worktree_id,
                branch: branch.clone(),
                model: engine.model.clone(),
                effort: launch.effort.clone(),
                agent_type: launch.agent.clone(),
                instructions: engine.instructions,
                tools: engine.tools,
                prompt_snippet: Some(snippet),
                runtime_reason: Some(if asked_text == Some("topics") { "asked" } else { "default" }.into()),
                migrate: false,
                sender: call.sender.clone(),
            };
            return match natives.spawn_native_child(&spawn) {
                Ok((session_key, chat)) => {
                    if machine == Some("local") {
                        pin_local(&inner.db, &id);
                    }
                    let mut said = json!({ "agentId": id, "name": name, "cwd": cwd, "branch": branch, "runtime": "topics", "sessionKey": session_key, "topicId": chat.get("id"), "model": engine.model, "machine": "local" });
                    if let Some(waiting) = inner.server.load_wait(&session_key) {
                        let why = if stayed.is_empty() { waiting } else { format!("{waiting} (not moved to a node: {stayed})") };
                        said["waiting"] = why.into();
                    }
                    Ok(engine_answer(&launch, said, foreground, key))
                }
                Err(error) => {
                    inner.runtime.release_foreground(&id);
                    Err(Answer::error(502, format!("Failed to spawn sub-agent: {}", error.message)))
                }
            };
        }
        // A name the parent chose is owned like a person's rename.
        let request = json!({
            "id": id, "name": name, "cwd": cwd, "cols": 120, "rows": 30, "sessionType": "claude-code", "skipPermissions": true,
            "parentSessionKey": key, "nameSource": if chosen.is_some() { "user" } else { "default" },
            "launch": { "model": launch.model, "agent": launch.agent, "effort": launch.effort },
        });
        let session = inner.terminals.create(request).await.map_err(|(status, message)| match status {
            501 => Answer::error(501, message),
            _ => Answer::error(502, format!("Failed to spawn sub-agent: {message}")),
        })?;
        cwd = session.cwd.clone();
        let fingerprint = discovery::normalize_prompt_snippet(&without_suspend_key(Some(&session.session_type), &prompt));
        inner.terminals.set_prompt_snippet(&id, &fingerprint);
        // The row that outlives the terminal: launch, name, limits, resume.
        let at = if session.created_at.is_empty() { js::iso_time(js::now_ms()) } else { session.created_at.clone() };
        let row = rows::NewSubagent {
            id: id.clone(),
            parent_session_key: key.into(),
            name,
            model: launch.model.clone(),
            agent_type: launch.agent.clone(),
            effort: launch.effort.clone(),
            prompt_snippet: Some(fingerprint),
            cwd: cwd.clone(),
            branch: branch.clone(),
            claude_session_id: session.claude_session_id.clone(),
            created_at: at.clone(),
            // Only a CLI the call asked for stays on the CLI when resumed.
            runtime_reason: Some("asked".into()),
            ..Default::default()
        };
        let server = inner.server.clone();
        write(&inner.db, &tokio::runtime::Handle::current(), move |c| {
            struct Quiet;
            impl topics_server_shared::ports::SubagentWaitEvents for Quiet {
                fn note_subagent_wait_changed(&self, _: Option<&str>) {}
            }
            rows::insert_subagent(c, &Quiet, &row, &at);
            crate::estimate::write_estimate(c, &row.id, row.runtime.as_deref());
            Ok(())
        });
        server.wait_changed(key);
        inner.runtime.note_child_seeded(&id, false);
        if foreground {
            inner.runtime.hold_foreground(&id, key, FOREGROUND_WAIT_MS + 60_000);
        }
        inner.terminals.broadcast_sessions();
        // A CLI child of a chat has no Topics context: it is told the launcher's folder here, after the
        // prompt, so the fingerprint above still matches.
        let seeded = match evidence_line(&inner.db, key) {
            Some(line) => format!("{prompt}\n\n{line}"),
            None => prompt,
        };
        tokio::spawn(inner.clone().seed_prompt(id.clone(), seeded, None));
        tokio::spawn(inner.clone().capture_session_id(id.clone()));
        Ok(engine_answer(
            &launch,
            json!({ "agentId": id, "name": session.name, "cwd": cwd, "branch": branch, "runtime": "claude-code", "model": launch.model, "machine": "local" }),
            foreground,
            key,
        ))
    }

    fn list(&self, call: &Call) -> Routed {
        let inner = &self.inner;
        let key = call.parent_key.as_str();
        let machine_of = |id: Option<&str>| -> String {
            match id.filter(|i| !i.is_empty()) {
                Some(id) => inner
                    .read(|c| c.query_row("SELECT name FROM machines WHERE id = ?", [id], |r| r.get::<_, String>(0)))
                    .unwrap_or_else(|| id.to_string()),
                None => "local".into(),
            }
        };
        let mut live: Vec<Value> = Vec::new();
        for s in inner.terminals.list()?.iter().filter(|s| s.parent_session_key.as_deref() == Some(key)) {
            let child = inner.child_ref(s);
            live.push(json!({
                "agentId": s.id, "machine": "local", "name": inner.row(&s.id).map_or_else(|| s.name.clone(), |r| r.name), "cwd": s.cwd,
                "branch": inner.branch_of(&s.cwd), "claudeSessionId": child.claude_session_id.filter(|i| !i.is_empty()), "busy": s.busy,
                "state": "running", "phase": inner.runtime.child_phase(&s.id),
            }));
        }
        let running = inner.read(|c| Ok(rows::running_subagents(c, Some(key)))).unwrap_or_default();
        match inner.server.natives() {
            Some(natives) => {
                for a in natives.live_native_children(key) {
                    let machine = machine_of(a.remote_machine_id.as_deref());
                    let mut entry = serde_json::to_value(&a).unwrap_or_default();
                    if let Some(entry) = entry.as_object_mut() {
                        entry.remove("remoteMachineId");
                        entry.insert("machine".into(), machine.into());
                    }
                    live.push(entry);
                }
            }
            None if running.iter().any(|r| r.runtime == "topics" && r.remote_machine_id.is_none()) => {
                return Err(not_wired("server-native-agent::NativeSubagents (this session has native children)").into());
            }
            None => {}
        }
        // A child running on a node has no PTY here: only its row says it is alive.
        for r in &running {
            let remote = r.remote_machine_id.as_deref().filter(|m| !m.is_empty());
            if remote.is_none() || live.iter().any(|a| a["agentId"] == r.id.as_str()) {
                continue;
            }
            let mut entry = json!({ "agentId": r.id, "machine": machine_of(remote), "name": r.name, "cwd": r.cwd, "branch": r.branch, "claudeSessionId": null, "busy": true, "state": "running", "phase": null });
            if let Some(since) = inner.read(|c| Ok(rows::remote_silent_since(c, &r.id))).flatten() {
                entry["waiting"] = crate::waiting_for_node(&machine_of(remote), since, js::now_ms()).into();
            }
            live.push(entry);
        }
        // Ended children stay listed for 24 hours: `send_to_agent` brings them back.
        let alive: Vec<String> = live.iter().filter_map(|a| a["agentId"].as_str().map(str::to_string)).collect();
        for r in inner.read(|c| Ok(rows::ended_subagents(c, key, js::now_ms()))).unwrap_or_default() {
            if alive.contains(&r.id) {
                continue;
            }
            live.push(json!({
                "agentId": r.id, "machine": machine_of(r.remote_machine_id.as_deref()), "name": r.name, "cwd": r.cwd, "branch": r.branch,
                "claudeSessionId": r.claude_session_id, "busy": false, "state": r.state, "phase": null,
            }));
        }
        // A child held for a paused project or for load is said as held, so its parent
        // does not start it again. The pause is said first: "the computer is full" hid a
        // paused project for half an hour.
        let launcher_paused = {
            let parent = inner.terminals.get(key)?;
            let topic = inner.parent_topic(key);
            let who = inner.launcher(key, topic.as_ref(), parent.as_ref(), None);
            inner.server.pause_stops_send(inner.server.project_of_launcher(&who).as_deref())
        };
        for child in &mut live {
            let load = child["sessionKey"].as_str().or(child["agentId"].as_str()).and_then(|s| inner.server.load_wait(s));
            let held = child["agentId"].as_str().is_some_and(|id| lock(&inner.held_sends).contains_key(id));
            let waiting = if held {
                Some(PAUSED_MESSAGE_WAIT.to_string())
            } else {
                load.map(|load| {
                    let project = child["cwd"].as_str().and_then(|cwd| inner.server.project_of_folder(cwd));
                    if launcher_paused || inner.server.pause_stops_send(project.as_deref()) { PAUSED_IN_LINE_WAIT.to_string() } else { load }
                })
            };
            if let Some(waiting) = waiting {
                child["waiting"] = waiting.into();
            }
        }
        Ok(Answer::json(json!({ "agents": live })))
    }

    async fn send(&self, call: &Call) -> Routed {
        let inner = &self.inner;
        let (key, agent_id) = (call.parent_key.as_str(), call.agent_id.as_str());
        let Some(body) = &call.body else { return Err(Answer::error(500, "Internal server error")) };
        let input = body.get("input").and_then(Value::as_str).or_else(|| body.get("text").and_then(Value::as_str)).unwrap_or("");
        let row = inner.row(agent_id);
        // A message wakes a child, a turn no person typed: the quota brake applies.
        // Both projects are asked, as at spawn: the caller's, and the one the child
        // works in (a coordinator with no project spends the latter's day).
        if !input.is_empty() {
            let owned = row.as_ref().is_some_and(|r| r.parent_session_key == key) || inner.owned_child(key, agent_id)?.is_some();
            // A native child takes a message from any session, so it is braked for any.
            let target = row.as_ref().filter(|r| owned || (r.runtime == "topics" && r.remote_machine_id.is_none()));
            let mut paused = None;
            if owned {
                let parent = inner.terminals.get(key)?;
                let topic = inner.parent_topic(key);
                let who = inner.launcher(key, topic.as_ref(), parent.as_ref(), None);
                let gate = inner.server.launch_gate("child-send", &who, row.as_ref().map(|r| r.cwd.as_str()));
                // Past the weekly budget nothing would release a held message before the week turns.
                if gate.reason.as_deref() == Some("project-over-budget") {
                    return Err(Answer::error(429, gate.message.unwrap_or_else(|| "In pausa: budget settimanale del progetto".into()))); // allow-italian: the sentence of Bun
                }
                if !gate.allowed {
                    paused = inner.server.project_of_launcher(&who);
                }
            }
            // Held under the project that stops it, so that project's «Continue» releases it.
            if paused.is_none() {
                paused = target
                    .and_then(|r| inner.server.project_of_folder(&r.cwd))
                    .filter(|project| inner.server.pause_stops_send(Some(project)));
            }
            if let Some(project) = paused {
                return self.hold_send(call, &project, input);
            }
        }
        if let Some(row) = &row {
            if row.remote_machine_id.is_some() && row.remote_run_id.is_some() {
                if row.parent_session_key != key {
                    return Err(inner.not_found(agent_id));
                }
                // The unblock a ceiling refusal points at: a chat whose children all ran on nodes has no other id.
                let mut raised = None;
                if body.get("raiseCap") == Some(&Value::Bool(true)) {
                    let Some(natives) = inner.server.natives() else { return Err(not_wired("server-native-agent::NativeSubagents").into()) };
                    let steps = natives.spend().raise(key).await.map_err(|e| Answer::error(500, e.to_string()))?;
                    raised = Some(steps > 0);
                    if input.is_empty() || row.state == "running" {
                        return Ok(Answer::json(json!({ "ok": true, "sent": 0, "raised": steps > 0 })));
                    }
                }
                if input.is_empty() {
                    return Err(Answer::error(400, "input (string) is required"));
                }
                // A node run takes no input mid-run; once over, a follow-up starts a new one.
                if row.state != "running" {
                    // The run is the node's: its slots hold it, not this machine's memory.
                    if let Some(refusal) = inner.limit_refusal(&inner.terminals.list()?, key, true) {
                        return Err(refusal);
                    }
                }
                let Some(remote) = inner.server.remote_children() else { return Err(not_wired("server-fleet::machines (the node client)").into()) };
                let (machine, note) = remote.follow_up(row.clone(), input.to_string()).await.map_err(|(status, error)| Answer::error(status, format!("cannot resume sub-agent \"{}\": {error}", row.name)))?;
                let mut out = json!({ "ok": true, "sent": input.len(), "resumed": true, "machine": machine });
                if let Some(note) = note {
                    out["note"] = note.into();
                }
                if let Some(raised) = raised {
                    out["raised"] = raised.into();
                }
                return Ok(Answer::json(out));
            }
            if row.runtime == "topics" {
                // Any session may resume it: a native child is a chat anyone can write into.
                if input.is_empty() {
                    return Err(Answer::error(400, "input (string) is required"));
                }
                if let Some(waiting) = row.session_key.as_deref().and_then(|s| inner.server.load_wait(s)) {
                    return Err(Answer::busy(format!("sub-agent \"{}\" is {waiting}", row.name)));
                }
                let Some(natives) = inner.server.natives() else { return Err(not_wired("server-native-agent::NativeSubagents").into()) };
                let owner = row.parent_session_key.as_str();
                let adopted = inner.read(|c| Ok(rows::is_adopted_subagent(c, &row.id))).unwrap_or(false);
                if row.state != "running" && !adopted {
                    self.resumable(row)?;
                    if let Some(refusal) = inner.limit_refusal(&inner.terminals.list()?, owner, false) {
                        return Err(refusal);
                    }
                }
                if body.get("raiseCap") == Some(&Value::Bool(true)) {
                    if let Err(error) = natives.spend().raise(owner).await {
                        return Err(Answer::error(500, error.to_string()));
                    }
                }
                let sent = natives.send_to_native_child(row, input, call.sender.as_ref()).await.map_err(|(status, error)| match status {
                    409 => Answer::busy(error),
                    _ => Answer::error(status, error),
                })?;
                let mut out = json!({ "ok": true, "sent": input.len() });
                if sent.resumed {
                    out["resumed"] = true.into();
                }
                if sent.queued {
                    out["queued"] = true.into();
                    out["note"] = "It is in line for a place on the machine and starts by itself: do not send it again".into();
                }
                if owner != key {
                    out["wakes"] = owner.into();
                }
                return Ok(Answer::json(out));
            }
        }
        let Some(child) = inner.owned_child(key, agent_id)? else { return self.resume(call, row, input).await };
        if input.is_empty() {
            return Err(Answer::error(400, "input (string) is required"));
        }
        let send = resolve_terminal_send(Some(&child.session_type), input);
        if send.dropped {
            return Ok(Answer::json(json!({ "ok": false, "dropped": true, "sent": 0 })));
        }
        // As a paste into a Claude TUI, like the seed. A text long enough to have
        // been wrapped already is wrapped again, without the inner ESCs: as in Bun.
        let claude_tui = matches!(child.session_type.as_str(), "claude-code" | "claude-code-team");
        let data = if claude_tui { prompt_as_paste(&send.data) } else { send.data.clone() };
        inner.terminals.write(&child.id, data).await?;
        // Enter as a frame of its own, so the TUI acts on the line.
        tokio::time::sleep(Duration::from_millis(120)).await;
        inner.terminals.write(&child.id, "\r".into()).await?;
        inner.runtime.note_child_steered(&child.id);
        Ok(Answer::json(json!({ "ok": true, "sent": send.sent })))
    }

    /// The message waits in memory under its child and goes out on «Continue», through
    /// this same route; a restart drops it. Several are one send, in order.
    fn hold_send(&self, call: &Call, project_id: &str, input: &str) -> Routed {
        let inner = &self.inner;
        lock(&inner.held_sends).entry(call.agent_id.clone()).or_default().push(input.to_string());
        let (me, parent_key, agent_id) = (Subagents { inner: inner.clone() }, call.parent_key.clone(), call.agent_id.clone());
        let (authorized, sender) = (call.authorized, call.sender.clone());
        let handle = tokio::runtime::Handle::current();
        let again = Box::new(move || {
            handle.spawn(async move {
                let Some(inputs) = lock(&me.inner.held_sends).remove(&agent_id) else { return };
                let joined = inputs.join("\n\n");
                // A busy child ends its turn by itself: the message waits for it,
                // however long. Any other refusal is told to the parent.
                loop {
                    let call = Call { verb: Verb::Send, parent_key: parent_key.clone(), agent_id: agent_id.clone(), query: HashMap::new(), body: Some(json!({ "input": joined })), authorized, sender: sender.clone() };
                    let answer = me.answer(call).await;
                    if answer.status == 409 && answer.body["code"] == CHILD_BUSY {
                        tokio::time::sleep(HELD_SEND_RETRY).await;
                        continue;
                    }
                    if answer.status >= 400 {
                        eprintln!("[held-child-send] {agent_id}: the resumed message was refused (HTTP {})", answer.status);
                        me.inner.server.tell_parent(&parent_key, not_delivered(&agent_id, answer.body["error"].as_str().unwrap_or_default(), &joined));
                    }
                    return;
                }
            });
        });
        if !inner.server.hold_until_resumed(project_id, &format!("child-send:{}", call.agent_id), again) {
            lock(&inner.held_sends).remove(&call.agent_id);
            return Err(not_wired("server-chat::HeldTurns (the project is paused, the message was not sent)").into());
        }
        Ok(Answer { status: 202, body: json!({ "ok": true, "held": true, "code": "project_paused", "sent": 0 }) })
    }

    fn resumable(&self, row: &SubagentRow) -> Result<(), Answer> {
        let verdict = rows::resume_verdict(&row.state, &row.runtime, row.claude_session_id.as_deref(), row.ended_at.as_deref(), js::now_ms());
        if verdict.ok {
            return Ok(());
        }
        Err(Answer::error(verdict.status.unwrap_or(409), format!("cannot resume sub-agent \"{}\": {}", row.name, verdict.reason.unwrap_or_default())))
    }

    /// A retired, stopped or lost child of this parent comes back with `--resume`.
    async fn resume(&self, call: &Call, row: Option<SubagentRow>, input: &str) -> Routed {
        let inner = &self.inner;
        let (key, agent_id) = (call.parent_key.as_str(), call.agent_id.as_str());
        let Some(row) = row.filter(|r| r.parent_session_key == key) else { return Err(inner.not_found(agent_id)) };
        if input.is_empty() {
            return Err(Answer::error(400, "input (string) is required"));
        }
        let send = resolve_terminal_send(Some("claude-code"), input);
        if send.dropped {
            return Ok(Answer::json(json!({ "ok": false, "dropped": true, "sent": 0 })));
        }
        self.resumable(&row)?;
        let sessions = inner.terminals.list()?;
        if let Some(refusal) = inner.limit_refusal(&sessions, key, false) {
            return Err(refusal);
        }
        // One resume at a time: two racing would bring the child back twice.
        if !lock(&inner.resuming).insert(row.id.clone()) {
            return Err(Answer::busy(format!("sub-agent \"{}\" is already being resumed: its result will arrive by itself", row.name)));
        }
        let answer = self.bring_back(call, &row, input, send.data, send.sent, &sessions).await;
        lock(&inner.resuming).remove(&row.id);
        answer
    }

    async fn bring_back(&self, call: &Call, row: &SubagentRow, input: &str, data: String, sent: usize, sessions: &[Term]) -> Routed {
        let inner = &self.inner;
        let key = call.parent_key.as_str();
        // A child born on the CLI comes back on the engine when it can.
        if let Some(natives) = inner.server.natives() {
            let parent_cwd = sessions.iter().find(|s| s.id == key).map(|s| s.cwd.clone());
            let chat = inner.parent_topic(key).map(|t| t.chat);
            let known = |p: &str| placeable_under_known_project(p, &|x| inner.known_project(x), &read_git_common_dir);
            let profile_of = |cwd: &str, agent: &str| {
                read_agent_profiles(real_home(), Some(cwd)).into_iter().find(|p| p.name == agent).map(|p| Profile { path: p.path, tools: p.tools })
            };
            if let Some(session_key) = natives.move_cli_child_to_engine(row, &data, chat, parent_cwd.as_deref(), &known, &profile_of, call.sender.as_ref()).await {
                return Ok(Answer::json(json!({ "ok": true, "sent": sent, "resumed": true, "runtime": "topics", "sessionKey": session_key })));
            }
        }
        let failed = |message: String| Answer::error(502, format!("Failed to resume sub-agent: {message}"));
        let request = json!({
            "id": row.id, "name": row.name, "cwd": row.cwd, "cols": 120, "rows": 30, "sessionType": "claude-code", "skipPermissions": true,
            "claudeSessionId": row.claude_session_id, "parentSessionKey": key, "nameSource": "user",
        });
        inner.terminals.create(request).await.map_err(|(_, message)| failed(message))?;
        // Running again: its next exit is news.
        lock(&inner.stopped_here).remove(&row.id);
        let id = row.id.clone();
        write(&inner.db, &tokio::runtime::Handle::current(), move |c| c.execute("UPDATE terminal_sessions SET status = 'active' WHERE id = ?", [id]));
        inner.runtime.note_child_seeded(&row.id, true);
        inner.terminals.broadcast_sessions();
        let fingerprint = discovery::normalize_prompt_snippet(&without_suspend_key(Some("claude-code"), input));
        tokio::spawn(inner.clone().seed_prompt(row.id.clone(), data, Some(fingerprint)));
        Ok(Answer::json(json!({ "ok": true, "sent": sent, "resumed": true })))
    }

    async fn read_child(&self, call: &Call) -> Routed {
        let inner = &self.inner;
        let (key, agent_id) = (call.parent_key.as_str(), call.agent_id.as_str());
        let row = inner.row(agent_id);
        let since = number(&call.query, "since", 0.0);
        if let Some(row) = &row {
            if row.remote_machine_id.is_some() && row.remote_run_id.is_some() {
                if row.parent_session_key != key {
                    return Err(inner.not_found(agent_id));
                }
                let Some(remote) = inner.server.remote_children() else { return Err(not_wired("server-nodes::read_remote_child").into()) };
                return Ok(Answer::json(remote.read(row.clone(), since).await?));
            }
            if row.runtime == "topics" {
                // Read only: whoever resumed it from elsewhere can follow it.
                let Some(natives) = inner.server.natives() else { return Err(not_wired("server-native-agent::NativeSubagents").into()) };
                return Ok(Answer::json(serde_json::to_value(natives.read_native_child_output(row, since)).unwrap_or_default()));
            }
        }
        let (id, cwd, session) = match inner.owned_child(key, agent_id)? {
            Some(term) => {
                let child = inner.child_ref(&term);
                (child.id, child.cwd, child.claude_session_id)
            }
            // An ended child of this parent: its transcript is still read.
            None => match row.filter(|r| r.parent_session_key == key) {
                Some(row) => (row.id, row.cwd, row.claude_session_id),
                None => return Err(inner.not_found(agent_id)),
            },
        };
        let buffer = async { inner.terminals.buffer(&id).await.unwrap_or_default() };
        let output = inner.runtime.read_agent_output(&cwd, session.as_deref(), since, buffer).await;
        Ok(Answer::json(serde_json::to_value(output).unwrap_or_default()))
    }

    async fn wait(&self, call: &Call) -> Routed {
        let inner = &self.inner;
        let (key, agent_id) = (call.parent_key.as_str(), call.agent_id.as_str());
        if inner.owned_child(key, agent_id)?.is_none() && inner.row(agent_id).is_none_or(|r| r.parent_session_key != key) {
            return Err(inner.not_found(agent_id));
        }
        if call.query.get("release").map(String::as_str) == Some("1") {
            inner.runtime.release_foreground(agent_id);
            return Ok(Answer::json(json!({ "status": "running", "agentId": agent_id })));
        }
        // `Math.min(Math.max(NaN, …))` stays NaN, and a NaN timeout fires at once.
        let asked = number(&call.query, "legMs", 25_000.0);
        let leg = if asked.is_nan() { 0 } else { asked.clamp(100.0, 60_000.0) as u64 };
        let leg = inner.runtime.wait_foreground_leg(agent_id, leg, None).await;
        let mut out = json!({ "agentId": agent_id });
        if let (Some(out), Ok(Value::Object(leg))) = (out.as_object_mut(), serde_json::to_value(leg)) {
            out.extend(leg);
        }
        Ok(Answer::json(out))
    }

    async fn stop(&self, call: &Call) -> Routed {
        let inner = &self.inner;
        let (key, agent_id) = (call.parent_key.as_str(), call.agent_id.as_str());
        let row = inner.row(agent_id);
        if let Some(row) = &row {
            if row.remote_machine_id.is_some() && row.remote_run_id.is_some() {
                if row.parent_session_key != key {
                    return Err(inner.not_found(agent_id));
                }
                let Some(remote) = inner.server.remote_children() else { return Err(not_wired("server-nodes::cancel_run").into()) };
                remote.stop(row.clone()).await;
                return Ok(Answer::json(json!({ "ok": true, "branch": row.branch })));
            }
            if row.runtime == "topics" {
                if row.parent_session_key != key {
                    return Err(inner.not_found(agent_id));
                }
                let Some(natives) = inner.server.natives() else { return Err(not_wired("server-native-agent::NativeSubagents").into()) };
                // An adopted chat is stopped, never archived.
                let adopted = inner.read(|c| Ok(rows::is_adopted_subagent(c, &row.id))).unwrap_or(false);
                natives.stop_native_child(row, !adopted).await.map_err(|e| Answer::error(500, e.message))?;
                return Ok(Answer::json(json!({ "ok": true, "branch": row.branch })));
            }
        }
        if let Some(child) = inner.owned_child(key, agent_id)? {
            let branch = self.stop_live_child(&child).await;
            return Ok(Answer::json(json!({ "ok": true, "branch": branch })));
        }
        // A retired child has no process: stopping it only closes its row.
        match row.filter(|r| r.parent_session_key == key && r.state == "retired") {
            Some(row) => {
                self.close_row(&row.id);
                Ok(Answer::json(json!({ "ok": true, "branch": row.branch })))
            }
            None => Err(inner.not_found(agent_id)),
        }
    }

    pub(crate) fn close_row(&self, id: &str) {
        use topics_server_native_agent::ports::SubagentStore as _;
        let store = crate::store::Store { db: self.inner.db.clone(), handle: tokio::runtime::Handle::current(), server: self.inner.server.clone() };
        store.set_state(id, "stopped");
    }

    /// `stopLiveCliChild`: the PTY goes, its turn is reported as stopped by the
    /// parent. Returns its branch, read before the kill.
    async fn stop_live_child(&self, child: &Term) -> Option<String> {
        let inner = &self.inner;
        let branch = inner.branch_of(&child.cwd);
        lock(&inner.stopped_here).insert(child.id.clone());
        // Before the close, so an exit notice of the terminal cannot report it as its own end.
        inner.runtime.report_child_end(inner.child_ref(child), None, "stopped");
        inner.terminals.close(&child.id).await;
        let id = child.id.clone();
        write(&inner.db, &tokio::runtime::Handle::current(), move |c| c.execute("DELETE FROM terminal_sessions WHERE id = ?", [id]));
        inner.terminals.broadcast_sessions();
        branch
    }

    /// The CLI half of stopping a native child's tree (`setCliChildStopper`).
    pub async fn stop_cli_child(&self, id: &str) {
        let Ok(term) = self.inner.terminals.get(id) else { return };
        match term {
            Some(term) => {
                self.stop_live_child(&term).await;
            }
            None => {
                if self.inner.row(id).is_some_and(|r| r.state == "running" || r.state == "retired") {
                    self.close_row(id);
                }
            }
        }
    }
}

/// A child asked with `machine: "local"` never leaves it, also after a restart.
fn pin_local(db: &topics_server_core::Db, id: &str) {
    let id = id.to_string();
    write(db, &tokio::runtime::Handle::current(), move |c| {
        rows::pin_subagent_local(c, &id);
        Ok(())
    });
}

/// The evidence folder of the chat that launches, as its sub-agent is told it; `None` for a terminal.
fn evidence_line(db: &Db, parent_session_key: &str) -> Option<String> {
    let found = db.read_blocking(|c| {
        Ok(c.query_row("SELECT id FROM topics WHERE session_key = ?", [parent_session_key], |r| r.get::<_, String>(0))
            .optional()?
            .map(|id| chat_evidence::evidence_folder_of_chat(c, &dirs::app_data_dir(), &id, parent_session_key)))
    });
    found.ok().flatten().map(|dir| chat_evidence::subagent_evidence_line(&dir))
}
