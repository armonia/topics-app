//! `background-probes.ts`: the doors to a session's background work, asked of
//! every registered provider. A probe that fails claims nothing.

use std::collections::HashSet;
use std::sync::Arc;

use async_trait::async_trait;
use serde::Serialize;

use super::ports::{AttentionBackground, BackgroundProbe, BackgroundWorkDetail, CommandWork, ProbeFailed};
use crate::api::{AbortReason, Provider};

/// `registeredProviders()`, in registration order.
pub type Probes = [Arc<dyn BackgroundProbe>];

/// A registered provider, asked about the work and told to stop it.
struct Registered(Arc<dyn Provider>);

#[async_trait]
impl BackgroundProbe for Registered {
    fn has_background_work(&self, session_key: &str) -> Result<bool, ProbeFailed> {
        Ok(self.0.has_background_work(session_key))
    }
    fn can_abort(&self) -> bool {
        true
    }
    async fn abort(&self, session_key: &str, reason: AbortReason) -> Result<(), ProbeFailed> {
        self.0.abort(session_key, None, reason).await.map_err(|_| ProbeFailed)
    }
}

/// The probes of `providers`, for [`stop_background_only`].
pub fn stop_probes(providers: Vec<Arc<dyn Provider>>) -> Vec<Arc<dyn BackgroundProbe>> {
    providers.into_iter().map(|p| Arc::new(Registered(p)) as Arc<dyn BackgroundProbe>).collect()
}

pub fn session_has_background_work(probes: &Probes, session_key: &str) -> bool {
    probes.iter().any(|p| matches!(p.has_background_work(session_key), Ok(true)))
}

/// `running`, `wake-queued` or `none`.
pub fn session_background_state(probes: &Probes, session_key: &str) -> String {
    probes
        .iter()
        .filter_map(|p| p.background_state(session_key).ok().flatten())
        .find(|s| !s.is_empty() && s != "none")
        .unwrap_or_else(|| "none".into())
}

/// The stall detector's hold: only work that can speak inside the turn it watches.
pub fn stall_background_hold(probes: Vec<Arc<dyn BackgroundProbe>>, session_key: String) -> impl Fn() -> bool {
    move || probes.iter().any(|p| matches!(p.has_task_work(&session_key), Ok(true)))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BackgroundStop {
    None,
    Stopped,
    Failed,
}

/// The Stop of a session's background work, sent to the provider that has it.
pub async fn stop_background_work(probes: &Probes, session_key: &str, reason: AbortReason) -> BackgroundStop {
    // A stall or wall-clock stop that finds no turn open was for a turn now over.
    if !matches!(reason, AbortReason::User | AbortReason::Superseded) {
        return BackgroundStop::None;
    }
    for probe in probes {
        match probe.has_background_work(session_key) {
            Err(_) => return BackgroundStop::Failed,
            Ok(false) => continue,
            Ok(true) if !probe.can_abort() => continue,
            Ok(true) => {}
        }
        if probe.abort(session_key, reason).await.is_err() {
            return BackgroundStop::Failed;
        }
        return match probe.has_background_work(session_key) {
            Ok(false) => BackgroundStop::Stopped,
            _ => BackgroundStop::Failed,
        };
    }
    BackgroundStop::None
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct StopAnswer {
    pub ok: bool,
    pub reason: &'static str,
    pub cleared: bool,
}

/// The Stop route's answer when no turn is open; `None` when there is nothing to stop.
pub async fn stop_background_only(probes: &Probes, session_key: &str, reason: AbortReason, on_stopped: impl FnOnce()) -> Option<StopAnswer> {
    let (ok, reason) = match stop_background_work(probes, session_key, reason).await {
        BackgroundStop::None => return None,
        BackgroundStop::Stopped => {
            on_stopped();
            (true, "background_stopped")
        }
        BackgroundStop::Failed => (false, "background_failed"),
    };
    Some(StopAnswer { ok, reason, cleared: false })
}

/// Every session with background work.
pub fn sessions_with_background_work(probes: &Probes) -> Vec<String> {
    probes.iter().flat_map(|p| p.background_session_keys().unwrap_or_default()).collect()
}

/// What the chat names, from the provider that has the work.
pub fn session_background_detail(probes: &Probes, session_key: &str) -> BackgroundWorkDetail {
    probes.iter().find_map(|p| p.background_work_detail(session_key).ok().flatten()).unwrap_or_default()
}

/// The provider's tasks, then the running commands. Commands alone have no
/// age: `lastSignalAt` 0.
fn detail_with_commands(session_key: &str, provider: Option<BackgroundWorkDetail>, commands: Option<&dyn CommandWork>) -> BackgroundWorkDetail {
    let own = commands.and_then(|c| c.tasks(session_key).ok()).unwrap_or_default();
    match provider {
        None => BackgroundWorkDetail { tasks: own, last_signal_at: 0.0 },
        Some(mut detail) => {
            detail.tasks.extend(own);
            detail
        }
    }
}

fn command_sessions(commands: Option<&dyn CommandWork>) -> Vec<String> {
    commands.and_then(|c| c.sessions().ok()).unwrap_or_default()
}

/// The topic of a session, as the caller knows it.
pub type TopicOf<'a> = dyn Fn(&str) -> Option<(String, Option<String>)> + 'a;

/// A turn row of `/api/topics/streaming`.
#[derive(Debug, Clone, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnStatusRow {
    pub topic_id: String,
    pub session_key: String,
    /// `streaming` or `waiting`.
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub awaiting_since: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background: Option<BackgroundWorkDetail>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundStatusRow {
    pub topic_id: String,
    pub session_key: String,
    /// Always `background`.
    pub state: &'static str,
    #[serde(flatten)]
    pub detail: BackgroundWorkDetail,
}

#[derive(Debug, Clone, Serialize)]
#[serde(untagged)]
pub enum StatusRow {
    Turn(TurnStatusRow),
    Background(BackgroundStatusRow),
}

fn unique(keys: impl Iterator<Item = String>) -> Vec<String> {
    let mut seen = HashSet::new();
    keys.filter(|k| seen.insert(k.clone())).collect()
}

/// The rows of the sessions with no turn open but work a closed one left running.
pub fn background_status_rows(probes: &Probes, listed: &[&str], topic_of: &TopicOf<'_>, commands: Option<&dyn CommandWork>) -> Vec<BackgroundStatusRow> {
    let provider: HashSet<String> = sessions_with_background_work(probes).into_iter().collect();
    let keys = unique(sessions_with_background_work(probes).into_iter().chain(command_sessions(commands)));
    let mut rows = Vec::new();
    for key in keys {
        if listed.contains(&key.as_str()) {
            continue;
        }
        let Some((topic_id, Some(session_key))) = topic_of(&key) else { continue };
        if session_key.is_empty() {
            continue;
        }
        let own = provider.contains(&key).then(|| session_background_detail(probes, &key));
        let detail = detail_with_commands(&key, own, commands);
        rows.push(BackgroundStatusRow { topic_id, session_key, state: "background", detail });
    }
    rows
}

/// The whole answer of `/api/topics/streaming`: a new turn does not end the
/// work, so the turn row names it; then the sessions with work and no turn.
pub fn with_background_work(probes: &Probes, turns: &[TurnStatusRow], topic_of: &TopicOf<'_>, commands: Option<&dyn CommandWork>) -> Vec<StatusRow> {
    let busy: HashSet<String> = sessions_with_background_work(probes).into_iter().collect();
    let running: HashSet<String> = command_sessions(commands).into_iter().collect();
    let mut rows: Vec<StatusRow> = turns
        .iter()
        .map(|row| {
            let mut row = row.clone();
            let key = row.session_key.clone();
            if busy.contains(&key) || running.contains(&key) {
                let own = busy.contains(&key).then(|| session_background_detail(probes, &key));
                let detail = detail_with_commands(&key, own, commands.filter(|_| running.contains(&key)));
                if !detail.tasks.is_empty() {
                    row.background = Some(detail);
                }
            }
            StatusRow::Turn(row)
        })
        .collect();
    let listed: Vec<&str> = turns.iter().map(|t| t.session_key.as_str()).collect();
    rows.extend(background_status_rows(probes, &listed, topic_of, commands).into_iter().map(StatusRow::Background));
    rows
}

/// What a chat waits on: the first provider that can tell. `None` when none can.
pub fn session_attention_background(probes: &Probes, session_key: &str) -> Option<AttentionBackground> {
    let mut answer = None;
    for probe in probes {
        let Ok(Some(found)) = probe.attention_background(session_key) else { continue };
        if found.count > 0.0 || !found.tasks.is_empty() {
            return Some(found);
        }
        answer.get_or_insert(found);
    }
    answer
}
