//! What the tools need from other parts of this crate that are ported apart.
//! Whoever merges implements these with the real guards and turn host. Until
//! then every answer refuses: no command runs, no search starts and nothing is
//! written outside the workspace.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::api::{AbortSignal, StreamHandler, TurnEndInfo};

/// `SearchRoot` of `search-root.ts`.
#[derive(Debug, Clone, PartialEq)]
pub enum SearchRoot {
    Ok { root: PathBuf, home: String },
    Refused { reason: String, missing: bool },
}

pub trait Guards: Send + Sync {
    /// `guardedCommand` of `signal-guard.ts`; `None` = the command must not run.
    fn guarded_command(&self, command: &str, workspace: &Path) -> Option<String>;
    /// `resolveSearchRoot` of `search-root.ts`.
    fn resolve_search_root(&self, workspace: &Path, root: &Path) -> SearchRoot;
    /// `loadWriteRoots` of `write-roots.ts`. `None` = no guard: nothing outside
    /// the workspace is writable, the scratch folder included.
    fn write_roots(&self, workspace: &Path) -> Option<Vec<String>>;
}

pub struct ClosedGuards;

impl Guards for ClosedGuards {
    fn guarded_command(&self, _command: &str, _workspace: &Path) -> Option<String> {
        None
    }

    fn resolve_search_root(&self, _workspace: &Path, _root: &Path) -> SearchRoot {
        SearchRoot::Refused { reason: "search refused: the search guard is not wired".into(), missing: false }
    }

    fn write_roots(&self, _workspace: &Path) -> Option<Vec<String>> {
        None
    }
}

/// `RoundUsage` of `turn-journal.ts`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RoundUsage {
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    pub cache_write: f64,
    #[serde(rename = "cacheWrite1h")]
    pub cache_write_1h: f64,
}

/// What `runDetachedTurn` answers, as far as a hosted call reads it, with
/// `detachedTurnEnd` already applied.
#[derive(Debug, Clone)]
pub struct HostedTurnResult {
    /// The terminal event's `e`, `None` when the process died first.
    pub terminal: Option<String>,
    pub turn_end: TurnEndInfo,
}

pub type OnUsage = Arc<dyn Fn(RoundUsage) + Send + Sync>;

#[async_trait]
pub trait TurnRunner: Send + Sync {
    /// `runDetachedTurn` of `detached-turn.ts` with the spec as its wire JSON.
    async fn run_detached_turn(
        &self,
        spec: Value,
        handler: Arc<dyn StreamHandler>,
        signal: Option<AbortSignal>,
        on_usage: OnUsage,
    ) -> Result<HostedTurnResult, String>;
}
