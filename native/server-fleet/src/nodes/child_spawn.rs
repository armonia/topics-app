//! The outbound leg of a `spawn_agent` child going to a paired node
//! (`lib/subagent-remote-spawn.ts`). A "no" of one node is not yet a "no": the
//! next free one is asked. When none takes it, `Stayed` says why and the local
//! spawn runs (or the caller, who asked for a node, is refused with it).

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

/// Prefix of an isolated child's returning branch: what tells the way back to publish
/// it, across restarts.
pub const ISOLATED_CHILD_BRANCH_PREFIX: &str = "topics-child-wt-";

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
    /// The word of the prompt it was read from.
    pub mac_only_word: Option<String>,
    pub machine: Option<String>,
    pub local_place: Option<String>,
    /// `isolation: "worktree"`: the node's checkout is born from this branch of origin,
    /// with no snapshot of the parent's work, and the branch comes back to be published.
    pub isolated_base: Option<String>,
    /// A follow-up: the temporary branch name of the snapshot, since the child's own may exist here.
    pub snapshot_branch: Option<String>,
    /// A follow-up: the commit the run starts from, instead of the parent's working tree.
    pub start_from: Option<String>,
    pub is_git_repo: bool,
    /// `git remote get-url origin` of `cwd`.
    pub origin_url: Option<String>,
    pub max_bundle_bytes: Option<usize>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ChildSpawn {
    Started { machine_id: String, run_id: String, branch: String },
    Refused { reason: String },
    /// The parent may not start a child now (`status: 429`).
    OverCap { reason: String },
    /// No node takes this spawn: never a candidate, or every free one said no.
    Stayed { reason: String },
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

pub async fn spawn_remote_child(ports: &impl ChildSpawnPorts, input: &ChildSpawnInput) -> ChildSpawn {
    let stay = |reason: String| ChildSpawn::Stayed { reason };
    if let Err(reason) = ports.decide_remote(input) {
        return stay(reason);
    }
    let Some(origin_url) = input.origin_url.as_deref().filter(|u| !u.is_empty()) else {
        return stay("cwd has no git origin, so a node cannot find the project".into());
    };
    let prefix = if input.isolated_base.is_some() { ISOLATED_CHILD_BRANCH_PREFIX } else { "topics-child-" };
    let branch = format!("{prefix}{}", input.id);
    if !ports.is_plain_branch_name(&branch) {
        return stay(format!("\"{branch}\" is not a plain branch name"));
    }

    // Asked only once a node would take it: a child that stays here meets its own gates.
    if ports.pick_node(&[]).is_some() {
        match ports.refusal() {
            Ok(None) => {}
            Ok(Some(reason)) => return ChildSpawn::OverCap { reason },
            Err(reason) => return ChildSpawn::Refused { reason },
        }
    }

    let sent = input.snapshot_branch.as_deref().unwrap_or(&branch);
    let mut asked: Vec<String> = Vec::new();
    let mut refusals: Vec<String> = Vec::new();
    let mut unaddressed = None;
    let mut bytes: Option<Vec<u8>> = None;
    while let Some(node) = ports.pick_node(&asked) {
        // Before the first await: whoever picks next must see this seat taken.
        if !ports.hold_seat(&node.machine_id) {
            // Another spawn took it since the look: look again.
            continue;
        }
        asked.push(node.machine_id.clone());
        let Some(model) = model_for_node(ports, input, &node.machine_id).await else {
            let wanted = input.model.as_deref().unwrap_or("");
            refusals.push(format!("{} does not list a model for \"{wanted}\" (or its catalog cannot be read)", node.name));
            continue;
        };
        if input.isolated_base.is_none() {
            if bytes.is_none() {
                bytes = ports.snapshot_bundle(&input.cwd, sent, CHILD_BUNDLE_MARGIN_COMMITS, input.start_from.as_deref()).await;
            }
            let Some(bundle) = &bytes else { return stay("the snapshot of the parent's checkout could not be taken".into()) };
            if bundle.len() > input.max_bundle_bytes.unwrap_or(MAX_CHILD_BUNDLE_BYTES) {
                return stay(format!("the snapshot of the parent's checkout is too large ({} bytes)", bundle.len()));
            }
        }
        let mut body: Map<String, Value> = [
            ("originTaskId", json!(input.id)),
            ("originUrl", json!(origin_url)),
            ("text", json!(format!("{}{REMOTE_CHILD_ANSWER_RULE}", input.prompt))),
            ("description", json!(input.name)),
            ("model", json!(model)),
            ("effort", json!(input.effort)),
            ("baseBranch", json!(input.isolated_base.as_deref().unwrap_or(sent))),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v))
        .collect();
        if let Some(bundle) = &bytes {
            body.insert("branchBundle".into(), json!(bundle_base64(bundle)));
        }
        match ports.start_run(&node, body).await {
            Ok(Ok(run_id)) => return ChildSpawn::Started { machine_id: node.machine_id, run_id, branch },
            Ok(Err(reason)) => unaddressed = Some(reason),
            // The node said no to this run: the next one is asked.
            Err(error) => {
                ports.warn(&format!("[spawn] remote child {}: {} refused the run: {error}", input.id, node.name));
                refusals.push(format!("{} refused the run: {error}", node.name));
            }
        }
    }
    if !refusals.is_empty() {
        return stay(refusals.join("; "));
    }
    if let Some(reason) = unaddressed {
        return ChildSpawn::Refused { reason };
    }
    stay("no node is online (no paired node with a free seat)".into())
}
