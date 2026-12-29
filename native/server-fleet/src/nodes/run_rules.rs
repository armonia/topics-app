//! The small rules of a node run: bundle ladder, mirror cards, publish blocks,
//! stalls, late comments, card creation.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::sync::LazyLock;

use regex::Regex;
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};

use crate::nodes::client::{bundle_base64, NodeCallError, NodeRunReport};
use crate::nodes::child_spawn::CHILD_BUNDLE_MARGIN_COMMITS;
use crate::nodes::jsval::parse_time;
use crate::ports::nodes::{LateCommentHost, ThreadWords};

// --- node-bundle-ladder.ts

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BundleReach {
    Commits(u32),
    Whole,
}

pub const CARD_BUNDLE_LADDER: [BundleReach; 3] =
    [BundleReach::Commits(0), BundleReach::Commits(CHILD_BUNDLE_MARGIN_COMMITS), BundleReach::Whole];

static PREREQUISITE: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new("(?i)prerequisite|invalid bundle").ok());

/// The node could not verify the bundle.
pub fn is_prerequisite_refusal(error: &NodeCallError) -> bool {
    error.node().is_some_and(|e| e.status == Some(400) && PREREQUISITE.as_ref().is_some_and(|r| r.is_match(&e.message)))
}

/// Retries broader bundles only on a prerequisite refusal.
pub async fn create_run_with_bundle<T, M, MF, C, CF>(mut make: M, mut create: C, ladder: &[BundleReach]) -> Result<Option<T>, NodeCallError>
where
    M: FnMut(BundleReach) -> MF,
    MF: Future<Output = Result<Option<Vec<u8>>, NodeCallError>>,
    C: FnMut(String) -> CF,
    CF: Future<Output = Result<T, NodeCallError>>,
{
    let mut previous: Option<Vec<u8>> = None;
    let mut refusal: Option<NodeCallError> = None;
    for (i, reach) in ladder.iter().enumerate() {
        let Some(bytes) = make(*reach).await? else {
            return match refusal {
                Some(error) if i > 0 => Err(error),
                _ => Ok(None),
            };
        };
        if previous.as_deref() == Some(&bytes[..]) {
            continue;
        }
        let encoded = bundle_base64(&bytes);
        previous = Some(bytes);
        match create(encoded).await {
            Ok(value) => return Ok(Some(value)),
            Err(error) if !is_prerequisite_refusal(&error) || i == ladder.len() - 1 => return Err(error),
            Err(error) => refusal = Some(error),
        }
    }
    match refusal {
        Some(error) => Err(error),
        None => Ok(None),
    }
}

// --- node-child-run.ts

const NODE_RUN_KEY_PREFIX: &str = "node-run:";
const CHILD_BRANCH_PREFIX: &str = "topics-child-";

/// Any card a node mirrors from an origin board.
pub fn is_node_mirror(claude_task_id: Option<&str>) -> bool {
    claude_task_id.is_some_and(|k| k.starts_with(NODE_RUN_KEY_PREFIX))
}

/// A light spawn_agent child on a node: it skips the board's heavy hold.
pub fn is_node_child_run(claude_task_id: Option<&str>, base_branch: Option<&str>, dispatch_weight: Option<&str>) -> bool {
    if dispatch_weight == Some("heavy") {
        return false;
    }
    claude_task_id
        .and_then(|k| k.strip_prefix(NODE_RUN_KEY_PREFIX))
        .filter(|origin| !origin.is_empty())
        .zip(base_branch)
        // A follow-up's run starts from `<snapshot>-next-<ms>`: the child's own name may exist there.
        .is_some_and(|(origin, base)| base.strip_prefix(CHILD_BRANCH_PREFIX).and_then(|rest| rest.strip_prefix(origin)).is_some_and(|rest| rest.is_empty() || rest.starts_with("-next-")))
}

// --- node-publish-block.ts

pub const PUBLISH_BLOCK_MS: i64 = 60 * 60_000;

/// One per dispatcher.
#[derive(Debug, Default)]
pub struct PublishBlocks {
    until: HashMap<(String, String), i64>,
}

impl PublishBlocks {
    pub fn block(&mut self, machine_id: &str, project_id: &str, now: i64, ttl_ms: i64) {
        self.until.insert((machine_id.into(), project_id.into()), now + ttl_ms);
    }

    pub fn is_blocked(&mut self, machine_id: &str, project_id: &str, now: i64) -> bool {
        let key = (machine_id.to_string(), project_id.to_string());
        match self.until.get(&key) {
            Some(until) if *until > now => true,
            Some(_) => {
                self.until.remove(&key);
                false
            }
            None => false,
        }
    }
}

// --- node-run-stall.ts

pub const NODE_STALL_MS: i64 = 3 * 60 * 60_000;
pub const NODE_STALL_OBSERVE_MS: i64 = 20 * 60_000;
pub const NODE_ALIVE_ONLY_MAX_MS: i64 = 12 * 60 * 60_000;

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct StallWatch {
    pub fingerprint: String,
    /// When this process first saw the current fingerprint.
    pub since: i64,
    /// True once the fingerprint changed under this process.
    pub moved: bool,
}

/// Everything in the report that a run doing work would move.
pub fn report_fingerprint(report: &NodeRunReport) -> String {
    let usage = report
        .usage
        .map(|u| format!("{}/{}", topics_server_core::js::number(u.tokens), topics_server_core::js::number(u.cost_cents)))
        .unwrap_or_default();
    let last = report.comments.last().map(|c| c.get("id").map(crate::nodes::jsval::to_string).unwrap_or_default()).unwrap_or_default();
    [
        report.status.as_str(),
        report.dispatch_state.as_deref().unwrap_or(""),
        &report.comments.len().to_string(),
        &last,
        report.delivery_commit.as_deref().unwrap_or(""),
        &usage,
    ]
    .join("|")
}

/// Updates the watch with this poll and says whether the run is stalled.
pub fn observe_run(watch: Option<&StallWatch>, report: &NodeRunReport, now: i64, launched_at: Option<i64>, stall_ms: i64) -> (StallWatch, bool) {
    let fingerprint = report_fingerprint(report);
    let next = match watch {
        None => StallWatch { fingerprint, since: now, moved: false },
        Some(w) if w.fingerprint != fingerprint => StallWatch { fingerprint, since: now, moved: true },
        Some(w) => w.clone(),
    };
    let newest = report.comments.iter().filter_map(|c| parse_time(c["createdAt"].as_str()?)).fold(0, i64::max);
    let report_beat = if next.moved { next.since } else { launched_at.unwrap_or(now).max(newest) };
    let alive = report.alive_at.unwrap_or(0.0) as i64;
    let last_beat = if now - report_beat >= NODE_ALIVE_ONLY_MAX_MS { report_beat } else { report_beat.max(alive) };
    let stalled = report.status != "review" && now - next.since >= NODE_STALL_OBSERVE_MS && now - last_beat >= stall_ms;
    (next, stalled)
}

// --- node-late-comment.ts

pub const NODE_COMMENT_NOTE: &str = "Il tuo commento è arrivato alla corsa nuova";

#[derive(Debug, Clone, Default, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ThreadComment {
    pub author: String,
    pub kind: Option<String>,
    pub quiet: Option<bool>,
    pub content: String,
    pub created_at: String,
    pub media: Vec<String>,
}

/// True when a person wrote after `briefed_at`.
pub fn has_late_person_comment(words: &impl ThreadWords, comments: &[ThreadComment], briefed_at: &str) -> bool {
    let Some(cut) = parse_time(briefed_at) else { return false };
    comments.iter().any(|c| words.is_person_speech(c) && !words.is_machine_note(&c.content) && parse_time(&c.created_at).is_some_and(|t| t > cut))
}

/// Cancels and requeues a run whose brief misses a person's later comment.
#[derive(Debug, Default)]
pub struct LateCommentGate {
    requeued: HashSet<String>,
}

impl LateCommentGate {
    /// True when the slot was freed.
    pub async fn requeue<H: LateCommentHost>(&mut self, host: &H, task_id: &str) -> bool {
        let Some(slot) = host.slot(task_id) else { return false };
        // A delegated run is relaunched with the same brief: it would never carry the comment.
        let Some(briefed_at) = slot.briefed_at.as_deref().filter(|b| !b.is_empty()) else { return false };
        let comments = host.comments(task_id);
        if slot.delegated || !has_late_person_comment(host.words(), &comments, briefed_at) {
            return false;
        }
        // A Stop parked the card on purpose.
        if host.task(task_id).is_some_and(|t| host.words().is_parked(&t)) {
            return false;
        }
        if let Err(error) = host.cancel_run(&slot).await {
            host.log(&format!("nodo: la corsa {} non si è cancellata dopo un commento: {error}", slot.run_id));
            return false;
        }
        // Stop and Start may have bound the card to a new run while cancelling.
        if host.slot(task_id).is_none_or(|s| s.run_id != slot.run_id) {
            return false;
        }
        host.forget_run(task_id);
        if host.task(task_id).is_none_or(|t| t.status != "in_progress" || host.words().is_parked(&t)) {
            return false;
        }
        self.requeued.insert(task_id.to_string());
        if let Err(error) = host.release_and_requeue(task_id) {
            host.log(&format!("nodo: la card {task_id} non è tornata in coda dopo un commento: {error}"));
        }
        true
    }

    /// One service note per replaced run.
    pub fn write_note<H: LateCommentHost>(&mut self, host: &H, task_id: &str) {
        if self.requeued.remove(task_id) {
            host.add_replacing_note(task_id, NODE_COMMENT_NOTE, &format!("{NODE_COMMENT_NOTE}."));
        }
    }
}

// --- node-run-create-gate.ts

pub const NODE_RUN_CREATE_ERROR: &str = "create_task is not available in a run on a node: this node's board is not the primary's, so the card would exist only here and never reach the board you are working for. Do NOT recreate it. Put the follow-up in your delivery comment (what to open, on which machine, why) and the reviewer opens the card on the primary.";
pub const NODE_RUN_CREATE_CODE: &str = "node_run_cannot_create_card";

/// Is this the topic of a node mirror card? A card born from it never reaches the primary.
pub fn topic_is_node_run(db: &Connection, topic_id: Option<&str>) -> rusqlite::Result<bool> {
    let Some(topic_id) = topic_id.filter(|t| !t.is_empty()) else { return Ok(false) };
    let sql = format!(
        "SELECT 1 FROM tasks WHERE assigned_topic_id = ? AND claude_task_id LIKE '{NODE_RUN_KEY_PREFIX}%' AND COALESCE(archived, 0) = 0 LIMIT 1"
    );
    Ok(db.query_row(&sql, [topic_id], |_| Ok(())).optional()?.is_some())
}
