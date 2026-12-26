//! Parity entry points: `None` when the name is not this module's.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use topics_server_core::rusqlite::{Connection, OpenFlags};

use super::*;
use crate::api::git;
use crate::ports::BranchPorts;

/// The other slices as the test describes them: what they answer comes in `args`.
struct Told(Value);

impl BranchPorts for Told {
    fn github_turn(&self) -> Result<(), String> {
        self.0["githubFull"].as_str().map_or(Ok(()), |why| Err(why.to_owned()))
    }
    fn change_undone_on(&self, _: &Path, _: &str, _: &str, _: &str) -> Option<bool> {
        self.0["changeUndone"].as_bool()
    }
    fn some_hunk_undone_on(&self, _: &Path, _: &str, _: &str, _: &str, _: &[String]) -> Option<bool> {
        self.0["someHunkUndone"].as_bool()
    }
    fn install_deps(&self, _: &Path) -> Result<(), String> {
        Ok(())
    }
    fn discard_worktree(&self, repo: Option<&Path>, path: &Path) {
        let _ = std::fs::remove_dir_all(path);
        if let Some(repo) = repo {
            self.drop_registrations_of(repo, path);
        }
    }
    fn drop_registrations_of(&self, repo: &Path, _: &Path) {
        git(repo, &["worktree", "prune"]);
    }
    fn worktree_repo_of(&self, path: &Path) -> Option<PathBuf> {
        let common = git(path, &["rev-parse", "--path-format=absolute", "--git-common-dir"]);
        Path::new(common.stdout.trim()).parent().filter(|_| common.ok() && path.join(".git").is_file()).map(Path::to_path_buf)
    }
    fn scratch_dir(&self, kind: &str) -> PathBuf {
        Path::new(self.0["root"].as_str().unwrap_or_default()).join("_scratch").join(kind)
    }
    fn projects_inside_worktrees(&self, _: &[ProjectRow], _: Option<&Path>) -> Vec<String> {
        list(&self.0["inside"])
    }
    fn log(&self, _: &str) {}
}

fn list(value: &Value) -> Vec<String> {
    value.as_array().into_iter().flatten().filter_map(|v| v.as_str().map(str::to_owned)).collect()
}

fn read<T: DeserializeOwned>(value: &Value) -> Vec<T> {
    serde_json::from_value(value.clone()).unwrap_or_default()
}

fn open_db(path: &str) -> Result<Connection, String> {
    Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(|e| e.to_string())
}

fn lives_of(path: &str) -> Result<BranchLives, String> {
    read_branch_lives(&open_db(path)?).map_err(|e| e.to_string())
}

pub fn call(name: &str, args: &Value) -> Option<Value> {
    let text = |key: &str| args[key].as_str().unwrap_or_default();
    let repo = args["repoPath"].as_str().map(Path::new);
    let at = repo.unwrap_or(Path::new(""));
    let branch = text("branch");
    let main_ref = args["mainRef"].as_str().unwrap_or("main");
    let others = args["others"].is_array().then(|| list(&args["others"]));
    let (own_refs, own_ref_prefixes) = (list(&args["ownRefs"]), list(&args["ownRefPrefixes"]));
    let opts = OwnCommitsOptions { main_ref, others: others.as_deref(), own_refs: &own_refs, own_ref_prefixes: &own_ref_prefixes };
    let told = Told(args.clone());
    let reach = args["reach"].as_u64().map_or(BundleReach::Whole, |n| BundleReach::Margin(n as u32));
    Some(match name {
        "guardBranchDelete" => json!(guard_branch_delete(at, branch, args["baseRef"].as_str())),
        "custodyRefName" => json!(custody_ref_name(branch, args["seconds"].as_i64().unwrap_or(0))),
        "worktreeHasUncommitted" => {
            let fallback = repo.map(|repo| (repo, branch));
            json!(worktree_has_uncommitted(Path::new(text("absPath")), fallback))
        }

        "checkMergedPr" => {
            let fetch = || drop(git(at, &["fetch", "--quiet", "--no-tags", "origin"]));
            let verdict = check_merged_pr(at, branch, &read::<MergedPull>(&args["pulls"]), &fetch);
            let note = if let MergedPrVerdict::Differs(difference) = &verdict { Some(difference_note(difference)) } else { None };
            json!({ "verdict": verdict, "note": note })
        }
        // One index over several reads; each read gives the pages GitHub holds then.
        "mergedPrIndex" => {
            let index = MergedPrIndex::default();
            let read_once = |pages: &Value| {
                let asked = std::cell::RefCell::new(Vec::new());
                let got = index.read("o/r", &|argv| {
                    let page: usize = argv[2].rsplit('=').next().and_then(|n| n.parse().ok()).unwrap_or(0);
                    asked.borrow_mut().push(page);
                    match pages.as_array() {
                        Some(pages) => crate::api::GitResult { code: 0, stdout: list(&pages.get(page - 1).cloned().unwrap_or_default()).join("\n"), stderr: String::new() },
                        None => crate::api::GitResult { code: 1, stdout: String::new(), stderr: "rate limit".into() },
                    }
                });
                let found = |pulls: &Vec<MergedPull>| pulls.iter().map(|p| json!([p.number, p.merge_commit, p.head_ref_oid, p.into_default])).collect::<Vec<_>>();
                json!({ "asked": asked.into_inner(), "found": got.map(|all| all.iter().map(|(b, pulls)| (b.clone(), json!(found(pulls)))).collect::<serde_json::Map<_, _>>()).map_err(|e| json!({ "error": e })).unwrap_or_else(|e| [("error".to_owned(), e)].into_iter().collect()) })
            };
            args["reads"].as_array().into_iter().flatten().map(read_once).collect()
        }
        "integrationBranch" => json!(integration_branch(at)),
        "resolveMainRef" => json!(resolve_main_ref(at)),
        "commitIsIn" => json!(commit_is_in(at, text("commit"), main_ref)),
        "otherLocalBranches" => json!(other_local_branches(at, branch, &opts)),
        "listOwnCommits" => json!(list_own_commits(at, branch, &opts)),
        "countOwnCommits" => json!(count_own_commits(at, branch, &opts)),
        "splitAheadCommits" => json!(split_ahead_commits(at, branch, &opts)),
        "deliveryPointer" => json!(delivery_pointer(at, branch, &opts)),
        "mergeNameStatus" => json!(merge_name_status(&list(&args["outputs"]))),

        "filterUniqueSourceFiles" => json!(filter_unique_source_files(&list(&args["paths"]))),
        "publishedMainRef" => json!(published_main_ref(at)),
        "publishMainDisabled" => json!(publish_main_disabled(at)),
        "commitIsAncestor" => json!(commit_is_ancestor(at, text("commit"), main_ref)),
        "branchStatusFromRepo" => json!(branch_status_from_repo(at, args["branch"].as_str(), main_ref)),
        "commitStatusFromRepo" => json!(commit_status_from_repo(&told, at, args["commit"].as_str(), main_ref)),
        "branchExistsInRepo" => json!(branch_exists_in_repo(at, args["branch"].as_str())),
        "countCommitsAhead" => json!(count_commits_ahead(at, args["branch"].as_str(), main_ref)),
        "resolveCommit" => json!(resolve_commit(at, text("ref"))),
        "branchContentIsOnMain" => json!(branch_content_is_on_main(at, branch, main_ref)),
        "branchContentWasOnMain" => json!(branch_content_was_on_main(&told, at, branch, main_ref)),
        "worktreeDiffStat" => json!(worktree_diff_stat(at, args["branch"].as_str(), main_ref)),

        "fetchRemoteBase" => json!(fetch_remote_base(&told, at, branch)),
        "resolveLandingBase" => json!(resolve_landing_base(&told, at, branch)),
        "resolveWorktreeBaseRef" => {
            json!(resolve_worktree_base_ref(&told, repo, args["mainRef"].as_str(), args["publishedOnly"] == true))
        }

        "branchesFromReflog" => json!(branches_from_reflog(text("subjects"))),
        "strayBranches" => json!(stray_branches(at, branch)),
        "strayBranchesReason" => json!(stray_branches_reason(branch, &read::<StrayBranch>(&args["stray"]))),
        "branchAheadOfMain" => json!(branch_ahead_of_main(at)),
        "probeLiveWorktreeAt" => json!(probe_live_worktree(at)),

        "scanBranchesOutsideBase" => json!(scan_branches_outside_base(at)),
        "buildBranchInventory" => {
            let entries = build_branch_inventory(&read::<BranchRow>(&args["branches"]), &read::<TaskBranchRef>(&args["tasks"]));
            json!({ "entries": entries, "summary": summarize_inventory(&entries) })
        }

        "carriedBranch" => {
            let skip: HashSet<String> = list(&args["skip"]).into_iter().collect();
            json!(carried_branch(args["deliveryBranch"].as_str(), args["priorBranch"].as_str(), &skip))
        }
        "isPlainBranchName" => json!(is_plain_branch_name(branch)),
        "pushGuardFindings" => json!(push_guard_findings(text("output"))),
        "pushRefusalReason" => json!(push_refusal_reason(text("output"), args["code"].as_i64().unwrap_or(0) as i32)),
        "carriedRef" => json!(carried_ref(branch)),
        "ensureBranchOnOrigin" => match ensure_branch_on_origin(&told, repo, branch) {
            Ok(()) => json!({ "ok": true }),
            Err(NotOnOrigin { reason, guard: None }) => json!({ "ok": false, "reason": reason }),
            Err(NotOnOrigin { reason, guard }) => json!({ "ok": false, "reason": reason, "guard": guard }),
        },
        // The bundle goes to `file`; the answer is whether there is one.
        "bundleBranchForNode" => match bundle_branch_for_node(&told, repo, branch, reach) {
            Some(bytes) => json!(std::fs::write(text("file"), bytes).is_ok()),
            None => json!(false),
        },
        "plantCarriedBranch" => {
            let bytes = std::fs::read(text("file")).unwrap_or_default();
            match plant_carried_branch(&told, at, branch, &bytes, args["sourceBranch"].as_str().unwrap_or(branch)) {
                Ok(()) => json!({ "ok": true }),
                Err(reason) => json!({ "ok": false, "reason": reason }),
            }
        }

        "archiveTagFor" => json!(archive_tag_for(branch)),
        "readBranchLives" => match lives_of(text("dbPath")) {
            Ok(lives) => {
                let life = |b: String| json!({ "life": lives.life(&b), "owns": lives.owns_tip(&b, text("sha"), args["committedAt"].as_i64()) });
                list(&args["branches"]).into_iter().map(life).collect()
            }
            Err(error) => json!({ "error": error }),
        },
        "sweepFinishedBranchesAcross" => {
            let repos: Vec<PathBuf> = list(&args["repos"]).into_iter().map(PathBuf::from).collect();
            let mut said = Vec::new();
            sweep_finished_branches_across(&told, &repos, &|| lives_of(text("dbPath")), Duration::ZERO, &mut |_, done| {
                said.push(done.map_or_else(|_| json!("failed"), |done| json!(done)));
            });
            json!(said)
        }

        "originUrlOf" => json!(origin_url_of(at)),
        "plantBranch" => {
            let bundle = args["file"].as_str().and_then(|file| std::fs::read(file).ok()).unwrap_or_default();
            json!(plant_branch(&told, repo, branch, args["baseSha"].as_str(), &bundle))
        }

        "nodeCheckRoot" => json!(node_check_root(&told)),
        // Opens and releases a checkout per commit, then sweeps the root as the next process would.
        "nodeCheckouts" => {
            let root = PathBuf::from(text("root"));
            let max_idle = args["maxIdle"].as_u64().unwrap_or(0) as usize;
            let ports: Arc<dyn BranchPorts> = Arc::new(Told(args.clone()));
            let pool = NodeCheckouts::new(Arc::clone(&ports), root.clone(), max_idle, IDLE_CHECKOUT_TTL);
            let mut last = PathBuf::new();
            let mut rounds = Vec::new();
            for commit in list(&args["commits"]) {
                let Some(lease) = pool.open_delivery(at, branch, &commit, "task-0123") else {
                    rounds.push(Value::Null);
                    continue;
                };
                rounds.push(json!({ "head": lease.head(), "reused": lease.cwd() == last, "clean": !lease.cwd().join("left.txt").exists() }));
                last = lease.cwd().to_path_buf();
                let _ = std::fs::write(last.join("left.txt"), "left");
                lease.release();
            }
            let kept = pool.sweep().len();
            let swept = NodeCheckouts::new(ports, root, 0, Duration::ZERO).sweep().len();
            json!({ "rounds": rounds, "sweptWhileWarm": kept, "sweptLater": swept })
        }

        "readProjectsForCheck" => {
            let rows = open_db(text("dbPath")).and_then(|db| read_projects_for_check(&db).map_err(|e| e.to_string()));
            rows.map_or_else(|error| json!({ "error": error }), |rows| json!(rows))
        }
        "runProjectsCheck" => match run_projects_check(&told, Path::new(text("dbPath")), None) {
            Ok((said, code)) => json!({ "said": said, "code": code }),
            Err(error) => json!({ "error": error.to_string() }),
        },
        _ => return None,
    })
}
