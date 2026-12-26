//! What area `product` needs from parts owned by other cards. One trait per use,
//! only the functions called here. Values cross as JSON.

use std::collections::HashMap;
use std::future::Future;

use serde_json::Value;

use super::text::Reason;

/// Rules of the board and of the shared modules that the plan reads.
pub trait PlanRules {
    /// `isAgentWorking` (shared/board.ts).
    fn is_agent_working(&self, dispatch_state: Option<&str>) -> bool;
    /// `awaitsHuman` (shared/workflow.ts), over a plan card.
    fn awaits_human(&self, card: &Value) -> bool;
    /// `isGroupingParent` (shared/grouping-parent.ts), over a task row.
    fn is_grouping_parent(&self, task: &Value, open_kids: u32) -> bool;
    /// `waitOnPerson` (shared/waits-on-person.ts): does the card wait for the person?
    fn waits_on_person(&self, task: &Value, comments: &[Value], owner_names: &[String], now_ms: i64) -> bool;
    /// `readWorkflowRules(db, projectId).scheduledReviewMinutes`, 0 on failure.
    fn scheduled_review_minutes(&self, project_id: &str) -> f64;
    /// `resolveOwnerNames` (app-settings).
    fn owner_names(&self) -> Vec<String>;
    /// `findDuplicateGroups` (shared/task-similarity.ts): (survivor id, duplicate ids).
    fn duplicate_groups(&self, cards: &[Value]) -> Vec<(String, Vec<String>)>;
    /// `mergedParentMap(familyLinks(loadFamilyRows(db)))`, then `formatProjectFamilyLabel(projectFamilyLabel(..))`
    /// for each id, with `name_of` as the fallback name of every project involved.
    fn family_labels(&self, ids: &[String], name_of: &dyn Fn(&str) -> String) -> Vec<String>;
    /// `unregisteredProjectName` (shared/project-name.ts).
    fn unregistered_project_name(&self, id: &str) -> String;
    /// `sortProjectGroups` (shared/project-order.ts): the order, as indexes into `items` (id, name, waiting).
    fn sort_project_groups(&self, items: &[(String, String, bool)]) -> Vec<usize>;
    /// `PLAN_SOURCE_KINDS` (shared/plan.ts).
    fn plan_source_kinds(&self) -> Vec<String>;
    /// `resolveTaskIdRef(db, ref, projectId)`: the full id, or the sentence of the conflict.
    fn resolve_card(&self, reference: &str, project_id: &str) -> Result<String, String>;
    /// `parseStatusEvent` (shared/board.ts): `(from, to)`.
    fn parse_status_event(&self, content: &str) -> Option<(String, String)>;
}

/// `projectIdForPath` (shared/board.ts).
pub trait ProjectIds {
    fn project_id_for_path(&self, path: &str) -> String;
}

/// `projectPanesKey` (shared/project-keys.ts).
pub trait PaneKeys {
    fn project_panes_key(&self, project_path: &str) -> String;
}

/// The family rules of the project store (shared/project-family.ts,
/// services/project-path-resolver.ts, project-family-rows.ts). The `projects`
/// table has its writer there: the backfill only asks it to set a parent.
pub trait ProjectFamily {
    /// `loadFamilyRows`: {id, path, parentId, mergeMode, archived}.
    fn family_rows(&self) -> Vec<Value>;
    /// id -> slug of every project row; `None` when `projects` has no `parent_id` column yet.
    fn slugs_if_family_columns(&self) -> Option<HashMap<String, String>>;
    /// `projectsInsideWorktrees` over {id, path, slug, parentId} rows.
    fn projects_inside_worktrees(&self, rows: &[Value]) -> Vec<Value>;
    /// `canonicalProjectFor(path, rows)`.
    fn canonical_project_for(&self, path: &str, rows: &[Value]) -> Option<Value>;
    /// `refuseParent(family, child, parent) !== null`.
    fn refuses_parent(&self, family: &[Value], child: &str, parent: &str) -> bool;
    /// `parent_id = ?, merge_mode = 'accorpa'` where the row has no parent and is not 'separa'.
    fn set_parent(&mut self, child: &str, parent: &str, updated_at: &str);
}

/// Where `knownProjectDirs` takes its raw paths from. An `Err` source is
/// skipped, as each `try` of the original.
pub trait ProjectDirSources {
    fn project_store_paths(&self) -> Result<Vec<Value>, ()>;
    fn topic_project_paths(&self) -> Result<Vec<Value>, ()>;
    fn worktree_paths(&self) -> Result<Vec<Value>, ()>;
    fn terminal_cwds(&self) -> Result<Vec<Value>, ()>;
    fn ui_state_values(&self) -> Result<Vec<Value>, ()>;
    /// `scanWorkspaceProjects(workspaceDir)` (project-path-resolver).
    fn workspace_projects(&self) -> Result<Vec<String>, ()>;
    /// `homeDir()` and `isBroadCwd(dir, home)` (lib/broad-cwd).
    fn home_dir(&self) -> String;
    fn is_broad_cwd(&self, dir: &str, home: &str) -> bool;
}

/// The shared modules behind a view (shared/views*.ts, i18n, escape-html).
pub trait ViewsShared {
    fn escape_html(&self, text: &str) -> String;
    /// `rankMetrics`: per option, metric label -> "best" | "worst".
    fn rank_metrics(&self, options: &Value) -> Vec<Value>;
    fn metric_labels_in_order(&self, options: &Value) -> Vec<String>;
    /// `rankColumns`: per row, per column, "best" | "worst" | null.
    fn rank_columns(&self, spec: &Value) -> Vec<Vec<Value>>;
    /// `groupStepsByDay`: {day, steps}.
    fn group_steps_by_day(&self, steps: &Value) -> Vec<Value>;
    fn cell_text(&self, value: &Value, column: &Value, language: &str) -> Option<String>;
    fn format_price(&self, amount: &Value, currency: &Value, language: &str) -> String;
    fn format_price_note(&self, price: &Value, language: &str) -> String;
    /// `dict[key] ?? VIEWS_IT[key]`.
    fn word(&self, language: &str, key: &str) -> Option<String>;
}

/// The hub's answer to one GET.
pub struct HubResponse {
    pub status: u16,
    pub body: String,
}

pub trait HubHost: Send + Sync {
    /// `deps.base()`: the hub's address, `None` when there is no hub.
    fn base(&self) -> Option<String>;
    /// GET with a timeout; `Err` is the reason it could not be read.
    fn get(&self, url: &str, timeout_ms: u64) -> impl Future<Output = Result<HubResponse, String>> + Send;
    fn broadcast(&self, frame: Value);
    fn now_ms(&self) -> i64;
    /// Topics' waiting inbox (attention): ingest the hub's items, sync the cards,
    /// list. `None` when there is no inbox.
    fn ingest_waiting(&self, hub_items: Option<&Vec<Value>>) -> Option<Value>;
}

/// The browser pane: service, sockets, windows (slice of the browser).
pub trait PaneHost: Send + Sync {
    fn broadcast(&self, message: Value);
    fn wait_for_attached_pane(&self, context_id: &str, budget_ms: u64) -> impl Future<Output = bool> + Send;
    fn pane_attached_to(&self, context_id: &str) -> bool;
    /// `service.getUrl(contextId).url`, `None` when it throws or has none.
    fn live_url(&self, context_id: &str) -> Option<String>;
    /// The branch's `announce(url)` broadcast.
    fn announce(&self, url: &str);
    /// `dispatchBrowserToolCallByContext`; `Err` is what it threw.
    fn dispatch(&self, tool: &str, args: Value, context_id: &str) -> impl Future<Output = Result<Value, Reason>> + Send;
    fn port_ownership_warning(&self, url: &str, caller_project_path: Option<&str>) -> impl Future<Output = Option<String>> + Send;
    /// `MEDIA_REF_PREFIX` and `isMediaRef` (browser-local-file-url).
    fn media_ref_prefix(&self) -> String;
    fn is_media_ref(&self, url: &str) -> bool;
    /// `markNavigated(topicId)`.
    fn mark_navigated(&self, topic_id: &str);
    fn is_task_topic(&self, topic: &Value) -> bool;
    /// `isAgentOwnedTopic` (shared/agent-owned.ts).
    fn is_agent_owned(&self, topic: &Value) -> bool;
}

/// Login notices (attention, mcp) and the topic lookup.
pub trait LoginHost {
    fn broadcast(&mut self, message: Value);
    fn topic_id_by_session_key(&mut self, session_key: &str) -> Option<String>;
    /// `recordHistoryRow(loginNoticeInput({contextId, url, topicId}))`.
    fn record_login_notice(&mut self, context_id: &str, url: &str, topic_id: Option<&str>);
}
