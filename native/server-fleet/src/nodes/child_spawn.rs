//! The outbound leg of a `spawn_agent` child going to a paired node
//! (`lib/subagent-remote-spawn.ts`). A "no" at any step is `None`: the local
//! spawn then runs unchanged.

use std::sync::LazyLock;

use regex::Regex;
use serde_json::{json, Map, Value};

use crate::nodes::client::bundle_base64;
use crate::nodes::jsval::trim;
use crate::ports::nodes::ChildSpawnPorts;

pub const MAX_CHILD_BUNDLE_BYTES: usize = 64 * 1024 * 1024;
pub const CHILD_BUNDLE_MARGIN_COMMITS: u32 = 200;

pub const REMOTE_CHILD_ANSWER_RULE: &str = "

---
Your result goes back to a chat that cannot open attachments, previews or files, and reads only your card comments.
Put the COMPLETE answer (every table, figure and finding the task asks for) as plain text in comment_task comments before you move to review, split over several comments if it is long. Never refer to an attachment or to a 'final message' instead of writing the content. The review summary can stay short.";

static MODEL_ALIAS: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"(?i-u)^(opus|sonnet|haiku|fable)(\[1m\])?$").ok());

/// The model id a node's card accepts. `None` = the node lists no model of that
/// family; `Some(model)` passes a full id (or nothing) through.
pub fn node_model_of(ports: &impl ChildSpawnPorts, model: Option<&str>, available: &[String]) -> Option<Option<String>> {
    let captures = model.and_then(|m| MODEL_ALIAS.as_ref()?.captures(trim(m)));
    let Some(captures) = captures else { return Some(model.map(str::to_string)) };
    let family = captures.get(1).map(|m| m.as_str().to_ascii_lowercase()).unwrap_or_default();
    let id = ports.newest_of_family(&family, available).filter(|id| !id.is_empty())?;
    Some(Some(if captures.get(2).is_some() { ports.long_variant_of(&id, available) } else { id }))
}

#[derive(Debug, Clone, Default)]
pub struct ChildSpawnInput {
    pub id: String,
    pub cwd: String,
    pub prompt: String,
    pub name: String,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub runtime: Option<String>,
    pub mac_only_resource: Option<String>,
    pub machine: Option<String>,
    pub local_place: Option<String>,
    pub is_git_repo: bool,
    /// `git remote get-url origin` of `cwd`.
    pub origin_url: Option<String>,
    pub max_bundle_bytes: Option<usize>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ChildSpawn {
    Started { machine_id: String, run_id: String, branch: String },
    Refused { reason: String },
}

async fn model_for_node(ports: &impl ChildSpawnPorts, input: &ChildSpawnInput, machine_id: &str) -> Option<Option<String>> {
    let model = input.model.as_deref();
    let is_alias = model.is_some_and(|m| MODEL_ALIAS.as_ref().is_some_and(|r| r.is_match(trim(m))));
    if !is_alias {
        return Some(input.model.clone());
    }
    let base_url = ports.base_url_of(machine_id).filter(|s| !s.is_empty())?;
    let token = ports.token_of(machine_id).filter(|s| !s.is_empty())?;
    let listed = ports.node_models(&base_url, &token).await?;
    node_model_of(ports, model, &listed)
}

pub async fn spawn_remote_child(ports: &impl ChildSpawnPorts, input: &ChildSpawnInput) -> Option<ChildSpawn> {
    if !ports.decide_remote(input) {
        return None;
    }
    let origin_url = input.origin_url.as_deref().filter(|u| !u.is_empty())?;
    let node = ports.pick_node()?;
    // Before the first await: whoever picks next must see this seat taken.
    ports.hold_seat(&node.machine_id);
    let branch = format!("topics-child-{}", input.id);
    if !ports.is_plain_branch_name(&branch) {
        return None;
    }
    let model = model_for_node(ports, input, &node.machine_id).await?;
    let bytes = ports.snapshot_bundle(&input.cwd, &branch, CHILD_BUNDLE_MARGIN_COMMITS).await?;
    if bytes.len() > input.max_bundle_bytes.unwrap_or(MAX_CHILD_BUNDLE_BYTES) {
        return None;
    }
    let body: Map<String, Value> = [
        ("originTaskId", json!(input.id)),
        ("originUrl", json!(origin_url)),
        ("text", json!(format!("{}{REMOTE_CHILD_ANSWER_RULE}", input.prompt))),
        ("description", json!(input.name)),
        ("model", json!(model)),
        ("effort", json!(input.effort)),
        ("baseBranch", json!(branch)),
        ("branchBundle", json!(bundle_base64(&bytes))),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_string(), v))
    .collect();
    match ports.start_run(&node, body).await {
        Ok(Ok(run_id)) => Some(ChildSpawn::Started { machine_id: node.machine_id, run_id, branch }),
        Ok(Err(reason)) => Some(ChildSpawn::Refused { reason }),
        // The node said no to this run: the child stays here.
        Err(error) => {
            ports.warn(&format!("[spawn] remote child {}: {} refused the run, staying local: {error}", input.id, node.name));
            None
        }
    }
}
