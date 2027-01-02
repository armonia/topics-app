//! The work with no chat process to name it, read from the data its own producer
//! writes: the cases of `server/services/consumption-tree-sources.test.ts` on the
//! Rust server. The card's review check is in `server-review`. @covers USAGE-37
#![cfg(unix)]

use std::collections::HashMap;
use std::process::Command;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use indexmap::IndexMap;
use topics_server_chat::api::{ConsumptionReading, SessionConsumptionService};
use topics_server_chat::checks::consumption_sources::{node_waiters, project_of_folder, ProjectFolder, SupervisedPids};
use topics_server_chat::checks::consumption_tree::{find_branch, QueuedCardRow, QueuedCommand};
use topics_server_chat::checks::consumption_tree_service::{ConsumptionTreeDeps, ConsumptionTreeService, TreeRow, TreeTable};
use topics_server_chat::checks::session_attribution::AttrRoot;
use topics_server_chat::checks::session_consumption::*;
use topics_server_chat::checks::shared_consumption_tree::ConsumptionNode;
use topics_server_chat::ports::ConsumptionDeps;
use topics_server_core::js::now_ms;
use topics_server_core::server_jobs::{list_ended_jobs, list_server_jobs, reset_server_jobs, EndedJob, ServerJob};
use topics_server_metering::machine::fleet::proc_cwd;
use topics_server_native_agent::tools::effects::apply_turn_effects;
use topics_server_native_agent::tools::ToolDeps;
use topics_server_shared::ports::ProcessTree;

const CHAT: &str = "topic:cccccccc";

/// The register of the jobs is process-wide: one test at a time.
static REGISTER: Mutex<()> = Mutex::new(());

fn clean_register() -> MutexGuard<'static, ()> {
    let guard = REGISTER.lock().unwrap_or_else(PoisonError::into_inner);
    reset_server_jobs();
    guard
}

/// The flat view's sources: no card, no chat but what the jobs name.
struct Flat;

impl ConsumptionDeps for Flat {
    fn now(&self) -> i64 {
        now_ms()
    }
    fn table(&self) -> Option<ConsumptionTable> {
        None
    }
    fn responsible_of(&self, _: i64) -> Option<i64> {
        None
    }
    fn tasks(&self) -> Vec<ConsumptionTask> {
        Vec::new()
    }
    fn terminals(&self) -> Vec<TerminalOwner> {
        Vec::new()
    }
    fn cli_pids(&self) -> Vec<OwnedPid> {
        Vec::new()
    }
    fn native_commands(&self) -> Vec<OwnedPid> {
        Vec::new()
    }
    fn script_owners(&self) -> Vec<OwnedPid> {
        Vec::new()
    }
    fn unowned_scripts(&self) -> Vec<i64> {
        Vec::new()
    }
    fn usage_of(&self, _: &str) -> Option<UsageReading> {
        None
    }
    fn turn_started_at(&self, _: &str) -> Option<i64> {
        None
    }
    fn topics_by_session_key(&self, _: &[String]) -> IndexMap<String, ConsumptionTopic> {
        IndexMap::new()
    }
    fn project_name(&self, _: Option<&str>, _: Option<&str>) -> Option<String> {
        Some("Site".into())
    }
    fn remote_machine_name(&self, _: Option<&str>) -> Option<String> {
        None
    }
    fn topic_session_key(&self, id: &str) -> String {
        format!("topic:{id}")
    }
    fn project_id_for_path(&self, path: &str) -> String {
        path.into()
    }
    fn server_jobs(&self) -> Vec<ServerJob> {
        list_server_jobs()
    }
}

/// Two tables 10 s apart on a 4-core machine, around now so that real jobs fall inside.
struct Rig<'a> {
    tables: Mutex<Vec<TreeTable>>,
    asked: Mutex<Vec<Option<i64>>>,
    flat: SessionConsumptionService,
    project_of_pid: &'a dyn Fn(i64) -> Option<String>,
    supervised: Option<&'a SupervisedPids>,
    queued_cards: Vec<QueuedCardRow>,
}

type Proc<'a> = (i64, i64, f64, &'a str);

impl<'a> Rig<'a> {
    fn new(before: &[Proc], after: &[Proc], children: Option<[&[(i64, f64)]; 2]>) -> Self {
        let now = now_ms();
        let table = |at, procs: &[Proc], ticks, side: usize| TreeTable {
            at,
            ticks: Some(ticks),
            child_seconds: children.map(|c| c[side].iter().copied().collect::<HashMap<_, _>>()),
            cores: 4.0,
            roots: vec![AttrRoot { id: "server".into(), pid: i64::from(std::process::id()) }],
            rows: procs.iter().map(|(pid, ppid, cpu_seconds, command)| TreeRow { pid: *pid, ppid: *ppid, cpu_seconds: *cpu_seconds, mem_kb: 1024.0, command: (*command).into() }).collect(),
        };
        let tables = vec![table(now + 1_000, after, (2000.0, 4000.0), 1), table(now - 9_000, before, (0.0, 0.0), 0)];
        Rig { tables: Mutex::new(tables), asked: Mutex::default(), flat: SessionConsumptionService::default(), project_of_pid: &|_| None, supervised: None, queued_cards: Vec::new() }
    }

    /// The second reading: the first has no window.
    fn read(&self) -> ConsumptionNode {
        let service = ConsumptionTreeService::default();
        service.read(self, None);
        service.read(self, None).root.expect("a tree")
    }
}

impl ConsumptionTreeDeps for Rig<'_> {
    fn table(&self, max_age_ms: Option<i64>) -> Option<TreeTable> {
        self.asked.lock().unwrap_or_else(PoisonError::into_inner).push(max_age_ms);
        self.tables.lock().unwrap_or_else(PoisonError::into_inner).pop()
    }
    fn compute(&self, table: &ConsumptionTable, ran_keys: &[String]) -> ConsumptionReading {
        self.flat.compute(&Flat, Some(table), ran_keys)
    }
    fn memory_used_mb(&self) -> Option<f64> {
        Some(1000.0)
    }
    fn started_at(&self, _: i64) -> Option<i64> {
        None
    }
    fn responsible_of(&self, _: i64) -> Option<i64> {
        None
    }
    fn quota(&self) -> HashMap<String, f64> {
        HashMap::new()
    }
    fn queued_commands(&self) -> Vec<QueuedCommand> {
        Vec::new()
    }
    fn queued_cards(&self) -> Vec<QueuedCardRow> {
        self.queued_cards.clone()
    }
    fn is_cloud(&self, _: &str) -> bool {
        false
    }
    fn ended_jobs(&self) -> Vec<EndedJob> {
        list_ended_jobs()
    }
    fn project_of_pid(&self, pid: i64) -> Option<String> {
        (self.project_of_pid)(pid)
    }
    fn supervised_pids(&self) -> std::collections::HashSet<i64> {
        self.supervised.map(SupervisedPids::read).unwrap_or_default()
    }
}

fn server() -> Proc<'static> {
    (i64::from(std::process::id()), 1, 0.0, "bun server.ts")
}

#[test]
fn a_chats_finished_command_is_billed_to_that_chat() {
    let _register = clean_register();
    // The turn host runs a chat's commands and journals them: these are its two lines.
    const HOST: i64 = 400;
    let effects = apply_turn_effects(&ToolDeps::default(), CHAT, |_| {});
    effects.set_host_pid(HOST as u32);
    effects.apply(&serde_json::json!({ "e": "cmd_start", "pid": 401, "command": "bun test", "at": now_ms() - 3_000 }));
    effects.apply(&serde_json::json!({ "e": "cmd_end", "pid": 401 }));
    effects.close();
    let jobs = list_ended_jobs();
    assert_eq!((jobs.len(), jobs[0].pid, jobs[0].reaper, jobs[0].cpu_seconds), (1, 401, HOST, None));
    let procs = [server(), (HOST, server().0, 0.0, "turn-host")];
    let root = Rig::new(&procs, &procs, Some([&[(HOST, 0.0)], &[(HOST, 8.0)]])).read();
    // 8 core-seconds in 10 s on 4 cores.
    assert_eq!(find_branch(&root, &format!("{CHAT}:finished")).and_then(|n| n.cpu_pct), Some(20.0));
    assert_eq!(find_branch(&root, "service").and_then(|n| n.cpu_pct).unwrap_or(0.0), 0.0);
}

#[test]
fn an_answer_with_no_cpu_asks_for_a_new_table_and_one_with_it_does_not() {
    let _register = clean_register();
    let rig = Rig::new(&[server()], &[server()], None);
    let service = ConsumptionTreeService::default();
    assert_eq!(service.read(&rig, None).window_s, None);
    assert_eq!(service.read(&rig, None).window_s, Some(10.0));
    service.read(&rig, None);
    assert_eq!(*rig.asked.lock().unwrap_or_else(PoisonError::into_inner), [None, Some(1_000), None]);
}

#[test]
fn a_job_left_detached_is_under_the_project_of_its_folder() {
    let _register = clean_register();
    let dir = std::env::temp_dir().join(format!("consumption-{}", std::process::id()));
    std::fs::create_dir_all(dir.join("site")).unwrap();
    let project = std::fs::canonicalize(dir.join("site")).unwrap();
    let mut child = Command::new("sleep").arg("30").current_dir(&project).spawn().unwrap();
    let pid = i64::from(child.id());
    let projects = [ProjectFolder { name: "Site".into(), path: project.to_string_lossy().into_owned() }];
    let worktrees = dir.join("worktrees").to_string_lossy().into_owned();
    let of_pid = move |pid| proc_cwd(pid).and_then(|cwd| project_of_folder(&cwd, &projects, &worktrees));
    let mut rig = Rig::new(&[server(), (pid, 1, 0.0, "sleep 30")], &[server(), (pid, 1, 4.0, "sleep 30")], None);
    rig.project_of_pid = &of_pid;
    let root = rig.read();
    let _ = child.kill();
    let _ = child.wait();
    let _ = std::fs::remove_dir_all(&dir);
    let detached = find_branch(find_branch(&root, "project:Site").expect("the project"), "detached:Site").expect("the job");
    assert_eq!((detached.kind, detached.cpu_pct), ("detached", Some(10.0)));
}

#[test]
fn a_service_the_system_keeps_running_is_not_work_left_behind() {
    let _register = clean_register();
    // Same folder, same parent: only the service manager's own listing tells them apart.
    let before = [server(), (501, 1, 0.0, "node site/server.js"), (502, 501, 0.0, "node site/worker.js"), (503, 1, 0.0, "sleep 30")];
    let after = before.map(|(pid, ppid, _, command)| (pid, ppid, if pid == server().0 { 0.0 } else { 4.0 }, command));
    let supervised = SupervisedPids::new("macos", |_| "PID\tStatus\tLabel\n501\t0\tdev.site.server\n-\t0\tdev.site.idle\n".into());
    let of_pid = |_| Some("Site".to_string());
    let mut rig = Rig::new(&before, &after, None);
    rig.project_of_pid = &of_pid;
    rig.supervised = Some(&supervised);
    let root = rig.read();
    let project = find_branch(&root, "project:Site").expect("the project");
    let row = |id| find_branch(project, id).map(|n| (n.kind, n.cpu_pct));
    assert_eq!(row("service:Site"), Some(("service", Some(20.0))));
    assert_eq!(row("detached:Site"), Some(("detached", Some(10.0))));
}

#[test]
fn a_worktree_kept_for_a_project_belongs_to_it_the_deepest_folder_first() {
    let projects = [ProjectFolder { name: "Outer".into(), path: "/work".into() }, ProjectFolder { name: "Site".into(), path: "/work/site/".into() }];
    assert_eq!(project_of_folder("/work/site/src", &projects, "/trees").as_deref(), Some("Site"));
    assert_eq!(project_of_folder("/trees/site/fix-login", &projects, "/trees").as_deref(), Some("Site"));
    assert_eq!(project_of_folder("/elsewhere", &projects, "/trees"), None);
}

#[tokio::test]
async fn what_nobodys_chat_asked_for_has_a_row_of_its_own() {
    let _register = clean_register();
    // A real hook, while it runs, is on the register under its event.
    let tree = Arc::new(NoTree);
    let log: topics_server_shared::services::lifecycle_hooks::Log = Arc::new(|_| {});
    let entry = topics_server_shared::services::lifecycle_hooks::HookEntry { event: "turn-end".into(), cmd: "sleep 1".into(), timeout_ms: Some(5_000.0), tool: None, end_of_work: false };
    let running = tokio::spawn(async move { topics_server_shared::services::lifecycle_hooks::run_hook_command(&entry, &Default::default(), tree, &log).await });
    let job = loop {
        if let Some(job) = list_server_jobs().into_iter().next() {
            break job;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    };
    let procs = |cpu| [server(), (job.pid, server().0, cpu, "node send.js")];
    let root = Rig::new(&procs(0.0), &procs(4.0), None).read();
    running.await.unwrap();
    assert!(list_server_jobs().is_empty());
    assert_eq!(find_branch(&root, "automations").map(|n| (n.kind, n.cpu_pct)), Some(("automations", Some(10.0))));
    assert_eq!(find_branch(&root, "automation:hook turn-end").and_then(|n| n.title.clone()).as_deref(), Some("hook turn-end"));
}

struct NoTree;

impl ProcessTree for NoTree {
    fn kill_process_tree(&self, _: u32) {}
}

#[test]
fn a_card_waiting_for_its_node_says_so() {
    let _register = clean_register();
    let card = serde_json::json!({ "id": "k2", "status": "todo", "parentTaskId": null, "machineId": "node-1", "queueReason": { "kind": "node_unreachable" } });
    let cards = [card];
    let waiters = node_waiters(&cards, Some("here"));
    assert_eq!(waiters.len(), 1);
    let mut rig = Rig::new(&[server()], &[server()], None);
    rig.queued_cards = vec![QueuedCardRow { id: "k2".into(), title: "Waiting".into(), project: Some("Site".into()), board_id: "b".into(), position: 1, code: "node" }];
    let root = rig.read();
    let row = find_branch(&root, "card:k2").expect("the card");
    assert_eq!(row.reason.map(|r| (r.code, r.position)), Some(("node", Some(1))));
}

/// @covers USAGE-41
#[test]
fn the_first_look_shows_the_last_measured_reading_and_the_next_one_its_own() {
    let _register = clean_register();
    let measured = {
        let rig = Rig::new(&[server()], &[server()], None);
        let service = ConsumptionTreeService::default();
        service.read(&rig, None);
        service.read(&rig, None)
    };
    let view = ConsumptionTreeService::default();
    view.seed(measured.clone());
    let rig = Rig::new(&[server()], &[server()], None);
    assert_eq!(view.read(&rig, None), measured, "no window yet: the sampler's answer");
    assert_eq!(view.read(&rig, None).window_s, Some(10.0));
}

/// Who weighs a project reads the command past the cut of its title, and only on the server.
#[test]
fn a_command_keeps_its_whole_line_beside_the_cut_title_and_never_sends_it() {
    let _register = clean_register();
    let line = format!("/bin/bash -lc source '/var/folders/{}/preamble.sh'; bun test tests/unit", "d".repeat(150));
    let procs = [server(), (601, server().0, 0.0, line.as_str())];
    let root = Rig::new(&procs, &procs, None).read();
    let service = find_branch(&root, "service").expect("the server's row");
    let command = service.children.iter().find(|n| n.line.is_some()).expect("the command");
    assert_eq!((command.line.as_deref(), command.title.as_deref().map(str::len)), (Some(line.as_str()), Some(140)));
    assert!(!serde_json::to_string(&root).unwrap().contains("tests/unit"));
}
