//! What this crate needs and does not own: each function is one of another
//! slice or of a file nobody ports here. The integrator wires them; the parity
//! driver answers them with Bun's own code and the unit tests with a fake.

use std::path::Path;

use async_trait::async_trait;
use serde_json::Value;

/// `viewSummary` of `shared/views.ts`.
#[derive(Debug, Clone)]
pub struct ViewSummary {
    pub kind: String,
    pub count: u64,
    pub unit: String,
}

/// One row of `scanBrowsersForDomains` (`server/integrations/chrome-cookies.ts`).
#[derive(Debug, Clone)]
pub struct CookieScan {
    pub label: String,
    pub profile: Value,
    pub browser: Value,
    pub auth_cookies: f64,
}

/// A mounted child server (`McpConnection` of `providers/native/mcp-client.ts`),
/// handed over connected and with its tools already listed.
#[async_trait]
pub trait McpConnection: Send + Sync {
    /// `tools`: each `{ name, description?, inputSchema? }`.
    fn tools(&self) -> Vec<Value>;
    /// `callTool`: `{ content, images?: [{ data, mediaType }], isError? }`.
    async fn call(&self, tool: &str, args: Value) -> Result<Value, String>;
    fn close(&self);
}

#[async_trait]
pub trait Ports: Send + Sync {
    // --- board texts (slice `tasks`, `landing`, `review`, `shared/`) -------
    /// `commentAuthorLabel(author).label`.
    fn comment_author_label(&self, author: Option<&Value>) -> String;
    fn acceptance_bar_line(&self, bar: &Value) -> String;
    /// Why the question of this card cannot be read in the person's list, and how to say it; `None` when there is nothing to say.
    fn unclear_ask(&self, _task: &Value) -> Option<String> {
        None
    }
    /// The tag of each comment a delivery has to answer (`pickFeedback`), as
    /// `(comment id, tag)` (KANBAN-FEEDBACK-TAG-01).
    fn feedback_tags(&self, _comments: &[Value]) -> Vec<(String, String)> {
        Vec::new()
    }
    /// `archivedSentence(comments)`.
    fn archived_sentence(&self, comments: Option<&Value>) -> String;
    fn question_asks_human(&self, options: &[String]) -> bool;
    fn is_board_action_label(&self, text: &str) -> bool;
    /// `LAND_ACTION_LABEL`.
    fn land_action_label(&self) -> String;
    /// `PARKED_WAITED_OUT`.
    fn parked_waited_out(&self) -> String;
    fn has_code_to_land(&self, card: &Value) -> bool;
    /// `CHECKS_LEG_MS` (slice `review`).
    fn checks_leg_ms(&self) -> u64;
    /// `subagentWakeText([result])`.
    fn subagent_wake_text(&self, result: &Value) -> String;

    // --- pictures of a question (`shared/ask-images.ts`) -------------------
    fn clean_image_ref(&self, value: Option<&Value>) -> Option<String>;
    fn clean_image_refs(&self, value: Option<&Value>) -> Vec<String>;
    fn question_image_refs(&self, questions: &Value) -> Vec<String>;
    /// The file behind a reference.
    fn ask_image_path(&self, reference: &str) -> String;
    fn talks_about_pictures(&self, texts: &[Value]) -> bool;

    // --- views (`shared/views.ts`, `server/views/view-html.ts`) ------------
    fn view_summary(&self, spec: &Value) -> Option<ViewSummary>;
    /// `renderViewAppShell()`.
    fn view_app_shell(&self) -> String;
    fn is_view_id(&self, id: &str) -> bool;

    // --- identity and agents ------------------------------------------------
    /// `sessionHeaders(readSessionToken(home, key), key)`; empty without a token (slice `usage`).
    fn session_headers(&self, topics_home: &Path, session_key: &str) -> Vec<(String, String)>;
    /// `agentTypeDescription(readAgentProfiles(...))` of the session's folder.
    fn agent_type_description(&self) -> String;

    // --- machinery the tools reach for --------------------------------------
    async fn scan_browser_cookies(&self, domains: &[String]) -> Result<Vec<CookieScan>, String>;
    /// `phoneTest(realPhoneEnv(), request)`; absent fields are absent.
    async fn phone_test(&self, request: Value) -> Result<String, String>;
    async fn mcp_connect(&self, name: &str, def: Value) -> Result<Box<dyn McpConnection>, String>;

    // --- listening ports and transcripts -------------------------------------
    /// `reachableFromNetwork` of `shared/background-work.ts`.
    fn reachable_from_network(&self, host: &str) -> bool;
    /// `listenUrl`.
    fn listen_url(&self, host: &str, port: u32) -> String;
    /// `recordServerSpawn` (slice `nodes`).
    fn record_spawn(&self, kind: &str, cause: &str);
    /// `parseCodexRollout` (slice `providers`).
    fn parse_codex_rollout(&self, text: &str) -> Vec<Value>;
}

/// What the two HTTP routes of this slice need beyond [`Ports`].
#[async_trait]
pub trait RoutePorts: Send + Sync {
    /// `agentAuthOk`: the daemon token the gateway asks for.
    fn agent_auth_ok(&self, headers: &axum::http::HeaderMap) -> bool;
    /// `saveLocalMessages`: `messages` has one writer, and it is not this crate.
    async fn save_local_messages(&self, session_key: &str, messages: Vec<Value>) -> Result<(), String>;
}
