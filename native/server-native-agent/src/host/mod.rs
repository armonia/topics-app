//! The agent in a running server: the ports of the crate over the real
//! services of the others, and the "topics" provider on top. Turns run in the
//! turn host under the AI broker (`session::detached`).

pub mod access;
pub mod adapter;
pub mod broker;
pub mod chat_processes;
pub mod engine;
pub mod facts;
pub mod redaction;
pub mod session;
pub mod tools;

use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock, Weak};

use topics_server_chat::api::{StrayAnswers, TurnSteer};
use topics_server_chat::resume::native_chat_lock::NativeChatLocks;
use topics_server_claude_code::provider::subscription::SubscriptionReader;
use topics_server_core::Db;
use topics_server_providers::openai::ports::HandoffSource;
use topics_server_shared::server::provider_hold::ProviderHolds;

use self::tools::{Address, Checkouts, Commands};
use crate::access::Access;
use crate::mcp::{McpFleet, McpOAuth};
use crate::session::detached::{process_env, Detached};
use crate::session::host_binary::{Lookup, TurnHost};
use crate::session::provider::{KeepAlive, ProviderDeps};
use crate::session::{NativeProvider, ProviderConfig};
use crate::wiring::{tool_deps, GuardPorts, ToolPorts, Wiring};

/// What this area reads from its neighbours, each time it needs it: they may
/// not be there yet when the agent is built.
pub trait Neighbours: Send + Sync {
    /// The broker client of the Claude Code area.
    fn broker(&self) -> Option<topics_server_claude_code::bridge::AiBridgeClient>;
    /// The chat route's steering queue.
    fn steer(&self) -> Option<TurnSteer>;
    /// The chat route's writer of answers nobody followed.
    fn stray_answers(&self) -> Option<StrayAnswers>;
    /// The server's memo of the provider holds; `None`: one of the agent's own.
    fn provider_holds(&self) -> Option<Arc<ProviderHolds>> {
        None
    }
}

/// `quietSkip`: under quiet mode, unless `TOPICS_QUIET_KEEP` names it.
pub fn quiet(what: &str) -> bool {
    let on = std::env::var("TOPICS_QUIET").is_ok_and(|v| matches!(v.trim().to_lowercase().as_str(), "1" | "true" | "yes"));
    let lower = what.to_lowercase();
    let kept = std::env::var("TOPICS_QUIET_KEEP")
        .is_ok_and(|raw| raw.split(',').map(|f| f.trim().to_lowercase()).any(|f| !f.is_empty() && lower.contains(&f)));
    on && !kept
}

/// The services of the native agent, one per server.
const PROBE_TIMEOUT_MS: u64 = 30_000;

pub struct NativeAgent {
    pub db: Db,
    pub address: Address,
    pub access: Arc<Access>,
    pub fleet: &'static McpFleet,
    /// Shared with the sweep of the chat checkouts.
    pub locks: Arc<NativeChatLocks>,
    pub holds: Arc<access::Holds>,
    /// The commands running now, for the swap freezer.
    pub commands: Arc<Commands>,
    pub services: Arc<dyn Neighbours>,
    turn_host: Arc<TurnHost>,
    /// The plan this machine is signed in with, as the last read left it.
    pub(crate) subscription: SubscriptionReader,
    production: OnceLock<Option<String>>,
    providers: Mutex<Vec<NativeProvider>>,
}

impl NativeAgent {
    /// `root` is the checkout the server runs from, `port` the one it answers on.
    pub fn new(db: Db, root: PathBuf, port: u16, services: Arc<dyn Neighbours>) -> Arc<Self> {
        Self::with_env(db, root, port, services, crate::access::Env::process())
    }

    /// How much history a limited chat on this model holds (CHAT-FORK-07).
    pub fn limited_history_chars(self: &Arc<Self>, model: Option<&str>, with_tools: bool) -> usize {
        let sessions = session::Sessions(self.clone());
        let served = self.access.served_model(model.map(str::to_string), &sessions, None);
        crate::engine::limited_history::limited_history_chars(&served, with_tools, &engine::Host { holds: self.holds.clone() })
    }

    /// The same on an environment of the caller's: the account and the API it names.
    pub fn with_env(db: Db, root: PathBuf, port: u16, services: Arc<dyn Neighbours>, env: crate::access::Env) -> Arc<Self> {
        let memo = services.clone();
        let holds = Arc::new(access::Holds::over(Box::new(move || memo.provider_holds())));
        let access = Arc::new(Access::new(
            env,
            crate::access::AccessPorts {
                files: Arc::new(access::Files),
                security: Arc::new(access::Security),
                holds: holds.clone(),
                models: Arc::new(access::Models),
            },
        ));
        let fleet = crate::mcp::install(Arc::new(access::Inheritance), Arc::new(access::ChildEnv));
        Arc::new_cyclic(|weak: &Weak<Self>| {
            let commands = Arc::new(Commands(Arc::default(), Some(db.clone())));
            let agent = weak.clone();
            // The live sessions are what the sweep of the chat checkouts must leave alone.
            let locks: Arc<NativeChatLocks> = Arc::default();
            locks.set_live_source(Some(Box::new(move || agent.upgrade().map_or_else(Vec::new, |a| a.live_checkouts()))));
            Self {
                db,
                turn_host: Arc::new(TurnHost::new(Lookup::here(root.clone()))),
                subscription: SubscriptionReader::default(),
                address: Address { root, port },
                access,
                fleet,
                locks,
                holds,
                commands,
                services,
                production: OnceLock::new(),
                providers: Mutex::default(),
            }
        })
    }

    /// The scratch folders of the chats with a turn running.
    fn live_checkouts(&self) -> Vec<String> {
        let providers = crate::lock(&self.providers).clone();
        let db = &self.db;
        let keys: Vec<String> = db
            .read_blocking(|c| c.prepare("SELECT session_key FROM topics WHERE session_key IS NOT NULL")?.query_map([], |r| r.get(0))?.collect())
            .unwrap_or_default();
        keys.into_iter().filter(|k| providers.iter().any(|p| p.is_turn_process_alive(k))).map(|k| tools::scratch_id(&k)).collect()
    }

    pub fn oauth(&self) -> McpOAuth {
        self.fleet.oauth().clone()
    }

    pub fn checkouts(&self) -> Checkouts {
        Checkouts { db: self.db.clone(), locks: self.locks.clone() }
    }

    pub fn production_root(&self) -> Option<String> {
        self.production.get_or_init(|| facts::production_root(&self.address.root)).clone()
    }

    /// The turn host of the in-server road: the broker and the binary.
    fn detached(self: &Arc<Self>, host: Arc<session::Sessions>) -> Detached {
        let services = self.services.clone();
        let broker = Arc::new(broker::Bridge(Box::new(move || services.broker())));
        Detached::new(broker, self.turn_host.clone(), host, self.holds.clone(), self.commands.clone(), Arc::new(process_env))
    }

    fn tool_ports(&self) -> ToolPorts {
        ToolPorts {
            topics: Arc::new(tools::Topics {
                address: self.address.clone(),
                // The profiles of `~/.claude/agents` are not read here: the head of Bun's text alone.
                describe: Box::new(|_| {
                    "Optional profile to start the sub-agent from: its system prompt, tools, model and effort, read from ~/.claude/agents and the project's .claude/agents.".into()
                }),
            }),
            heavy: Arc::new(tools::Heavy { address: self.address.clone() }),
            commands: self.commands.clone(),
            memo: self.holds.clone(),
            server: Arc::new(self.address.clone()),
            processes: Arc::new(tools::Tree),
        }
    }

    fn guard_ports(self: &Arc<Self>) -> GuardPorts {
        GuardPorts {
            facts: Arc::new(session::Facts(self.clone())),
            protected: Arc::new(tools::Protected),
            live: Some(Arc::new(tools::LiveGuard)),
        }
    }

    /// One 1-token request with the loop's own headers and body (`probeModel`): the
    /// HTTP status, 0 when there is no credential or no answer.
    pub async fn probe_model(self: &Arc<Self>, model: &str) -> u16 {
        let detached = self.detached(Arc::new(session::Sessions(self.clone())));
        let tools = tool_deps(self.tool_ports(), self.guard_ports(), detached);
        let wiring = Wiring { access: self.access.clone(), fleet: None, tools, guards: self.guard_ports() };
        let engine = crate::engine::Engine { host: Arc::new(engine::Host { holds: self.holds.clone() }), deps: Arc::new(wiring), client: crate::outbound_client::client() };
        crate::engine::request::probe_model(&engine, model, PROBE_TIMEOUT_MS).await
    }

    /// A "topics" provider on the real services, its guards joined to its tools.
    pub fn provider(self: &Arc<Self>, config: ProviderConfig) -> NativeProvider {
        let host = Arc::new(session::Sessions(self.clone()));
        let detached = self.detached(host.clone());
        let (ports, guards) = (self.tool_ports(), self.guard_ports());
        let engine = Arc::new(engine::Host { holds: self.holds.clone() });
        let tools = tool_deps(ports, guards, detached.clone());
        // The free functions of the tools (`execute_tool`) work on these too.
        crate::tools::wire(tools.clone());
        let provider = NativeProvider::new(
            config,
            ProviderDeps {
                host,
                engine_host: engine.clone(),
                threads: Some(Arc::new(engine::Threads(self.db.clone()))),
                images: engine,
                access: self.access.clone(),
                fleet: Arc::new(self.fleet),
                tools,
                detached,
                db: self.db.clone(),
                keep_alive: KeepAlive::default(),
            },
        );
        let mut all = crate::lock(&self.providers);
        all.retain(NativeProvider::connected);
        all.push(provider.clone());
        provider
    }

    /// The stored history of a chat, for a fresh CLI session of a command-line
    /// provider (`native/history-rehydrate.ts` and `native/compaction.ts`).
    pub fn handoff_source(self: &Arc<Self>) -> Arc<dyn HandoffSource> {
        Arc::new(engine::Handoff { db: self.db.clone(), host: engine::Host { holds: self.holds.clone() } })
    }

    /// The turn hosts running now, of every live provider.
    pub fn turn_host_pids(&self) -> Vec<u32> {
        crate::lock(&self.providers).iter().flat_map(NativeProvider::turn_host_pids).collect()
    }

    /// The live "topics" provider, for `/compact` and the like.
    pub fn current(&self) -> Option<NativeProvider> {
        crate::lock(&self.providers).last().cloned()
    }

    /// `bootTurnHost`, before anything that can start a turn.
    pub fn boot_turn_host(&self) {
        let env = process_env();
        if !crate::session::detached::native_detached_enabled(&env) {
            if !crate::session::detached::native_turns_in_server(&env) {
                eprintln!("[turn-host] NATIVE TURNS CANNOT START, every one will fail in its chat. {}", crate::session::host_binary::BROKER_OFF_MESSAGE);
            }
            return;
        }
        let turn_host = self.turn_host.clone();
        tokio::spawn(async move { turn_host.boot(&env, false).await });
    }
}
