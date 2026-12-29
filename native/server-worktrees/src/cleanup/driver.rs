//! Parity entry points: `None` when the name is not this module's.

use std::path::Path;
use std::sync::{Arc, Mutex};

use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use topics_server_core::Db;

use super::gate::FolderOrigin;
use super::stand_in::{ScriptedHost, StandIn};
use super::*;
use crate::ports::{OwnIgnored, SessionPorts, WorktreePorts};

fn read<T: DeserializeOwned>(args: &Value) -> Result<T, Value> {
    serde_json::from_value(args.clone()).map_err(|error| json!({ "badArgs": error.to_string() }))
}

/// Answers with `f`, or with why the arguments were not understood.
fn with<T: DeserializeOwned>(args: &Value, f: impl FnOnce(T) -> Value) -> Value {
    read(args).map_or_else(|error| error, f)
}

fn list(value: &Value) -> Vec<String> {
    read(value).unwrap_or_default()
}

/// The host of an idle round or of a session reap: everything is in the request.
struct Scripted<'a> {
    args: &'a Value,
    ports: &'a StandIn,
    acts: Mutex<Vec<String>>,
}

impl Scripted<'_> {
    fn act(&self, what: String) {
        self.acts.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).push(what);
    }
    fn open(&self) -> Option<Vec<String>> {
        read(&self.args["openLater"]).ok()
    }
}

impl IdleHost for Scripted<'_> {
    fn active_card(&self, _: &str, _: Option<&str>) -> ActiveCard {
        read(&self.args["card"]).unwrap_or(ActiveCard::Free)
    }
    fn landed_by_pr(&self, _: &str, _: &str, _: &str) -> bool {
        self.args["landed"] == true
    }
    fn own_ignored(&self, path: &str, repo: &str) -> OwnIgnored {
        self.ports.own_ignored(path.as_ref(), Some(repo.as_ref()))
    }
}

impl SweepHost for Scripted<'_> {
    fn open_paths(&self) -> Option<Vec<String>> {
        self.open()
    }
    fn before_remove(&self, _: &WorktreeEntry) -> Result<bool, String> {
        Ok(self.args["refuse"] != true)
    }
    fn log(&self, line: &str) {
        self.act(line.to_owned());
    }
}

impl SessionPorts for Scripted<'_> {
    fn list_only(&self) -> bool {
        self.args["listOnly"] == true
    }
    fn chat_active(&self, session_key: &str) -> bool {
        list(&self.args["activeChats"]).iter().any(|k| k == session_key)
    }
    fn begin_removal(&self, row_id: &str, checkout_ref: &str) -> Result<(), String> {
        self.act(format!("begin {row_id} {checkout_ref}"));
        Ok(())
    }
    fn finish_removal(&self, row_id: &str, removed: bool) {
        self.act(format!("finish {row_id} {removed}"));
    }
    fn forget_row(&self, row_id: &str) {
        self.act(format!("forget {row_id}"));
    }
}

/// The gate of a scripted round: `gate` says the mode, the road, the Trash, the
/// processes and where the trace goes.
fn scripted_gate(args: &Value, ports: &StandIn, db: &Db) -> CleanupGate {
    let gate = &args["gate"];
    let text = |key: &str| gate[key].as_str().map(str::to_owned);
    let mode = match gate["mode"].as_str() {
        Some("saved") => GcMode::Saved,
        Some("remove") => GcMode::Remove,
        _ => GcMode::List,
    };
    let trash: Option<TrashDoor> = match (text("trash"), text("trashRefuses")) {
        (_, Some(why)) => Some(Arc::new(move |_: &Path, _: &FolderOrigin| Err(why.clone()))),
        (Some(into), None) => Some(Arc::new(move |path: &Path, _: &FolderOrigin| topics_server_files::move_to_trash_dir(path, into.as_ref(), false).map(|()| None))),
        (None, None) => None,
    };
    let processes: Vec<(String, String)> = read(&gate["processes"]).unwrap_or_default();
    let unread = text("processesUnread");
    let own = ports.clone();
    CleanupGate::new(GateOptions {
        road: match gate["road"].as_str() {
            Some("session-end") => CleanupRoad::SessionEnd,
            Some("native-chat") => CleanupRoad::NativeChat,
            Some("nightly") => CleanupRoad::Nightly,
            _ => CleanupRoad::Gc,
        },
        mode: Box::new(move || mode),
        held: Box::new(|| None),
        db: args["db"].as_str().map(|_| db.clone()),
        trash,
        read_processes: Box::new(move || {
            let all = || processes.iter().map(|(command, cwd)| ProcessCwd { command: command.clone(), cwd: cwd.clone() }).collect();
            unread.clone().map_or_else(|| Ok(all()), Err)
        }),
        own_ignored: Box::new(move |path, repo| own.own_ignored(path, Some(repo))),
        clock: topics_server_core::js::now_ms,
        report_dir: text("reportDir").map(Into::into),
    })
}

/// The mode, the notice and the words of the first round.
fn modes(name: &str, args: &Value) -> Option<Value> {
    let env = |k: &str| args["env"][k].as_str().map(str::to_owned);
    let dir = Path::new(args["dir"].as_str().unwrap_or_default());
    let now = args["now"].as_i64().unwrap_or(0);
    let chosen = |key: &str| resolve_worktree_gc_mode(args[key].as_str(), &env);
    Some(match name {
        "resolveWorktreeGcMode" => json!(chosen("setting").as_str()),
        "worktreeGcModeLoosens" => json!(worktree_gc_mode_loosens(args["before"].as_str(), args["after"].as_str(), &env)),
        "cleanupMode" => {
            let mode = args["chosen"].as_str().map_or_else(|| chosen("setting"), |c| resolve_worktree_gc_mode(Some(c), &|_| None));
            let found = cleanup_mode(dir, mode, &env, now);
            json!({ "mode": found.mode.as_str(), "chosen": found.chosen.as_str(), "held": found.held, "firstRound": found.first_round })
        }
        "markAnnounced" => json!(mark_announced(dir, args["folders"].as_u64().unwrap_or(0) as usize, args["bytes"].as_u64().unwrap_or(0), now).is_ok()),
        "recordServerEnvMode" => json!(record_server_env_mode(dir, &env).is_ok()),
        "announcementText" => {
            let (title, body) = announcement_text(args["folders"].as_u64().unwrap_or(0) as usize, args["bytes"].as_u64().unwrap_or(0), dir, args["english"] == true, args["own"] == true);
            json!({ "title": title, "body": body })
        }
        // One question to a gate, then the removal when nothing holds the folder, then the report.
        "gate" => {
            let ports: StandIn = read(args.get("standIn").unwrap_or(&json!({}))).unwrap_or_default();
            let db = Db::new(args["db"].as_str().map(Into::into), []);
            let gate = scripted_gate(args, &ports, &db);
            let folder = CleanupFolder {
                path: args["folder"]["path"].as_str().unwrap_or_default().to_owned(),
                repo: args["folder"]["repo"].as_str().unwrap_or_default().to_owned(),
                branch: args["folder"]["branch"].as_str().map(str::to_owned),
                id: args["folder"]["id"].as_str().map(str::to_owned),
                closed_card: None,
            };
            gate.begin();
            let unsaved = gate.unsaved(&folder, args["preview"] == true);
            let stayed = (unsaved.is_none() && args["remove"] == true).then(|| gate.remove(&folder)).flatten();
            json!({ "unsaved": unsaved, "stayed": stayed, "report": gate.report(&[], &[]) })
        }
        _ => return None,
    })
}

pub fn call(name: &str, args: &Value) -> Option<Value> {
    if let Some(answer) = modes(name, args) {
        return Some(answer);
    }
    decisions(name, args).or_else(|| on_disk(name, args)).or_else(|| rounds(name, args))
}

fn decisions(name: &str, args: &Value) -> Option<Value> {
    let text = |key: &str| args[key].as_str().unwrap_or_default();
    Some(match name {
        "decideWorktreeReap" => with(args, |input: ReapInput| json!(decide_worktree_reap(&input))),
        "decidePostLandReap" => with(args, |input: PostLandInput| json!(decide_post_land_reap(&input))),
        "decideGhostRow" => {
            let status = read::<Option<TaskStatus>>(&args["taskStatus"]).unwrap_or_default();
            json!(decide_ghost_row(status, args["taskArchived"] == true, args["deliveryLanded"].as_bool()))
        }
        "normalizeKeepReason" => json!(normalize_keep_reason(text("reason"))),
        "isWorktreeJunk" => json!(is_worktree_junk(text("path"))),
        "realDirtPaths" => json!(real_dirt_paths(text("porcelain"))),
        "classifyRootEntry" => with(args, |facts: RootFacts| json!(classify_root_entry(&facts))),
        "nameForAdopted" => json!(name_for_adopted(text("folder"), &list(&args["taken"]).into_iter().collect())),
        "decideIdle" => with(&args["facts"], |facts: IdleFacts| {
            with(&args["policy"], |policy: IdlePolicy| json!(decide_idle(&facts, args["now"].as_i64().unwrap_or(0), &policy)))
        }),
        "idlePolicyFrom" => json!(idle_policy_from(&list(&args["argv"]), &|k| args["env"][k].as_str().map(str::to_owned))),
        "idleSweepOffReason" => json!(idle_sweep_off_reason(&|k| args["env"][k].as_str().map(str::to_owned), Path::new(text("dir")))),
        "openInside" => json!(open_inside(&list(&args["open"]), &list(&args["names"]))),
        "underPaths" => {
            let (sql, args) = under_paths(text("column"), &list(&args["names"]));
            json!({ "sql": sql, "args": args })
        }
        "sessionConstants" => json!({ "reasons": PERSON_ARCHIVE_REASONS, "window": RESUME_WINDOW_MS }),
        "slimNames" => json!(SLIM_DIR_NAMES),
        "isSlimmableDirName" => {
            let markers = list(&args["markers"]);
            json!(is_slimmable_dir_name(text("name"), |m| markers.iter().any(|x| x == m), &parse_slim_skip(args["skip"].as_str())))
        }
        "pickSlimTargets" => {
            let set = |key: &str| list(&args[key]).into_iter().collect();
            json!(pick_slim_targets(&list(&args["candidates"]), &set("ignored"), &set("tracked")))
        }
        "formatMb" => json!(format_mb(args["bytes"].as_u64().unwrap_or(0))),
        "composeAbandonNotice" => with(&args["state"], |state: NoticeBranch| {
            let delivery = Delivery { landed: args["landed"] == true, commit: args["commit"].as_str(), fate: read(&args["fate"]).unwrap_or_default() };
            json!(compose_abandon_notice(text("reason"), args["branch"].as_str(), state, args["ahead"].as_u64(), &delivery))
        }),
        "scratchId" => {
            let parts = list(&args["parts"]);
            json!(scratch_id(&parts.iter().map(String::as_str).collect::<Vec<_>>()))
        }
        "legacyNodeCheckRoot" => json!(legacy_node_check_root(Path::new(text("home")), Path::new(text("tmp")), Path::new(text("defaultHome")))),
        "worktreeRootDir" => json!(worktree_root_dir(&|k| args["env"][k].as_str().map(str::to_owned), args["setting"].as_str())),
        "fullestVolume" => {
            // One reading per path: `[bsize, bavail, blocks]`.
            let stat = |p: &Path| {
                let [bsize, bavail, blocks] = read::<[f64; 3]>(&args["volumes"][p.to_str()?]).ok()?;
                Some(DiskStat { bsize, bavail, blocks })
            };
            json!(fullest_worktree_volume(&list(&args["roots"]), &stat))
        }
        "summarizePlan" => with(&args["plan"], |plan: PlanPayload| json!(summarize_plan(&plan, text("root"), args["freeGb"].as_f64(), args["at"].as_i64().unwrap_or(0)))),
        _ => return None,
    })
}

fn on_disk(name: &str, args: &Value) -> Option<Value> {
    let text = |key: &str| args[key].as_str().unwrap_or_default();
    let ports: StandIn = read(&args["standIn"]).unwrap_or_default();
    let (root, path, now) = (Path::new(text("root")), Path::new(text("path")), args["now"].as_i64().unwrap_or(0));
    Some(match name {
        "commitWorktreeResidue" => json!(commit_worktree_residue(path)),
        "slimWorktree" => {
            let options = SlimOptions { sibling_proofs: args["siblingProofs"] == true, cargo: None };
            json!(slim_worktree(&ports, root, &parse_slim_skip(args["skip"].as_str()), &options))
        }
        "directorySizeBytes" => json!(directory_size_bytes(root)),
        "slugAndName" => json!(slug_and_name(root, path).map(|(slug, name)| json!({ "slug": slug, "name": name }))),
        "writeRootSentinel" => json!(write_root_sentinel(root, now)),
        "hasRootSentinel" => json!(has_root_sentinel(root)),
        "markFolderOwned" => json!(mark_folder_owned(root, path, args["worktreeId"].as_str(), args["projectId"].as_str(), now)),
        "folderOwned" => json!(folder_owned(root, path)),
        "forgetFolderOwned" => {
            forget_folder_owned(root, path);
            Value::Null
        }
        "quarantineFolder" => json!(quarantine_folder(root, path, now)),
        "quarantineGhostFolder" => json!(quarantine_ghost_folder(root, path, now, args["requireMarker"] != false)),
        "listQuarantine" => json!(list_quarantine(root)),
        "purgeQuarantine" => {
            let into = Path::new(text("trash"));
            let take_away = |path: &Path| !text("trash").is_empty() && topics_server_files::move_to_trash_dir(path, into, false).is_ok();
            json!(purge_quarantine(root, args["days"].as_i64().unwrap_or(0), now, &take_away, &|_| false))
        }
        "restoreQuarantined" => json!(restore_quarantined(root, text("path"))),
        "pastRootsFromRows" => json!(past_roots_from_rows(&list(&args["rows"]), &list(&args["slugs"]).into_iter().collect())),
        "scanWorktreeRoot" => {
            let scan = scan_worktree_root(root, now, &list(&args["projects"]).into_iter().collect());
            json!({ "entries": scan.entries, "checkouts": scan.checkouts })
        }
        "checkRoot" => with(&args["rows"], |rows: Vec<RootRow>| {
            json!(check_root(&rows, text("root"), &list(&args["extraRoots"]), &list(&args["projects"]), now))
        }),
        "rootsOfDatabase" => {
            let env = |k: &str| args["env"][k].as_str().map(str::to_owned);
            let read = |c: &rusqlite::Connection| roots_of_database(c, &env, now);
            match Db::new(Some(path.to_path_buf()), []).read_blocking(read) {
                Ok((inputs, roots)) => json!({ "root": roots.root, "extraRoots": roots.extra_roots, "created": inputs.rows.iter().map(|r| r.created_at_ms).collect::<Vec<_>>() }),
                Err(_) => json!({ "failed": true }),
            }
        }
        "headStatus" => with(&args["mode"], |mode: Mode| {
            json!(head_status_of_checkout(&ports, path, args["branch"].as_str(), mode, args["repo"].as_str().map(Path::new)))
        }),
        "headHoldsCommitsOffBranch" => json!(head_holds_commits_off_branch(&ports, path, args["branch"].as_str(), Path::new(text("repo")))),
        "abandonNotice" => {
            json!(abandon_notice_from_repo(text("reason"), args["repo"].as_str().map(Path::new), args["branch"].as_str(), &Delivery::default()))
        }
        "listWorktrees" => json!(list_worktrees(text("path"))),
        "worktreeRootsFor" => json!(worktree_roots_for(&list(&args["paths"]), &list(&args["known"]).into_iter().collect())),
        "weighFolders" => json!(weigh_folders(&list(&args["paths"]), std::time::Duration::from_secs(60), 6)),
        _ => return None,
    })
}

fn rounds(name: &str, args: &Value) -> Option<Value> {
    let ports: StandIn = match read(args.get("standIn").unwrap_or(&json!({}))) {
        Ok(ports) => ports,
        Err(error) => return Some(error),
    };
    let env = |k: &str| args["env"][k].as_str().map(str::to_owned);
    let db = Db::new(args["db"].as_str().map(Into::into), []);
    let host = Scripted { args, ports: &ports, acts: Mutex::default() };
    let gate = args.get("gate").map(|_| scripted_gate(args, &ports, &db));
    let now_ms = args["now"].as_i64().unwrap_or(0);
    let switch_dir = args["switchDir"].as_str().map(Into::into);
    Some(match name {
        "runIdleSweep" => with(&args["policy"], |policy: IdlePolicy| {
            let entries = list_worktrees(args["repo"].as_str().unwrap_or_default());
            let options = SweepOptions {
                now_ms,
                policy,
                apply: args["apply"] == true,
                list_only: &|| args["listOnly"] == true,
                open_paths: read(&args["open"]).ok(),
                unlock_topics_locks: args["unlock"] == true,
                env: &env,
                switch_dir,
                gate: gate.as_ref(),
            };
            let report = run_idle_sweep(&ports, &host, &entries, &options);
            json!({ "summary": summarize_sweep(&report), "report": report, "log": host.acts.into_inner().unwrap_or_default() })
        }),
        "activeCard" => json!(match active_card_over(&db, &ports, args["path"].as_str().unwrap_or_default(), args["branch"].as_str()) {
            ActiveCard::Free => json!({ "card": null }),
            ActiveCard::Held(id) => json!({ "card": id }),
            ActiveCard::Unknown => json!({ "unknown": true }),
        }),
        "finishedSessionPaths" | "sessionOwners" | "reapSession" | "reapRound" => {
            let reap = SessionReap {
                db: &db,
                ports: &ports,
                host: &host,
                roots: list(&args["roots"]),
                now_ms: Some(now_ms),
                env: &env,
                switch_dir,
                open_paths: &|| host.open(),
                stop_inside: &|_| {},
                gate: gate.as_ref(),
            };
            match name {
                "finishedSessionPaths" => json!(reap.finished_session_paths()),
                "sessionOwners" => match reap.session_owners(args["row"].as_str().unwrap_or_default(), &list(&args["names"])) {
                    Ok(bound) => json!({ "reason": null, "bound": bound }),
                    Err(reason) => json!({ "reason": reason, "bound": false }),
                },
                "reapRound" => {
                    let (removed, kept) = reap.round();
                    json!({ "removed": removed, "kept": kept })
                }
                _ => {
                    let outcome = reap.reap(args["path"].as_str().unwrap_or_default());
                    json!({ "outcome": outcome, "acts": host.acts.into_inner().unwrap_or_default() })
                }
            }
        }
        "runGc" => with(&args["host"], |scripted: ScriptedHost| {
            let scripted = Arc::new(scripted);
            let runner = GcRunner::new(scripted.clone(), Arc::new(ports.clone()), db.clone());
            let answer = match args["ask"].as_str() {
                Some("plan") => json!(runner.plan_worktree_gc(args["weigh"] == true).map(|plan| json!({ "payload": to_plan_payload(&plan, |id| Some(format!("name of {id}"))), "plan": plan }))),
                Some("cap") => json!(runner.enforce_cap(args["project"].as_str())),
                Some("slimTask") => json!(runner.slim_worktree_of_task(args["task"].as_str().unwrap_or_default())),
                Some("busy") => json!(list(&args["paths"]).iter().map(|p| runner.is_busy_inside(p)).collect::<Vec<_>>()),
                _ => {
                    let times = args["times"].as_u64().unwrap_or(1);
                    json!((0..times).map(|_| runner.run_worktree_gc()).collect::<Vec<_>>())
                }
            };
            json!({ "answer": answer, "acts": scripted.taken() })
        }),
        _ => return None,
    })
}
