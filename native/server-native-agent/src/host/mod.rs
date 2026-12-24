//! The agent in a running server: the ports of the crate over the real
//! services of the others, and the "topics" provider on top.

pub mod access;
pub mod deps;
pub mod engine;
pub mod facts;
pub mod provider;
pub mod redaction;
pub mod tools;

use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

use topics_server_chat::resume::native_chat_lock::NativeChatLocks;
use topics_server_chat::turn::turn_steer::TurnSteer;
use topics_server_core::Db;

use self::deps::{Deps, ScopeFacts};
use self::tools::{Address, Checkouts, Commands};
use crate::engine::Engine;
use crate::mcp::{McpFleet, McpOAuth};
use crate::ports::ServerAddress;
use crate::tools::ToolDeps;

pub use provider::{CompactNow, NativeProvider};

impl Address {
    pub(crate) fn base_url_text(&self) -> String {
        self.base_url()
    }
}

/// Where the steering queue of the chat route is found, when it is wired.
pub type SteerLookup = Box<dyn Fn() -> Option<TurnSteer> + Send + Sync>;

/// `quietSkip`: under quiet mode, unless `TOPICS_QUIET_KEEP` names it.
pub fn quiet(what: &str) -> bool {
    let on = std::env::var("TOPICS_QUIET").is_ok_and(|v| matches!(v.trim().to_lowercase().as_str(), "1" | "true" | "yes"));
    let lower = what.to_lowercase();
    let kept = std::env::var("TOPICS_QUIET_KEEP")
        .is_ok_and(|raw| raw.split(',').map(|f| f.trim().to_lowercase()).any(|f| !f.is_empty() && lower.contains(&f)));
    on && !kept
}

/// The services of the native agent, one per server.
pub struct NativeAgent {
    pub db: Db,
    pub address: Address,
    pub access: &'static crate::access::Access,
    pub fleet: McpFleet,
    /// Shared with the sweep of the chat checkouts.
    pub locks: Arc<NativeChatLocks>,
    pub holds: Arc<access::Holds>,
    /// The commands running now, for the swap freezer.
    pub commands: Arc<Commands>,
    steer: SteerLookup,
    production: OnceLock<Option<String>>,
    providers: Mutex<Vec<provider::WeakProvider>>,
    tool_deps: OnceLock<ToolDeps>,
    /// Test builds point the loop at a stub API.
    client: reqwest::Client,
}

impl NativeAgent {
    /// `root` is the checkout the server runs from, `port` the one it answers on.
    pub fn new(db: Db, root: PathBuf, port: u16, steer: SteerLookup) -> Arc<Self> {
        let holds = Arc::new(access::Holds::default());
        let access = crate::access::install(crate::access::AccessPorts {
            files: Arc::new(access::Files),
            security: Arc::new(access::Security),
            holds: holds.clone(),
            models: Arc::new(access::Models),
        });
        let fleet = crate::mcp::install(Arc::new(access::Inheritance), Arc::new(access::ChildEnv)).clone();
        let agent = Arc::new(Self {
            db,
            address: Address { root, port },
            access,
            fleet,
            locks: Arc::default(),
            holds,
            commands: Arc::default(),
            steer,
            production: OnceLock::new(),
            providers: Mutex::default(),
            tool_deps: OnceLock::new(),
            client: reqwest::Client::new(),
        });
        // The free functions of the tools (`execute_tool`) work on these too.
        crate::tools::wire(agent.tool_deps());
        agent
    }

    /// The tools' services: guards first, none of them left closed or open by default.
    pub fn tool_deps(&self) -> ToolDeps {
        self.tool_deps
            .get_or_init(|| ToolDeps {
                guards: Arc::new(tools::NativeGuards),
                turns: Arc::new(tools::NoTurnHost),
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
            })
            .clone()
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

    pub fn steer(&self) -> Option<TurnSteer> {
        (self.steer)()
    }

    /// What the loop works with for one turn.
    pub fn engine(&self, scope: ScopeFacts) -> Engine {
        Engine {
            host: Arc::new(engine::Host { holds: self.holds.clone() }),
            deps: Arc::new(Deps { tools: self.tool_deps(), fleet: self.fleet.clone(), access: self.access, scope }),
            client: self.client.clone(),
        }
    }

    /// Mounts the machine's MCP servers ahead of the first turn. Not under
    /// quiet mode: mounting spawns servers that reach their own services.
    pub fn warm_up_fleet(&self) {
        if quiet("MCP fleet warm-up") {
            println!("[quiet] MCP fleet warm-up skipped");
            return;
        }
        let fleet = self.fleet.clone();
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move { fleet.ensure().await });
        }
    }

    fn note_provider(&self, provider: &NativeProvider) {
        let mut all = crate::lock(&self.providers);
        all.retain(|p| p.upgrade().is_some());
        all.push(provider.downgrade());
    }

    /// The live "topics" provider, for `/compact` and the like.
    pub fn provider(&self) -> Option<NativeProvider> {
        crate::lock(&self.providers).iter().rev().find_map(provider::WeakProvider::upgrade)
    }
}
