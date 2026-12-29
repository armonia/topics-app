//! Parity entry points: `None` when the name is not this module's.

use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{json, Value};

use super::*;
use crate::api::run_git;
use crate::ports::{GitPorts, OnFsEvent, WatchHandle};

/// The events since the last question, and no file events: the test calls `refresh`.
#[derive(Default)]
struct Recorder(Mutex<Vec<Value>>);

impl GitPorts for Recorder {
    fn watch(&self, _dir: &Path, _recursive: bool, _on_event: OnFsEvent) -> Result<WatchHandle, String> {
        Ok(Box::new(()))
    }
    fn broadcast(&self, event: Value) {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).push(event);
    }
    fn log(&self, _message: &str) {}
}

struct Live {
    recorder: Arc<Recorder>,
    watchers: Arc<GitWatchers>,
    start: Instant,
}

static LIVE: LazyLock<Live> = LazyLock::new(|| {
    let recorder = Arc::new(Recorder::default());
    Live { recorder: recorder.clone(), watchers: GitWatchers::new(recorder, Arc::default()), start: Instant::now() }
});

fn answer<T: Serialize>(result: Result<T, String>) -> Value {
    match result {
        Ok(value) => json!(value),
        Err(error) => json!({ "threw": error }),
    }
}

fn kind_of(args: &Value) -> CheckpointKind {
    serde_json::from_value(args["kind"].clone()).unwrap_or(CheckpointKind::Before)
}

pub fn call(name: &str, args: &Value) -> Option<Value> {
    let text = |key: &str| args[key].as_str().unwrap_or_default();
    let list = |key: &str| -> Vec<String> { serde_json::from_value(args[key].clone()).unwrap_or_default() };
    let count = |key: &str, default: usize| args[key].as_u64().map_or(default, |n| n as usize);
    let path = Path::new(text("path"));
    let chunk = |file: FileChunk| json!({ "path": file.path, "text": file.text });
    Some(match name {
        "isConflicted" => json!(is_conflicted(text("status"))),
        "isOwnGitRoot" => json!(is_own_git_root(path, args["strict"] != false)),
        "worktreeRegistrationLost" => json!(worktree_registration_lost(path)),
        "worktreeHasNoGit" => json!(worktree_has_no_git(path)),
        "parsePorcelainZ" => json!(parse_porcelain_z(text("text"))),
        "scopeToPrefix" => json!(scope_to_prefix(&parse_porcelain_z(text("text")), text("prefix"))),
        "repoPrefixOf" => {
            let (prefix, repo_name) = repo_prefix_of(path, text("root"));
            json!({ "prefix": prefix, "repoName": repo_name })
        }
        "statusOfPrefix" => json!(status_of_prefix(&parse_porcelain_z(text("text")), text("prefix"))),
        "parseNumstatZ" => json!(parse_numstat_z(text("text"))),
        "gitRelativeDate" => json!(git_relative_date(args["then"].as_i64().unwrap_or(0), args["now"].as_i64().unwrap_or(0))),
        "batchEditUnifiedDiff" => json!(batch_edit_unified_diff(args["edits"].as_array().map_or(&[][..], Vec::as_slice))),

        "stagedEntries" => json!(staged_entries(text("text"))),
        "splitDiffByFile" => split_diff_by_file(text("diff")).into_iter().map(chunk).collect(),
        "budgetedDiff" => json!(budgeted_diff(text("diff"), count("budget", DIFF_BUDGET))),
        "buildSystemPrompt" => json!(build_system_prompt(&list("examples"))),
        "buildUserPrompt" => json!(build_user_prompt(text("stat"), text("diff"), DIFF_BUDGET)),
        "rulesFallback" => json!(rules_fallback(&parse_porcelain_z(text("text")))),
        "isProviderError" => json!(is_provider_error(text("content"))),
        "usableMessage" => json!(usable_message(text("content"))),

        "repoIdentity" => json!(repo_identity(path)),
        "gitDiffStat" | "gitDiffBundle" => {
            let paths = args["paths"].is_array().then(|| list("paths"));
            let options = DiffOptions {
                include_untracked: args["includeUntracked"] == true,
                untracked_cap: count("untrackedCap", UNTRACKED_FILE_CAP),
                paths: paths.as_deref(),
            };
            if name == "gitDiffBundle" {
                json!(git_diff_bundle(path, text("range"), options))
            } else {
                let (stat, untracked) = git_diff_stat(path, text("range"), options);
                json!({ "stat": stat, "untracked": untracked })
            }
        }

        "evaluateBranchChange" => json!(evaluate_branch_change(text("command"), text("cwd"), Some(text("onlyRoot")), Some(text("liveRoot")), &|dir, args| {
            let out = run_git(Path::new(dir), args, Vec::new(), std::time::Duration::from_secs(5));
            out.ok().then_some(out.stdout)
        })),
        "liveCheckoutGuardHook" => answer(live_checkout_guard_hook(text("request"), text("cwd"), Some(text("liveRoot")))),
        "liveCheckoutGuardSettings" => live_checkout_guard_settings(text("command")),

        "gitPathAffectsStatus" => json!(git_path_affects_status(args["name"].as_str())),
        "refPathAffectsStatus" => json!(ref_path_affects_status(args["name"].as_str())),
        "gitWatch" => json!(LIVE.watchers.watch(path, args["worktreeId"].as_str())),
        "gitUnwatch" => json!(LIVE.watchers.unwatch(path)),
        "gitRefresh" => {
            LIVE.watchers.refresh(path, args["generation"].as_u64());
            json!(std::mem::take(&mut *LIVE.recorder.0.lock().unwrap_or_else(|e| e.into_inner())))
        }
        "statusCache" => {
            let cache = LIVE.watchers.cache();
            let at = LIVE.start + Duration::from_millis(args["at"].as_u64().unwrap_or(0));
            match text("op") {
                "read" => json!(cache.read_at(path, at)),
                "write" => json!(cache.write_at(path, &args["status"], at)),
                "invalidate" => json!(cache.invalidate(path)),
                "generation" => json!(cache.generation(path)),
                "fileWatcher" => json!(cache.set_file_watcher(path, args["live"] == true)),
                "claim" => json!(cache.claim_broadcast(path, &args["status"], args["worktreeId"].as_str())),
                _ => return None,
            }
        }

        "sessionRefSlug" => json!(session_ref_slug(text("session"))),
        "isGitRepo" => json!(is_git_repo(path)),
        "checkpointGit" => {
            let args = list("args");
            let args: Vec<&str> = args.iter().map(String::as_str).collect();
            json!(checkpoint_git(path, &args, Vec::new(), CHECKPOINT_GIT_TIMEOUT))
        }
        "captureTurnCheckpoint" => {
            answer(capture_turn_checkpoint(path, text("session"), text("label"), kind_of(args), count("keep", KEEP_PER_SESSION)))
        }
        "listTurnCheckpoints" => json!(list_turn_checkpoints(path, text("session"))),
        "listRestorePoints" => json!(list_restore_points(path, text("session"))),
        "pruneTurnCheckpoints" => json!(prune_turn_checkpoints(path, text("session"), count("keep", KEEP_PER_SESSION))),
        "dropTurnCheckpoints" => json!(drop_turn_checkpoints(path, text("session"))),
        "buildRestorePlan" => answer(build_restore_plan(path, text("session"), text("target"), args["turnActive"] == true)),
        "applyRestorePlan" => answer(
            serde_json::from_value(args["plan"].clone()).map_err(|e| e.to_string()).and_then(|plan| apply_restore_plan(path, &plan)),
        ),
        _ => return None,
    })
}
