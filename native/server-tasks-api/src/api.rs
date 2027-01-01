//! The public surface of the crate: a request off the wire goes in, the answer
//! and the work to run after it come out. No transport and no runtime here.

use std::sync::{Arc, Mutex};

use crate::ports::{PortError, Ports};

/// `ctx.requestIdentity(req)`: what the access gate decided about who asks.
#[derive(Debug, Clone, Default)]
pub struct Identity {
    /// `owner`, `guest`, ...
    pub role: String,
    pub device_id: Option<String>,
}

/// One request. `path` is percent-encoded as on the wire, `query` is decoded.
#[derive(Debug, Clone, Default)]
pub struct Request {
    pub method: String,
    pub path: String,
    pub query: Vec<(String, String)>,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    pub identity: Option<Identity>,
}

impl Request {
    /// `headers.get(name)`: case-insensitive, repeated values joined by `, `.
    pub fn header(&self, name: &str) -> Option<String> {
        let found: Vec<&str> = self.headers.iter().filter(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str()).collect();
        (!found.is_empty()).then(|| found.join(", "))
    }

    /// `searchParams.get(name)`: the first value.
    pub fn param(&self, name: &str) -> Option<&str> {
        self.query.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
    }
}

/// The answer: header names as Bun writes them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reply {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

/// Work Bun started without waiting for it. The caller runs each job once, off
/// the request, after the reply has left; in order when determinism matters.
pub type Job = Box<dyn FnOnce() + Send + 'static>;

pub struct Outcome {
    pub reply: Reply,
    pub after: Vec<Job>,
}

/// The publish-status answer is kept for a short while; a publish empties it.
#[derive(Debug, Clone)]
pub(crate) struct PublishCache {
    pub key: String,
    pub until: i64,
    pub body: serde_json::Value,
}

/// The task and board routes, over the neighbours in [`Ports`].
#[derive(Clone)]
pub struct TasksApi {
    pub(crate) deliveries: Arc<crate::delivery::Deliveries>,
    pub(crate) ports: Arc<dyn Ports>,
    pub(crate) publish_cache: Arc<Mutex<Option<PublishCache>>>,
    pub(crate) feed_walk: Arc<Mutex<Option<crate::feed::FeedWalk>>>,
    /// One answer to a question at a time: a second press finds the first one in the thread.
    pub(crate) answering: Arc<Mutex<()>>,
    /// Blocks a card's button is running or has run: its row reaches the thread only afterwards.
    pub(crate) claimed: Arc<Mutex<std::collections::HashSet<String>>>,
}

impl TasksApi {
    pub fn new(ports: Arc<dyn Ports>) -> Self {
        Self { ports, publish_cache: Arc::default(), feed_walk: Arc::default(), deliveries: Arc::default(), answering: Arc::default(), claimed: Arc::default() }
    }

    /// `None`: not a route of this crate, so whoever asked goes on (to Bun).
    /// Blocks: git, the database and the neighbours; call it off the async threads.
    pub fn handle(&self, request: &Request) -> Option<Outcome> {
        crate::router::handle(self, request)
    }

    /// `checksRedGate`, which the land, the queue gate and the person's ok of
    /// other crates call too: the 409, or `None` when the gesture goes through.
    pub fn checks_red_gate(&self, project_id: &str, task_id: &str, force: &serde_json::Value) -> Result<Option<Reply>, PortError> {
        let request = Request::default();
        crate::guards::checks_red_gate(&crate::call::Call::new(self, &request), project_id, task_id, force)
    }

    /// To be registered as the listener of finished fan-out attempts.
    pub fn attempt_finished(&self, attempt: &serde_json::Value) -> Result<(), PortError> {
        crate::router::attempt_finished(&*self.ports, attempt)
    }

    /// To be given to the task service as `onLateDeliveryNote`.
    pub fn late_delivery_note(&self, task_id: &str, project_id: &str) -> Result<(), PortError> {
        crate::router::late_delivery_note(&*self.ports, task_id, project_id)
    }

    /// `reapAfterLand` on the ports of the routes, for the land module. Blocks.
    pub fn reap_after_land(&self, task_id: &str, outcome: &str) -> Result<(), PortError> {
        crate::reap::reap_after_land(&*self.ports, task_id, outcome)
    }

    /// `sweepRemoteDelivery` on the ports of the routes, for the land module. Blocks.
    pub fn sweep_remote_delivery(&self, project_id: &str, task_id: &str, reason: &str, over: crate::reap::Sweep) -> Result<(), PortError> {
        crate::reap::sweep_remote_delivery(&*self.ports, project_id, task_id, reason, over)
    }
}

/// Every method and path [`TasksApi::handle`] may answer: what a transport
/// claims. `{x}` is one path segment. Anything else is somebody else's.
pub const ROUTES: &[(&str, &str)] = &[
    ("GET", "/api/tasks/{taskId}"),
    ("PATCH", "/api/tasks/{taskId}"),
    ("POST", "/api/tasks/{taskId}/comments"),
    ("POST", "/api/tasks/{taskId}/run"),
    ("GET", "/api/all-boards/tasks"),
    ("GET", "/api/all-boards/tasks/by-topic/{topicId}"),
    ("GET", "/api/all-boards/tasks/{taskId}/peek"),
    ("GET", "/api/all-boards/tasks/{taskId}"),
    ("GET", "/api/all-boards/chain-check"),
    ("GET", "/api/all-boards/publish-status"),
    ("GET", "/api/all-boards/to-merge"),
    ("GET", "/api/all-boards/settings"),
    ("PATCH", "/api/all-boards/settings"),
    ("GET", "/api/all-boards/projects"),
    ("POST", "/api/all-boards/projects"),
    ("GET", "/api/system/dispatch-capacity"),
    ("GET", "/api/dispatch/memory-queue"),
    ("GET", "/api/dispatch/brakes"),
    ("POST", "/api/dispatch/brakes/lift"),
    ("GET", "/api/mail-waits"),
    ("DELETE", "/api/mail-waits/{waitId}"),
    ("GET", "/api/local-waits"),
    ("DELETE", "/api/local-waits/{waitId}"),
    ("GET", "/api/boards/{projectId}/scheduled-cards"),
    ("POST", "/api/boards/{projectId}/scheduled-cards"),
    ("PATCH", "/api/boards/{projectId}/scheduled-cards/{scheduleId}"),
    ("DELETE", "/api/boards/{projectId}/scheduled-cards/{scheduleId}"),
    ("GET", "/api/boards/{projectId}/night-status"),
    ("GET", "/api/boards/{projectId}/workflow"),
    ("PUT", "/api/boards/{projectId}/workflow"),
    ("GET", "/api/boards/{projectId}/step-owners"),
    ("PUT", "/api/boards/{projectId}/step-owners"),
    ("GET", "/api/boards/{projectId}/reconciler"),
    ("PUT", "/api/boards/{projectId}/reconciler"),
    ("GET", "/api/boards/{projectId}/delegated-sight-oks"),
    ("GET", "/api/boards/{projectId}/settings"),
    ("PATCH", "/api/boards/{projectId}/settings"),
    ("POST", "/api/boards/{projectId}/intake/suggest"),
    ("POST", "/api/boards/{projectId}/publish"),
    ("GET", "/api/boards/{projectId}/publish-diff"),
    ("GET", "/api/boards/{projectId}/autonomy"),
    ("GET", "/api/boards/{projectId}/duplicates"),
    ("GET", "/api/boards/{projectId}/tasks"),
    ("POST", "/api/boards/{projectId}/tasks"),
    ("GET", "/api/boards/{projectId}/tasks/{taskId}"),
    ("PATCH", "/api/boards/{projectId}/tasks/{taskId}"),
    ("DELETE", "/api/boards/{projectId}/tasks/{taskId}"),
    ("GET", "/api/boards/{projectId}/tasks/{taskId}/diff"),
    ("PUT", "/api/boards/{projectId}/tasks/{taskId}/labels"),
    ("POST", "/api/boards/{projectId}/tasks/{taskId}/labels"),
    ("GET", "/api/boards/{projectId}/tasks/{taskId}/attempts"),
    ("POST", "/api/boards/{projectId}/tasks/{taskId}/attempts/{attemptId}/select"),
    ("POST", "/api/boards/{projectId}/tasks/{taskId}/restore"),
    ("POST", "/api/boards/{projectId}/tasks/{taskId}/start-anyway"),
    ("POST", "/api/boards/{projectId}/tasks/{taskId}/stop"),
    ("PUT", "/api/boards/{projectId}/tasks/{taskId}/step-owners"),
    ("POST", "/api/boards/{projectId}/tasks/{taskId}/take"),
    ("POST", "/api/boards/{projectId}/tasks/{taskId}/give-back"),
    ("POST", "/api/boards/{projectId}/tasks/{taskId}/review-ok"),
    ("POST", "/api/boards/{projectId}/tasks/{taskId}/move"),
    ("POST", "/api/boards/{projectId}/tasks/{taskId}/merge"),
    ("POST", "/api/boards/{projectId}/tasks/{taskId}/review"),
    ("POST", "/api/boards/{projectId}/tasks/{taskId}/land"),
    ("GET", "/api/boards/{projectId}/tasks/{taskId}/land"),
    ("POST", "/api/boards/{projectId}/tasks/{taskId}/deploy"),
    ("POST", "/api/boards/{projectId}/tasks/{taskId}/preview"),
    ("POST", "/api/boards/{projectId}/tasks/{taskId}/retitle"),
    ("POST", "/api/boards/{projectId}/tasks/{taskId}/comments"),
    ("POST", "/api/boards/{projectId}/tasks/{taskId}/answers"),
    ("GET", "/api/orchestrator-sessions/{sessionKey}/tasks"),
    ("POST", "/api/orchestrator-sessions/{sessionKey}/tasks"),
    ("POST", "/api/orchestrator-sessions/{sessionKey}/tasks/{taskId}/comments"),
    ("GET", "/api/orchestrator-sessions/{sessionKey}/tasks/{taskId}"),
    ("PATCH", "/api/orchestrator-sessions/{sessionKey}/tasks/{taskId}"),
    ("GET", "/api/sessions/{sessionKey}/tasks"),
    ("POST", "/api/sessions/{sessionKey}/tasks"),
    ("POST", "/api/sessions/{sessionKey}/tasks/{taskId}/comments"),
    ("PUT", "/api/sessions/{sessionKey}/tasks/{taskId}/labels"),
    ("POST", "/api/sessions/{sessionKey}/tasks/{taskId}/labels"),
    ("POST", "/api/sessions/{sessionKey}/mail-waits"),
    ("POST", "/api/sessions/{sessionKey}/pr-waits"),
    ("DELETE", "/api/sessions/{sessionKey}/pr-waits/{waitId}"),
    ("POST", "/api/sessions/{sessionKey}/local-waits"),
    ("DELETE", "/api/sessions/{sessionKey}/local-waits/{waitId}"),
    ("POST", "/api/sessions/{sessionKey}/mail/{op}"),
    ("DELETE", "/api/sessions/{sessionKey}/mail-waits/{waitId}"),
    ("POST", "/api/sessions/{sessionKey}/tasks/{taskId}/defer"),
    ("POST", "/api/sessions/{sessionKey}/tasks/{taskId}/person"),
    ("GET", "/api/sessions/{sessionKey}/big-cards"),
    ("PUT", "/api/sessions/{sessionKey}/big-cards"),
    ("GET", "/api/sessions/{sessionKey}/tasks/{taskId}"),
    ("PATCH", "/api/sessions/{sessionKey}/tasks/{taskId}"),
];
