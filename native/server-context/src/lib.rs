//! Context and memory of the agents, without a transport.
//!
//! `handle` answers the routes this crate has taken over from
//! `server/routes/{context,memory,memory-stores,harness-startup,tool-sources}.ts`.
//! It returns `None` for anything else.
//!
//! Not here, because the answer needs the context assembly (`server-app`):
//! `/api/context/{live,analyze}` and the preview and snapshot routes of a topic.

mod context;
mod docs;
mod handoffs;
mod harness;
mod harnesses;
mod js;
mod json_edit;
mod memory;
mod models;
pub mod slice;
mod startup;
mod stores;
mod tools;
mod usage;

pub use harnesses::RuleConflict;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;

use rusqlite::Connection;
use serde_json::{json, Value};

/// The folders the routes work on, resolved once by the host.
#[derive(Clone, Debug)]
pub struct Paths {
    /// The user's home folder.
    pub home: PathBuf,
    /// Bun's `STATE_DIR`: topic memory lives under it.
    pub state_dir: PathBuf,
    pub app_data_dir: PathBuf,
    /// Claude Code's config folder.
    pub claude_home: PathBuf,
    /// The channel engine's home: agents, grants, outside memory systems.
    pub engine_home: PathBuf,
    /// `TOPICS_DOCS_EXTRA_PATHS`.
    pub docs_extra: String,
}

impl Paths {
    /// The resolvers of `server/lib/data-dir.ts` and `server/memory/stores.ts`.
    pub fn resolve(home: PathBuf, data_dir: PathBuf, env: impl Fn(&str) -> Option<String>) -> Self {
        let set = |name: &str| env(name).filter(|v| !v.is_empty());
        let trimmed = |name: &str| env(name).map(|v| js::trim(&v).to_string()).filter(|v| !v.is_empty());
        let state_dir = set("TOPICS_DATA_DIR")
            .or_else(|| set("DATA_DIR"))
            .or_else(|| set("TOPICS_STATE_ROOT"))
            .map(PathBuf::from)
            // `data_dir` is `<state dir>/data` when no variable names either.
            .unwrap_or_else(|| data_dir.parent().map(PathBuf::from).unwrap_or(data_dir));
        let app_data_dir = set("APP_DATA_DIR")
            .or_else(|| set("TOPICS_HOME"))
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".topics"));
        let claude_home = trimmed("CLAUDE_CONFIG_DIR")
            .map(|dir| {
                let dir = expand(&home, &dir);
                std::path::absolute(&dir).unwrap_or(dir)
            })
            .unwrap_or_else(|| home.join(".claude"));
        let engine_home = trimmed("JARVIS_CHANNELS_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("Library").join("Application Support").join("jarvis-channels"));
        Paths {
            docs_extra: env("TOPICS_DOCS_EXTRA_PATHS").unwrap_or_default(),
            home,
            state_dir,
            app_data_dir,
            claude_home,
            engine_home,
        }
    }
}

/// `p.replace(/^~(?=\/|$)/, home)`.
pub(crate) fn expand(home: &std::path::Path, path: &str) -> PathBuf {
    match path.strip_prefix('~') {
        Some("") => home.to_path_buf(),
        Some(rest) if rest.starts_with('/') => PathBuf::from(format!("{}{rest}", home.display())),
        _ => PathBuf::from(path),
    }
}

/// What the server around the routes gives them.
pub trait Host: Sync {
    fn paths(&self) -> &Paths;
    /// A read on the server's database; `None` when it cannot be opened.
    fn read<T>(&self, run: impl FnOnce(&Connection) -> T) -> Option<T>;
    /// A write on a table whose only writer is this crate (`handoffs`).
    fn write<T>(&self, run: impl FnOnce(&mut Connection) -> T) -> Option<T>;
    /// A frame for every window.
    fn publish(&self, frame: Value);
    /// The context windows the providers declare, by lower-case model name. They
    /// live in Bun's memory, so the host asks Bun.
    fn declared_windows(&self) -> HashMap<String, u64>;
    /// The last envelope a turn sent, as JSON, and the size of the tool list
    /// offered on it. A host that assembles no turn has none.
    fn latest_envelope(&self) -> Option<(Value, usize)> {
        None
    }
    /// The rule contradictions the agent registry check reports.
    fn rule_conflicts(&self) -> Vec<RuleConflict> {
        Vec::new()
    }
}

#[derive(Default)]
pub struct Request {
    pub method: String,
    /// As in the URL, still percent-encoded.
    pub path: String,
    /// The raw query string, without `?`.
    pub query: String,
    pub body: Vec<u8>,
    /// The caller is a guest device.
    pub guest: bool,
}

impl Request {
    /// `url.searchParams.get(name)`.
    pub(crate) fn param(&self, name: &str) -> Option<String> {
        url::form_urlencoded::parse(self.query.as_bytes())
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.into_owned())
    }
    /// `req.json()`; `None` where it throws.
    pub(crate) fn json(&self) -> Option<Value> {
        let body = self.body.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&self.body);
        serde_json::from_slice(body).ok()
    }
}

/// What `ctx.json` of Bun answers.
#[derive(Debug, PartialEq)]
pub struct Reply {
    pub status: u16,
    pub body: Value,
}

pub(crate) fn ok(body: Value) -> Reply {
    Reply { status: 200, body }
}

pub(crate) fn fail(status: u16, message: impl Into<String>) -> Reply {
    Reply {
        status,
        body: json!({ "error": message.into() }),
    }
}

/// What the routes remember between requests.
#[derive(Default)]
pub struct State {
    memory_writes: Mutex<()>,
    settings_writes: Mutex<()>,
    docs: Mutex<docs::DocsIndex>,
    cards: stores::CardCache,
    startups: harness::StartupCache,
    usage: usage::ToolUsage,
}

impl State {
    /// One round of the tool usage scan, for the timer of the host.
    pub fn scan_tool_usage(&self, paths: &Paths) {
        self.usage.scan_round(&paths.claude_home);
    }

    /// The answer of a route taken over, or `None` for Bun to give it.
    pub fn handle<H: Host>(&self, host: &H, req: &Request) -> Option<Reply> {
        let path = req.path.as_str();
        if path.starts_with("/api/context") {
            context::handle(host, req)
        } else if path == "/api/memory" || path.starts_with("/api/memory/") {
            memory::handle(self, host, req)
        } else if path == "/api/handoffs" || path == "/api/handoffs/next" {
            handoffs::handle(host, req)
        } else if path.starts_with("/api/memory-stores") {
            stores::handle(self, host, req)
        } else if path.starts_with("/api/harness-startup") {
            harness::handle(self, host, req)
        } else if path == "/api/tool-sources" && req.method == "GET" {
            Some(usage::sources(&self.usage, host).unwrap_or_else(|e| fail(500, e.to_string())))
        } else if path.starts_with("/api/tool-sources") {
            tools::handle(host, req)
        } else {
            None
        }
    }
}

#[cfg(test)]
mod env_tests {
    use super::*;

    #[test]
    fn extra_documents_are_named_by_the_variable() {
        let env = |name: &str| (name == "TOPICS_DOCS_EXTRA_PATHS").then(|| "/a.md:/b".to_string());
        assert_eq!(Paths::resolve("/h".into(), "/h/data".into(), env).docs_extra, "/a.md:/b");
    }
}
