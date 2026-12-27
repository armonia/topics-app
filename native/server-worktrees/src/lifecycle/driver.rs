//! Parity entry points: `None` when the name is not this module's. [`Host`] is a
//! small server around the manager, for these and for the tests.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use tokio::runtime::{Builder, Runtime};
use topics_server_core::Db;
use topics_server_files::paths;

use super::*;
use crate::api::{git, Worktree, OWNED_TABLES};
use crate::cleanup::{real_dirt_paths, Mode};
use crate::ports::{OwnIgnored, BaseRef, Dirt, KnownProject, LifecyclePorts, OwnedScript};

/// Every answer of the other slices is a field; what was done is in `acts`.
#[derive(Default)]
pub struct Host {
    pub projects: Vec<KnownProject>,
    pub root: PathBuf,
    pub live: bool,
    pub task_active: bool,
    pub hook_refusal: Option<String>,
    pub card_branches: Vec<String>,
    pub install: Vec<String>,
    pub scripts: Vec<OwnedScript>,
    pub acts: Mutex<Vec<String>>,
}

impl Host {
    pub fn acts(&self) -> Vec<String> {
        self.acts.lock().map(|acts| acts.clone()).unwrap_or_default()
    }

    fn act(&self, what: String) {
        if let Ok(mut acts) = self.acts.lock() {
            acts.push(what);
        }
    }

    /// `{root}/{slug}/{name}`, dot and underscore folders excluded.
    fn slot(&self, root: &Path, path: &Path) -> Option<PathBuf> {
        let rest = paths::below(path, root)?;
        let plain = rest.components().all(|part| !part.as_os_str().to_string_lossy().starts_with(['.', '_']));
        (plain && rest.components().count() == 2).then_some(rest)
    }
}

impl LifecyclePorts for Host {
    fn project(&self, id: &str) -> Option<KnownProject> {
        self.projects.iter().find(|p| p.id == id).cloned()
    }
    fn projects(&self) -> Vec<KnownProject> {
        self.projects.clone()
    }
    fn canonical_project(&self, path: &Path, row_project: &dyn Fn(&str) -> Option<String>) -> Option<KnownProject> {
        if let Some(id) = row_project(&paths::text(path)) {
            return self.project(&id);
        }
        let common = |dir: &Path| Some(git(dir, &["rev-parse", "--path-format=absolute", "--git-common-dir"])).filter(|o| o.ok()).map(|o| o.stdout);
        let wanted = common(path)?;
        self.projects.iter().find(|p| common(Path::new(&p.path)).as_ref() == Some(&wanted)).cloned()
    }
    fn root(&self) -> PathBuf {
        self.root.clone()
    }
    fn default_root(&self) -> PathBuf {
        self.root.clone()
    }
    fn owned_roots(&self, _: &[Worktree]) -> Vec<PathBuf> {
        vec![self.root.clone()]
    }
    fn claim_folder(&self, _: &Path, path: &Path, _: Option<&str>, _: Option<&str>) -> bool {
        self.act(format!("claim {}", path.display()));
        true
    }
    fn forget_folder(&self, _: &Path, path: &Path) {
        self.act(format!("forget {}", path.display()));
    }
    fn is_worktree_slot(&self, root: &Path, path: &Path) -> bool {
        self.slot(root, path).is_some()
    }
    fn quarantined_from(&self, root: &Path, path: &Path) -> Option<PathBuf> {
        self.slot(&root.join(".quarantine"), path).map(|rest| root.join(rest))
    }
    fn restore_quarantined(&self, root: &Path, path: &Path) -> Option<PathBuf> {
        let back = self.quarantined_from(root, path)?;
        std::fs::rename(path, &back).ok().map(|()| back)
    }
    fn quarantine(&self, root: &Path, path: &Path) -> Option<PathBuf> {
        let to = root.join(".quarantine").join(self.slot(root, path)?);
        std::fs::create_dir_all(to.parent()?).ok()?;
        std::fs::rename(path, &to).ok().map(|()| to)
    }
    fn name_for_adopted(&self, folder: &str, taken: &HashSet<String>) -> String {
        let stem = folder.to_lowercase();
        std::iter::once(stem.clone()).chain((2..).map(|i| format!("{stem}-{i}"))).find(|name| !taken.contains(name)).unwrap_or(stem)
    }
    fn dirt(&self, path: &Path) -> Dirt {
        let status = git(path, &["status", "--porcelain"]);
        Dirt { ok: status.ok(), paths: real_dirt_paths(&status.stdout), ..Dirt::default() }
    }
    fn live_inside(&self, _: &Path) -> bool {
        self.live
    }
    fn task_active(&self, _: &str) -> bool {
        self.task_active
    }
    fn head_is_merged(&self, path: &Path, _: &Path) -> bool {
        git(path, &["merge-base", "--is-ancestor", "HEAD", "main"]).ok()
    }
    fn own_ignored(&self, _: &Path, _: &Path) -> OwnIgnored {
        OwnIgnored::None
    }
    fn abandon_days(&self) -> f64 {
        7.0
    }
    fn branch_of_a_card(&self, branch: &str) -> bool {
        self.card_branches.iter().any(|b| b == branch)
    }
    fn base_ref(&self, _: Option<&Path>, _: bool) -> BaseRef {
        BaseRef { base_ref: "HEAD".into(), fallback: true, reason: "no remote".into() }
    }
    fn carried_ref(&self, branch: &str) -> String {
        format!("refs/topics/carried/{branch}")
    }
    fn fetch_remote_base(&self, repo: &Path, branch: &str) -> (Option<String>, String) {
        let fetched = git(repo, &["fetch", "--no-tags", "origin", branch]);
        if fetched.ok() { (Some(format!("origin/{branch}")), String::new()) } else { (None, fetched.stderr.trim().to_owned()) }
    }
    fn install_command(&self, _: &Path) -> Result<Vec<String>, String> {
        if self.install.is_empty() { Err("no package manager".into()) } else { Ok(self.install.clone()) }
    }
    fn running_scripts(&self) -> Vec<OwnedScript> {
        self.scripts.clone()
    }
    fn kill_tree(&self, pid: u32, _: Duration) -> Result<(), String> {
        self.act(format!("kill {pid}"));
        Ok(())
    }
    fn before_create(&self, payload: Value) -> Result<(), String> {
        self.act(format!("hook {}", payload["worktree_name"].as_str().unwrap_or_default()));
        self.hook_refusal.clone().map_or(Ok(()), Err)
    }
    fn after_create(&self, project_id: &str) {
        self.act(format!("created {project_id}"));
    }
    fn broadcast(&self, message: Value) {
        self.act(format!("broadcast {} {}", message["type"].as_str().unwrap_or_default(), message["worktree"]["status"].as_str().unwrap_or_default()));
    }
    fn notify(&self, _: &str, _: &str, dedupe_key: &str) {
        self.act(format!("notify {dedupe_key}"));
    }
    fn log(&self, message: &str) {
        self.act(format!("log {message}"));
    }
}

/// The store of a database file, with a runtime that lives as long as the process.
pub fn open_store(db: &Path) -> Option<WorktreeStore> {
    static RUNTIME: OnceLock<Option<Runtime>> = OnceLock::new();
    let runtime = RUNTIME.get_or_init(|| Builder::new_current_thread().build().ok()).as_ref()?;
    let db = Db::new(Some(db.to_path_buf()), OWNED_TABLES.iter().map(|t| (*t).to_owned()));
    Some(WorktreeStore::new(db, runtime.handle().clone()))
}

fn read<T: DeserializeOwned>(value: &Value) -> Option<T> {
    serde_json::from_value(value.clone()).ok()
}

fn failure(error: WorktreeError) -> Value {
    match &error {
        WorktreeError::Operation { stderr, code, .. } => json!({ "error": error.to_string(), "stderr": stderr, "code": code }),
        _ => json!({ "error": error.to_string() }),
    }
}

fn answer(result: Result<Value, WorktreeError>) -> Value {
    result.unwrap_or_else(failure)
}

fn new_worktree(args: &Value) -> Option<NewWorktree> {
    let text = |key: &str| args[key].as_str().map(str::to_owned);
    Some(NewWorktree {
        project_id: text("projectId")?,
        name: text("name")?,
        branch_name: text("branchName"),
        base_ref: text("baseRef"),
        mode: read(&args["mode"])?,
        abs_path: text("absPath")?,
        source: text("source"),
        session_ref: text("sessionRef"),
    })
}

/// One operation on a manager built for it: `{db, root, projects, op, …}`.
fn manage(args: &Value) -> Option<Value> {
    let text = |key: &str| args[key].as_str().unwrap_or_default();
    let host = Host {
        projects: read(&args["projects"])?,
        root: PathBuf::from(text("root")),
        live: args["live"] == true,
        task_active: args["taskActive"] == true,
        hook_refusal: args["hookRefusal"].as_str().map(str::to_owned),
        ..Host::default()
    };
    let manager = WorktreeManager::new(open_store(Path::new(text("db")))?, Arc::new(host));
    let store = &manager.store;
    Some(answer(match text("op") {
        "create" => {
            let input = CreateWorktree {
                project_id: text("projectId").to_owned(),
                name: args["name"].as_str().map(str::to_owned),
                mode: read::<Mode>(&args["mode"])?,
                base_ref: text("baseRef").to_owned(),
                resume_branch: args["resumeBranch"].as_str().map(str::to_owned),
            };
            manager
                .create(input)
                .and_then(|row| manager.await_materialisation(&row.id, Duration::from_secs(60)))
                .map(|row| json!({ "row": row, "setup": manager.setup_result(&row.id) }))
        }
        "delete" => {
            let options = &args["options"];
            let options = DeleteWorktree {
                delete_branch: options["deleteBranch"].as_bool(),
                include_foreign: options["includeForeign"] == true,
                discard: options["discard"] == true,
            };
            manager.delete(text("id"), options).map(|removed| json!({ "removed": removed }))
        }
        "restore" => manager
            .begin_archived_removal(text("id"), text("ref"))
            .and_then(|removal| removal.finish(true))
            .and_then(|()| manager.restore_archived(text("id")))
            .map(|()| json!({ "restored": true })),
        "check" => check_relocation(&manager, read(&args["action"])?, text("path")).map(|check| json!(check)),
        "run" => run_relocation(&manager, read(&args["action"])?, text("path")).map(|result| json!(result)),
        "insert" => store.create(new_worktree(args)?).map(|row| json!(row)),
        "update" => {
            let patch = &args["patch"];
            let nullable = |key: &str| patch.get(key).map(|v| v.as_str().map(str::to_owned));
            let patch = WorktreePatch {
                name: patch["name"].as_str().map(str::to_owned),
                status: patch["status"].as_str().and_then(|s| ["pending", "ready", "error"].into_iter().find(|known| *known == s)),
                error_message: nullable("errorMessage"),
                abs_path: patch["absPath"].as_str().map(str::to_owned),
                branch_name: patch["branchName"].as_str().map(str::to_owned),
            };
            store.update(text("id"), patch).map(|row| json!(row))
        }
        "list" => store.list(args["projectId"].as_str(), args["status"].as_str()).map(|rows| json!(rows)),
        _ => return None,
    }))
}

fn root_check(args: &Value) -> Value {
    let mut machine = Machine::this();
    if let Some(home) = args["home"].as_str() {
        machine.home = PathBuf::from(home);
    }
    if let Some(temp) = args["osTmp"].as_str() {
        machine.temp = PathBuf::from(temp);
    }
    let raw = args["raw"].as_str().unwrap_or_default();
    let projects: Vec<String> = read(&args["projectPaths"]).unwrap_or_default();
    json!({
        "normalized": normalize_worktree_root(raw, &machine),
        "checked": match worktree_root_refusal(raw, &projects, |_| args["isTopicsRoot"] == true, &machine) {
            Ok(root) => json!({ "root": root }),
            Err(refusal) => json!({ "refusal": refusal }),
        },
    })
}

pub fn call(name: &str, args: &Value) -> Option<Value> {
    let text = |key: &str| args[key].as_str().unwrap_or_default();
    let path = Path::new(text("path"));
    Some(match name {
        "isValidWorktreeName" => json!(is_valid_worktree_name(text("name"))),
        "clampInto" => {
            let bounds = Bounds { min: args["min"].as_i64().unwrap_or(0), max: args["max"].as_i64().unwrap_or(0), default: args["fallback"].as_i64().unwrap_or(0) };
            json!(clamp_into(args["n"].as_f64(), bounds))
        }
        "worktreeManager" => manage(args).unwrap_or_else(|| json!({ "badArgs": args })),
        "worktreeRoot" => root_check(args),
        "canonicalPath" => json!(canonical_path(path)),
        "worktreeAdminDir" => json!(worktree_admin_dir(path)),
        "readOwnerMarker" => json!(read_owner_marker(path)),
        "writeOwnerMarker" => json!(read::<OwnerMarker>(&args["marker"]).is_some_and(|marker| write_owner_marker(path, &marker))),
        "parseOwnerMarker" => json!(parse_owner_marker(&args["marker"])),
        "parseWorktreeList" => json!(parse_worktree_list(text("text"))),
        "readLockOffDisk" => json!(read_lock_off_disk(path)),
        "unlockOwned" => json!(unlock_owned(Path::new(text("repo")), path, |entry| entry.may_be_unlocked(|| args["abandonDays"].as_f64().unwrap_or(7.0)))),
        "claudeCodeLockVerdict" => read::<ClaudeCodeLockFacts>(args).map_or_else(|| json!({ "badArgs": args }), |facts| json!(claude_code_lock_verdict(&facts))),
        "readClaudeCodeLockFacts" => json!(read_claude_code_lock_facts(path, text("reason"), args["abandonDays"].as_f64().unwrap_or(7.0), args["now"].as_i64().unwrap_or(0))),
        "headBranch" => json!(head_branch(path)),
        "planOverCap" => json!(plan_over_cap(&read::<Vec<CapRow>>(&args["rows"]).unwrap_or_default(), args["max"].as_u64().unwrap_or(0) as usize)),
        "worktreeGitArgs" => {
            let list: Vec<String> = read(&args["args"]).unwrap_or_default();
            json!(worktree_git_args(&list.iter().map(String::as_str).collect::<Vec<_>>(), args["windows"] == true))
        }
        "removalMeansAlive" => json!(removal_means_alive(args["code"].as_str(), text("text"), args["windows"] == true)),
        "readWorktreeProjectConfig" => json!(read_worktree_project_config(path)),
        "copyWorktreeIncludes" => match copy_worktree_includes(Path::new(text("project")), path) {
            Ok(includes) => json!(includes),
            Err(error) => json!({ "error": error }),
        },
        "worktreePort" => json!(worktree_port(text("path"), &read::<Vec<String>>(&args["known"]).unwrap_or_default())),
        "runWorktreeCommand" => {
            let command = read_worktree_project_config(Path::new(text("project"))).setup;
            json!(run_worktree_command(path, command.as_ref(), args["port"].as_u64().unwrap_or(0) as u32).map_err(|error| json!({ "error": error })))
        }
        "provisionTauriSidecars" => json!(provision_tauri_sidecars(Path::new(text("project")), path).0),
        "resolveAgentProject" => {
            let at = |table: &Value, dir: &str| table[dir].as_str().map(str::to_owned);
            let candidates = [args["cwd"].as_str(), args["parentCwd"].as_str(), args["topicCwd"].as_str()];
            match resolve_agent_project(candidates, |dir| at(&args["projects"], dir), |dir| at(&args["worktrees"], dir)) {
                Ok(id) => json!({ "ok": true, "projectStoreId": id }),
                Err(refusal) => json!({ "ok": false, "refusal": refusal }),
            }
        }
        "cargoTargetDir" => {
            let roots = CargoRoots { shared: args["shared"] == true, root: PathBuf::from(text("root")), default_root: PathBuf::from(text("root")) };
            json!(cargo_target_dir(&roots, text("slug")))
        }
        _ => return None,
    })
}
