//! The server's own side of the provider ports: what `server/` gives the
//! providers in Bun, for the process that runs without Bun.
//!
//! What another area of the server owns and has not handed over yet is a plug in
//! [`Plugs`]: empty means "nobody is here", and each user of it says what that
//! costs.

pub mod bins;
pub mod cloud;
pub mod codex;
pub mod endpoints;
pub mod fetch;
pub mod metered;
pub mod muse;
pub mod settings;
mod turns;

use std::path::PathBuf;
use std::sync::{Arc, Mutex, Once, RwLock};

use serde_json::{Map, Value};
use topics_server_core::Db;
use topics_server_metering::money::context::DeclaredWindows as WindowTable;

use crate::openai::ports::{Compacted, HandoffSource};
use crate::registry::ports::DeclaredWindows;

/// Where the server keeps its things.
#[derive(Clone)]
pub struct HostContext {
    pub db: Db,
    /// The checkout or bundle the server runs from.
    pub root: PathBuf,
    /// Bun's `STATE_DIR`.
    pub state_dir: PathBuf,
    /// Bun's `DATA_DIR`.
    pub data_dir: PathBuf,
    pub home: PathBuf,
    /// `~/.topics`.
    pub topics_home: PathBuf,
    pub plugs: Arc<Plugs>,
}

/// `process.env[name]`.
pub fn env(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

/// `String.prototype.trim`.
pub fn trim(s: &str) -> &str {
    s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

/// A variable that is there and not empty.
pub fn filled_env(name: &str) -> Option<String> {
    env(name).filter(|v| !v.is_empty())
}

/// `provider-hold.ts`, held in the memory of whoever records the walls.
pub trait Holds: Send + Sync {
    fn is_held(&self, provider: &str) -> bool;
    /// `(window, since_ms)` of the hold of a plan key.
    fn hold(&self, now_ms: i64, key: &str) -> Option<(Option<String>, Option<i64>)>;
    fn clear(&self, key: &str);
}

/// `isHumanHold`: a question or a permission is on screen.
pub type HumanHold = Arc<dyn Fn(&str) -> bool + Send + Sync>;

/// Filled by the area that owns each thing; empty until then.
#[derive(Default)]
pub struct Plugs {
    holds: RwLock<Option<Arc<dyn Holds>>>,
    human: RwLock<Option<HumanHold>>,
    handoff: RwLock<Option<Arc<dyn HandoffSource>>>,
}

fn read<T: Clone>(slot: &RwLock<Option<T>>) -> Option<T> {
    slot.read().unwrap_or_else(|p| p.into_inner()).clone()
}

fn write<T>(slot: &RwLock<Option<T>>, value: T) {
    *slot.write().unwrap_or_else(|p| p.into_inner()) = Some(value);
}

fn missing(once: &Once, what: &str) {
    once.call_once(|| eprintln!("[providers] not wired: {what}"));
}

impl Plugs {
    pub fn set_holds(&self, holds: Arc<dyn Holds>) {
        write(&self.holds, holds);
    }

    pub fn set_human_hold(&self, human: HumanHold) {
        write(&self.human, human);
    }

    pub fn set_handoff(&self, source: Arc<dyn HandoffSource>) {
        write(&self.handoff, source);
    }

    /// With nobody recording walls in this process there is none to report.
    pub fn holds(&self) -> Option<Arc<dyn Holds>> {
        static SAID: Once = Once::new();
        let holds = read(&self.holds);
        if holds.is_none() {
            missing(&SAID, "lib/provider-hold (no provider is ever held)");
        }
        holds
    }

    pub fn is_human_hold(&self, session_key: &str) -> bool {
        static SAID: Once = Once::new();
        match read(&self.human) {
            Some(human) => human(session_key),
            None => {
                missing(&SAID, "lib/human-hold (the silence cap of a turn does not stop for a question)");
                false
            }
        }
    }
}

/// The store handover of a fresh CLI session. Without it `fresh_session_preamble`
/// falls back on the turns the route handed over, as Bun does with an empty store.
impl HandoffSource for Plugs {
    fn rehydrate(&self, session_key: &str, message_rows: u64) -> Vec<Value> {
        static SAID: Once = Once::new();
        match read(&self.handoff) {
            Some(source) => source.rehydrate(session_key, message_rows),
            None => {
                missing(&SAID, "native history-rehydrate (a fresh CLI session gets the route's turns only)");
                Vec::new()
            }
        }
    }

    fn compact_to_budget(&self, session_key: &str, messages: &[Value], budget_tokens: f64) -> Compacted {
        match read(&self.handoff) {
            Some(source) => source.compact_to_budget(session_key, messages, budget_tokens),
            None => Compacted { messages: messages.to_vec(), dropped_messages: 0 },
        }
    }

    fn estimate_tokens(&self, messages: &[Value]) -> f64 {
        read(&self.handoff).map_or(0.0, |source| source.estimate_tokens(messages))
    }

    fn dropped_marker(&self) -> String {
        read(&self.handoff).map_or_else(String::new, |source| source.dropped_marker())
    }
}

/// The context windows the providers declare (`usage/declared-windows.ts`).
#[derive(Default)]
pub struct PublishedWindows(pub Mutex<WindowTable>);

impl DeclaredWindows for PublishedWindows {
    fn publish(&self, provider: &str, windows: Option<&Value>) {
        let empty = Map::new();
        let windows = windows.map(|w| w.as_object().unwrap_or(&empty));
        self.0.lock().unwrap_or_else(|p| p.into_inner()).publish(provider, windows);
    }
}
