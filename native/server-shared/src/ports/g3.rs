//! What the modules of group g3 ask of code they do not own. Each method names
//! the TypeScript file that owns it; the coordinator wires them.

use std::collections::BTreeMap;
use std::future::Future;

use serde_json::Value;
use topics_gate::Headers;

/// `server/lib/agent-auth.ts` reads the daemon state.
pub trait DaemonTokenPort {
    /// `readState()?.token` (`server/services/daemon-state.ts`, group g4),
    /// read fresh on every call; `None` when the state cannot be read.
    fn daemon_token(&self) -> Option<String>;
}

/// What `server/lib/request-signer.ts` asks.
pub trait RequestSignerPort {
    /// `carriesAgentCredential` (`server/services/visual-ok-gate.ts`).
    fn carries_agent_credential(&self, headers: &Headers) -> bool;
    /// A non-blank `X-Topics-Session-Token` (`server/lib/session-token.ts`).
    fn has_session_token(&self, headers: &Headers) -> bool;
    /// `claimedSessionKey` (`server/lib/session-token.ts`).
    fn claimed_session_key(&self, headers: &Headers) -> Option<String>;
    /// `sessionProof(…) === "valid"` (`server/lib/session-token.ts`).
    fn session_proof_valid(&self, headers: &Headers, home: &str, session_key: &str) -> bool;
    /// `agentAuthor` (`shared/comment-author.ts`, group g1).
    fn agent_author(&self, id: &str) -> String;
}

/// What `resolveIdentity` (`server/lib/identity.ts`) says about a cookie.
#[derive(Debug, Clone, Copy, Default)]
pub struct DeviceIdentity {
    pub device: bool,
    pub confined: bool,
    pub screen: bool,
    pub node: bool,
}

/// What `server/lib/person-signature.ts` asks.
pub trait PersonPort: RequestSignerPort + Sync {
    /// `resolveIdentity(db, cookie, false)` (`server/lib/identity.ts`; the same
    /// resolution is private in `native/gate`). `None` where it throws.
    fn resolve_identity(&self, cookie_header: Option<&str>) -> Option<DeviceIdentity>;
    /// `rootAnchorPath() !== null` (`server/lib/person-key-store.ts`).
    fn root_anchored(&self) -> bool;
    /// `currentPersonKey`: the registered raw key, the change observed
    /// (`server/lib/person-key-store.ts`).
    fn current_person_key(&self, home: &str) -> impl Future<Output = Option<String>> + Send;
    /// `personKeyStore(home).write` (`server/lib/person-key-store.ts`).
    fn write_person_key(&self, home: &str, raw: &str, replace: bool) -> impl Future<Output = Result<(), ()>> + Send;
    /// `observePersonKey` (`server/lib/person-key-store.ts`).
    fn observe_person_key(&self, raw: &str);
    /// The passkey header (`server/lib/person-passkey.ts`).
    fn passkey_header(&self, headers: &Headers) -> Option<String>;
    /// `passkeyAssertionIsValid(…) !== null` (`server/lib/person-passkey.ts`).
    fn passkey_assertion_is_valid(&self, header: &str, payload: &str, ts: f64, now: f64) -> bool;
    /// `codeChannelConfigured` (`server/lib/person-key-code.ts`).
    fn code_channel_configured(&self) -> bool;
    /// `consumePersonKeyCode` (`server/lib/person-key-code.ts`).
    fn consume_person_key_code(&self, code: &Value) -> bool;
    /// `consumePersonKeyApproval` (`server/lib/person-key-approval.ts`).
    fn consume_person_key_approval(&self, fingerprint: &str, now: f64) -> bool;
    /// `mayAnnounceEnrollRequest` (`server/lib/person-key-approval.ts`).
    fn may_announce_enroll_request(&self, now: f64) -> bool;
    /// `announceEnrollRequest` (`server/lib/person-key-approval.ts`).
    fn announce_enroll_request(&self, fingerprint: &str);
}

/// What `routeAskToTaskThread` answered (`server/services/board-ask-routing.ts`).
#[derive(Debug, Clone, Default)]
pub struct RoutedAsk {
    pub shown: bool,
    pub ask_id: Option<String>,
    pub created: bool,
    pub busy: bool,
}

/// An `AskWaitError` of `server/lib/ask-user-bridge.ts`, or any other failure.
#[derive(Debug, Clone)]
pub struct AskWaitFailure {
    pub timeout: bool,
    pub message: String,
}

/// What `server/lib/outbound-gate.ts` asks: its injected dependencies and the
/// modules it imports.
pub trait OutboundGatePort: Sync {
    /// `boardTaskForSession(db, sessionKey)?.taskId`
    /// (`server/services/agent-census.ts`, group g6).
    fn board_task_for_session(&self, session_key: &str) -> Result<Option<String>, String>;
    /// `routeAskToTaskThread` (`server/services/board-ask-routing.ts`), with
    /// `comment` and `deliver` bound by the host. `question` is the first
    /// entry of `questions`.
    fn route_ask_to_task_thread(&self, session_key: &str, question: &Value) -> Result<Option<RoutedAsk>, String>;
    /// `closeRoutedAsk` (`server/services/board-ask-routing.ts`).
    fn close_routed_ask(&self, ask_id: &str, line: &str);
    /// `beginAsk` (`server/lib/ask-user-bridge.ts`, group g6).
    fn begin_ask(&self, session_key: &str);
    /// `cancelAsk` (`server/lib/ask-user-bridge.ts`, group g6).
    fn cancel_ask(&self, session_key: &str, reason: &str);
    /// `waitForAnswer` (`server/lib/ask-user-bridge.ts`, group g6).
    fn wait_for_answer(
        &self,
        session_key: &str,
        timeout_ms: f64,
        tool_call_id: Option<&str>,
    ) -> impl Future<Output = Result<BTreeMap<String, Value>, AskWaitFailure>> + Send;
    /// `deps.lastToolRow`.
    fn last_tool_row(&self, session_key: &str, tool_name: &str) -> Result<Option<crate::server::outbound_gate::ToolRowColumns>, String>;
    /// `deps.paint`.
    fn paint(&self, session_key: &str, tool_call_id: &str, schema: &Value, row_id: Option<&str>) -> Result<(), String>;
    /// `deps.unattended`.
    fn unattended(&self, _session_key: &str) -> bool {
        false
    }
    /// `deps.now`, the clock of the lease, in milliseconds.
    fn now(&self) -> f64 {
        topics_server_core::js::now_ms() as f64
    }
    /// The wall clock of the wait for the tool row (`Date.now()`).
    fn clock(&self) -> f64 {
        topics_server_core::js::now_ms() as f64
    }
    /// `setTimeout`.
    fn sleep(&self, ms: u64) -> impl Future<Output = ()> + Send {
        tokio::time::sleep(std::time::Duration::from_millis(ms))
    }
}
