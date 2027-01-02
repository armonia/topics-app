//! Choosing the machine and launching a run on it: the lookups, the git facts of
//! the checkout, the brief and the `node-run` hook of `server/boot/dispatcher.ts`.

use std::future::Future;
use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{json, Map, Value};
use topics_server_core::{dirs, work_branch};
use topics_server_dispatcher::ports::{PortError, PortFuture, PortResult};
use topics_server_dispatcher::ports_helpers::SupportHost;
use topics_server_dispatcher::ports_remote::{NodeError, NodeResult};
use topics_server_dispatcher::support::board_language;
use topics_server_fleet::nodes::client::{self, NodeCallError, NODE_RUN_BODY_LIMIT_BYTES};
use topics_server_fleet::nodes::run_brief;
use topics_server_fleet::nodes::run_rules::{self, ThreadComment};
use topics_server_fleet::ports::nodes::{TaskState, ThreadWords};
use topics_server_metering::machine::node_token;
use topics_server_remote_agents::cloud::api::CloudError;
use topics_server_remote_agents::cloud::node::{is_cloud_base_url, CLOUD_NODE_TOKEN};
use topics_server_remote_agents::cloud::session_prompt::CreateRunBody;
use topics_server_shared::services::lifecycle_hooks::LifecycleHooks;
use topics_server_worktrees::branches as trees;

use super::super::host_ports::{on_main, on_thread, wait};
use super::super::DispatcherHost;
use super::{machines, RemoteNodes};
use crate::wire::landing::LandingDesk;
use crate::wire::remote_agents::CloudLane;

fn filled(value: Option<&str>) -> Option<String> {
    value.filter(|v| !v.is_empty()).map(str::to_string)
}

fn state_dir(lane: &RemoteNodes) -> String {
    dirs::state_dir(&lane.app.root).to_string_lossy().into_owned()
}

pub(super) fn base_url_of(lane: &RemoteNodes, machine_id: &str) -> Option<String> {
    filled(machines::row(&lane.app, machine_id)?["baseUrl"].as_str())
}

/// The cloud answers to its login, a paired node to the token file.
pub(super) fn token_of(lane: &RemoteNodes, machine_id: &str) -> Option<String> {
    if is_cloud_base_url(base_url_of(lane, machine_id).as_deref()) {
        return Some(CLOUD_NODE_TOKEN.into());
    }
    node_token::read_node_token(&state_dir(lane), machine_id).ok().flatten()
}

pub(super) fn delegated_token_of(lane: &RemoteNodes, machine_id: &str, capability_id: &str) -> Option<String> {
    node_token::read_delegated_node_token(&state_dir(lane), machine_id, capability_id).ok().flatten()
}

pub(super) fn name_of(lane: &RemoteNodes, machine_id: &str) -> Option<String> {
    filled(machines::row(&lane.app, machine_id)?["name"].as_str())
}

pub(super) fn local_machine_id(lane: &RemoteNodes) -> Option<String> {
    let store = machines::store(&lane.app);
    let found = wait(async move {
        match store.get_local().await {
            Ok(Some(row)) => Ok(Some(row)),
            _ => store.upsert_local().await.map(Some),
        }
    });
    let row = found.ok()?.map_err(|e| eprintln!("[dispatcher] the local machine row: {e}")).ok()??;
    filled(row.id.as_str())
}

pub(super) fn project_path_of(lane: &RemoteNodes, project_id: &str) -> Option<String> {
    machines::project_path(&lane.app, project_id)
}

/// The Claude cloud signs its own branch.
pub(super) fn skips_git_identity(_lane: &RemoteNodes, base_url: &str) -> bool {
    is_cloud_base_url(Some(base_url))
}

pub(super) fn cloud_pace_hold(lane: &RemoteNodes, task: &Value, base_url: &str) -> Option<String> {
    if !is_cloud_base_url(Some(base_url)) {
        return None;
    }
    machines::cloud_pace_reason(&lane.app, task)
}

/// `TOPICS_CLOUD_PACE_RELEASE_MINUTES`, 0 = at once.
fn release_ms(written: Option<&str>) -> i64 {
    let minutes = written.map(str::trim).filter(|raw| !raw.is_empty()).and_then(|raw| raw.parse::<f64>().ok()).filter(|n| n.is_finite() && *n >= 0.0);
    (minutes.unwrap_or(10.0) * 60_000.0) as i64
}

pub(super) fn cloud_pace_release_ms(_lane: &RemoteNodes) -> i64 {
    release_ms(std::env::var("TOPICS_CLOUD_PACE_RELEASE_MINUTES").ok().as_deref())
}

fn checkout(lane: &RemoteNodes, project_id: &str) -> Option<PathBuf> {
    machines::project_path(&lane.app, project_id).map(PathBuf::from)
}

pub(super) fn origin_url_of(lane: &RemoteNodes, project_id: &str) -> PortFuture<PortResult<Option<String>>> {
    let repo = checkout(lane, project_id);
    on_thread(move || Ok(repo.and_then(|r| trees::origin_url_of(&r))))
}

pub(super) fn has_git_identity(_lane: &RemoteNodes) -> bool {
    true
}

pub(super) fn git_identity_of(lane: &RemoteNodes, project_id: &str) -> PortFuture<PortResult<Option<Value>>> {
    let repo = checkout(lane, project_id);
    on_thread(move || {
        let identity = repo.and_then(|r| topics_server_worktrees::git::repo_identity(&r));
        Ok(identity.map(|i| json!({ "name": i.name, "email": i.email })))
    })
}

pub(super) fn ensure_branch_on_origin(lane: &RemoteNodes, project_id: &str, branch: &str) -> Option<PortFuture<PortResult<Value>>> {
    let desk = lane.app.services.find::<LandingDesk>()?;
    let (repo, branch) = (checkout(lane, project_id), branch.to_string());
    Some(on_thread(move || {
        Ok(match trees::ensure_branch_on_origin(&desk.host, repo.as_deref(), &branch) {
            Ok(()) => json!({ "ok": true }),
            Err(no) => {
                let mut answer = json!({ "ok": false, "reason": no.reason });
                if let Some(guard) = no.guard {
                    answer["guard"] = guard.into();
                }
                answer
            }
        })
    }))
}

fn node_error(error: NodeCallError) -> NodeError {
    match error {
        NodeCallError::Node(e) => NodeError {
            node: true,
            reason: serde_json::to_value(e.reason).ok().and_then(|r| r.as_str().map(str::to_string)),
            status: e.status.map(i64::from),
            message: e.message,
        },
        other => NodeError { message: other.to_string(), ..Default::default() },
    }
}

fn cloud_failure(error: CloudError) -> NodeError {
    NodeError {
        node: error.reason().is_some(),
        reason: error.reason().map(str::to_string),
        status: error.status().map(i64::from),
        message: error.message().to_string(),
    }
}

fn plain(message: impl Into<String>) -> NodeError {
    NodeError { message: message.into(), ..Default::default() }
}

/// A node call on the server's runtime, awaited by the engine.
fn on_server<T: Send + 'static>(call: impl Future<Output = NodeResult<T>> + Send + 'static) -> PortFuture<NodeResult<T>> {
    let answered = on_main(async move { Ok::<_, PortError>(call.await) });
    Box::pin(async move { answered.await.unwrap_or_else(|e| Err(plain(e.message))) })
}

/// What `createRun` is given: where the node is and what it is told.
struct Run {
    base_url: String,
    token: String,
    body: Map<String, Value>,
    capability: Option<String>,
}

impl Run {
    fn read(input: &Value) -> Run {
        let text = |v: &Value| v.as_str().unwrap_or_default().to_string();
        Run {
            base_url: text(&input["baseUrl"]),
            token: text(&input["token"]),
            body: input["body"].as_object().cloned().unwrap_or_default(),
            capability: input["delegation"]["capabilityId"].as_str().map(str::to_string),
        }
    }
}

/// `git config topics.mainBranch` is not cloned: a repository that declares one says it in the run.
fn declare_work_branch(lane: &RemoteNodes, project_id: Option<&str>, run: &mut Run) {
    let declared = project_id.and_then(|id| checkout(lane, id)).and_then(|repo| work_branch::configured(&repo));
    if let Some(branch) = declared {
        run.body.insert("workBranch".into(), branch.into());
    }
}

pub(super) fn create_run(lane: &RemoteNodes, input: &Value) -> PortFuture<NodeResult<Value>> {
    let mut run = Run::read(input);
    let task = run.body.get("originTaskId").and_then(Value::as_str).map(str::to_string);
    let project = task.and_then(|id| {
        lane.app.ctx.db.read_blocking(|c| c.query_row("SELECT project_id FROM tasks WHERE id = ?1", [&id], |r| r.get::<_, Option<String>>(0))).ok().flatten()
    });
    declare_work_branch(lane, project.as_deref(), &mut run);
    let app = lane.app.clone();
    on_server(async move {
        if is_cloud_base_url(Some(&run.base_url)) {
            let cloud = app.services.find::<CloudLane>().ok_or_else(|| plain("the Claude cloud is off on this server"))?;
            let body: CreateRunBody = serde_json::from_value(Value::Object(run.body)).map_err(|e| plain(e.to_string()))?;
            let run_id = cloud.node.create_run(&body).await.map_err(cloud_failure)?;
            return Ok(json!({ "runId": run_id }));
        }
        let client = crate::wire::fleet::node_client(&app).ok_or_else(|| plain("no node client on this server"))?;
        let run_id = client.create_run(&run.base_url, &run.token, &run.body, run.capability.as_deref()).await.map_err(node_error)?;
        Ok(json!({ "runId": run_id }))
    })
}

fn reach_of(reach: run_rules::BundleReach) -> trees::BundleReach {
    match reach {
        run_rules::BundleReach::Commits(n) => trees::BundleReach::Margin(n),
        run_rules::BundleReach::Whole => trees::BundleReach::Whole,
    }
}

/// The node cannot reach origin: the branch rides with the run, wider at each
/// prerequisite refusal.
pub(super) fn create_run_with_bundle(
    lane: &RemoteNodes,
    input: &Value,
    project_id: &str,
    branch: &str,
) -> Option<PortFuture<NodeResult<Option<Value>>>> {
    let desk = lane.app.services.find::<LandingDesk>()?;
    let mut run = Run::read(input);
    declare_work_branch(lane, Some(project_id), &mut run);
    let run = Arc::new(run);
    let (repo, branch, app) = (checkout(lane, project_id), branch.to_string(), lane.app.clone());
    Some(on_server(async move {
        let client = crate::wire::fleet::node_client(&app).ok_or_else(|| plain("no node client on this server"))?;
        let make = |reach| {
            let (desk, repo, branch) = (desk.clone(), repo.clone(), branch.clone());
            async move {
                tokio::task::spawn_blocking(move || trees::bundle_branch_for_node(&desk.host, repo.as_deref(), &branch, reach_of(reach)))
                    .await
                    .map_err(|e| NodeCallError::Other(e.to_string()))
            }
        };
        let create = |bundle: String| {
            let (client, run) = (client.clone(), run.clone());
            async move {
                let mut body = run.body.clone();
                body.insert("branchBundle".into(), bundle.into());
                client.create_run(&run.base_url, &run.token, &body, run.capability.as_deref()).await
            }
        };
        let created = run_rules::create_run_with_bundle(make, create, &run_rules::CARD_BUNDLE_LADDER).await.map_err(node_error)?;
        Ok(created.map(|run_id| json!({ "runId": run_id })))
    }))
}

/// The user's `node-run` hook; without one the node is taken as ready.
pub(super) fn run_node_hook(lane: &RemoteNodes, _machine_id: &str, payload: &Value) -> PortFuture<PortResult<Value>> {
    let hooks = lane.app.services.find::<LifecycleHooks>();
    let payload = payload.as_object().cloned().unwrap_or_default();
    on_main(async move {
        let Some(hooks) = hooks else { return Ok(json!({ "ok": true })) };
        let outcome = hooks.run("node-run", &payload).await;
        Ok(json!({ "ok": outcome.ok, "reason": outcome.reason }))
    })
}

pub(super) fn assert_run_body_fits(_lane: &RemoteNodes, body: &Value) -> NodeResult<()> {
    let Some(body) = body.as_object() else { return Ok(()) };
    client::assert_run_body_fits(body, NODE_RUN_BODY_LIMIT_BYTES).map_err(node_error)
}

struct Words;

impl ThreadWords for Words {
    fn acceptance_bar_block(&self, bar: &str) -> String {
        use topics_server_tasks::pure::board_base::ACCEPTANCE_BAR_RULE;
        format!("{}\n\n{ACCEPTANCE_BAR_RULE}", topics_server_tasks::pure::board_base::acceptance_bar_line(bar))
    }
    fn is_system_send_back(&self, content: &str) -> bool {
        topics_server_shared::services::red_bounce::is_system_send_back(content)
    }
    fn is_agent_author(&self, author: &str) -> bool {
        topics_server_tasks::pure::comment_author::is_agent_author(Some(author))
    }
    fn is_person_speech(&self, c: &ThreadComment) -> bool {
        topics_server_tasks::pure::board_questions::is_person_speech(c.kind.as_deref(), Some(&c.author), c.quiet)
    }
    fn is_machine_note(&self, content: &str) -> bool {
        topics_server_tasks::pure::board_parking::is_machine_note(content)
    }
    fn is_parked(&self, task: &TaskState) -> bool {
        task.status == "backlog" || task.dispatch_state.as_deref() == Some(topics_server_tasks::pure::board_base::PARKED_STOPPED)
    }
    fn crosses_review(&self, content: &str) -> bool {
        topics_server_tasks::pure::board_base::parse_status_event(content).is_some_and(|move_| move_.from == "review" || move_.to == "review")
    }
    fn language_directive(&self, lang: &str) -> String {
        topics_server_chat::checks::topics_agent_prompt::language_directive(lang).to_string()
    }
}

fn thread(comments: &Value) -> Vec<ThreadComment> {
    let text = |c: &Value, key: &str| c[key].as_str().unwrap_or_default().to_string();
    let one = |c: &Value| ThreadComment {
        author: text(c, "author"),
        kind: c["kind"].as_str().map(str::to_string),
        quiet: c["quiet"].as_bool(),
        content: text(c, "content"),
        created_at: text(c, "createdAt"),
        media: c["media"].as_array().map(|m| m.iter().filter_map(|p| p.as_str().map(str::to_string)).collect()).unwrap_or_default(),
    };
    comments.as_array().map(|all| all.iter().map(one).collect()).unwrap_or_default()
}

/// `lastRoundAt` of the card's thread.
pub(super) fn last_round_at(comments: &[Value]) -> Option<String> {
    run_brief::last_round_at(&Words, &thread(&Value::Array(comments.to_vec())))
}

/// The card's description, bar and thread, closed by the board's language.
pub(super) fn node_run_description(lane: &RemoteNodes, project_id: &str, description: &Value, comments: &Value, bar: &Value) -> String {
    let words = Words;
    let own = run_brief::node_run_description(&words, description.as_str(), &thread(comments), bar.as_str());
    let host = DispatcherHost { app: lane.app.clone() };
    let host: &dyn SupportHost = &host;
    let settings = lane.app.ctx.db.read_blocking(|c| {
        c.query_row("SELECT language FROM board_settings WHERE project_id = ?1", [project_id], |r| r.get::<_, Option<String>>(0))
            .or_else(|_| Ok(None))
    });
    let lang = board_language(host, settings.ok().flatten().as_deref());
    run_brief::with_node_run_language(&words, &own, Some(&lang))
}

/// The card's own branch: its delivery, or the one kept when it was sent back.
pub(super) fn carried_branch(_lane: &RemoteNodes, task: &Value, skip: &[String]) -> Option<String> {
    let field = |key: &str| task.get(key).and_then(Value::as_str);
    let skip = skip.iter().cloned().collect();
    trees::carried_branch(field("deliveryBranch"), field("priorBranch"), &skip).map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_release_of_the_pace_brake_reads_minutes_and_falls_back_to_ten() {
        assert_eq!(release_ms(None), 600_000);
        assert_eq!(release_ms(Some("  ")), 600_000);
        assert_eq!(release_ms(Some("-1")), 600_000);
        assert_eq!(release_ms(Some("0")), 0);
        assert_eq!(release_ms(Some("2.5")), 150_000);
    }

    #[test]
    fn a_node_refusal_keeps_its_reason_and_status() {
        let answered = client::NodeError { reason: client::NodeFailureReason::BranchUnreachable, status: Some(409), message: "no".into() };
        let error = node_error(NodeCallError::Node(answered));
        assert_eq!((error.node, error.reason.as_deref(), error.status), (true, Some("branch_unreachable"), Some(409)));
        assert!(!node_error(NodeCallError::Other("x".into())).node);
        let waits = cloud_failure(CloudError::Wait("full".into()));
        assert_eq!((waits.node, waits.reason.as_deref()), (true, Some("cloud_wait")));
    }

    #[test]
    fn the_brief_carries_the_bar_and_what_was_said() {
        let said = json!([{ "author": "Sam", "kind": "comment", "content": "use port 80", "createdAt": "2026-01-01T00:00:00.000Z" }]);
        let brief = run_brief::node_run_description(&Words, Some("build it"), &thread(&said), Some("tests pass"));
        assert!(brief.starts_with("build it\n\nAcceptance bar (how this card is known to be done): tests pass"), "{brief}");
        assert!(brief.contains("use port 80"), "{brief}");
    }
}
