//! `session-consumption-wiring.ts`: where each source of the consumption comes
//! from in the server without Bun. The services are looked up at each reading.

use std::sync::{Arc, Mutex, PoisonError};

use indexmap::IndexMap;
use topics_server_chat::api::ConsumptionReading;
use serde_json::Value;
use topics_server_chat::checks::session_attribution::{AttrRoot, AttrRow};
use topics_server_chat::checks::session_consumption::{ConsumptionTable, OwnedPid, RemoteReport, SubagentLink, TerminalOwner, UsageReading};
use topics_server_chat::checks::session_consumption_wiring::LiveConsumption;
use topics_server_chat::checks::shared_session_consumption::ConsumptionAnswer;
use topics_server_chat::ports::ConsumptionSources;
use topics_server_core::js::now_ms;
use topics_server_core::server_jobs::{list_server_jobs, ServerJob};
use topics_server_core::rusqlite::Connection;
use topics_server_core::Db;
use topics_server_fleet::api::commands::Commands;
use topics_server_fleet::api::machine::MachineStore;
use topics_server_metering::api::{DispatchUsageReader, TranscriptUsageReader};
use topics_server_metering::machine::detached_lineage::{read_env_session_key, DetachedLineage, LineageHead};
use topics_server_metering::machine::fleet::{responsible_pid, Fleet, PsRow};
use topics_server_native_agent::host::NativeAgent;
use topics_server_providers::registry::small::NATIVE_USAGE;
use topics_server_shared::server::subagent_store::running_subagents;
use topics_server_tasks::api::{ListTasksInput, TaskService};
use topics_server_terminals::api::TerminalPort;
use topics_server_terminals::live::Terminals;

use crate::wire::metering::money::host::MeteringWorkspace;
use crate::wire::tasks::Board;
use crate::App;

/// The services without which the answer would be made up.
pub struct Sources {
    app: Arc<App>,
    fleet: Arc<Fleet>,
    board: Arc<Board>,
    terminals: Arc<Terminals>,
    commands: Arc<Commands>,
    agent: Arc<NativeAgent>,
    transcripts: Arc<Mutex<TranscriptUsageReader>>,
    dispatch_usage: Arc<Mutex<DispatchUsageReader>>,
    machines: Arc<MachineStore>,
    lineage: Arc<Lineage>,
}

/// What the flat view's chats left detached, as seen reading after reading.
#[derive(Default)]
pub struct Lineage(Mutex<DetachedLineage>);

impl Sources {
    /// `Err` names the first service nobody installed.
    pub fn find(app: &Arc<App>) -> Result<Self, &'static str> {
        let services = &app.services;
        Ok(Self {
            fleet: services.find::<Fleet>().ok_or("server-metering::machine::fleet::Fleet")?,
            board: services.find::<Board>().ok_or("server-tasks::TaskService::list")?,
            terminals: services.find::<Terminals>().ok_or("server-terminals::live::Terminals")?,
            commands: services.find::<Commands>().ok_or("server-fleet::Commands")?,
            agent: services.find::<NativeAgent>().ok_or("server-native-agent::host::NativeAgent")?,
            transcripts: services.find::<Mutex<TranscriptUsageReader>>().ok_or("server-metering::TranscriptUsageReader")?,
            dispatch_usage: services.find::<Mutex<DispatchUsageReader>>().ok_or("server-metering::DispatchUsageReader")?,
            machines: services.find::<MachineStore>().ok_or("server-fleet::MachineStore")?,
            lineage: services.get::<Lineage>(),
            app: app.clone(),
        })
    }

    pub(super) fn fleet(&self) -> &Arc<Fleet> {
        &self.fleet
    }

    pub(super) fn app(&self) -> &Arc<App> {
        &self.app
    }

    /// `machineStore.upsertLocal().id`. Blocking: asked before a reader is taken.
    pub(super) fn local_machine(&self) -> Option<String> {
        let row = tokio::runtime::Handle::current().block_on(self.machines.upsert_local());
        row.ok().and_then(|row| row.id.as_str().map(str::to_string))
    }

    /// The flat view's own computation on a table the tree measured itself.
    pub(super) fn compute(
        &self,
        db: &Connection,
        local: Option<String>,
        service: &topics_server_chat::api::SessionConsumptionService,
        table: &ConsumptionTable,
        ran_keys: &[String],
    ) -> ConsumptionReading {
        let sources = OnConnection { db, of: self, local };
        service.compute(&LiveConsumption { db, sources: &sources }, Some(table), ran_keys)
    }

    /// The table of the fleet's own reading, on the beat it was last taken. Blocking.
    pub fn table_at(&self) -> Option<i64> {
        self.fleet.last_table().map(|t| t.at as i64)
    }

    /// Runs one read of `service` over these sources. Blocking.
    pub fn read(&self, db: &Db, service: &topics_server_chat::api::SessionConsumptionService, remote: Option<&RemoteReport>) -> Result<ConsumptionAnswer, String> {
        let local = self.local_machine();
        db.read_blocking(|db| {
            let sources = OnConnection { db, of: self, local: local.clone() };
            Ok(service.read(&LiveConsumption { db, sources: &sources }, remote))
        })
        .map_err(|e| e.to_string())
    }
}

struct OnConnection<'a> {
    db: &'a Connection,
    of: &'a Sources,
    local: Option<String>,
}

fn pid_of(session_key: String, pid: i64) -> OwnedPid {
    OwnedPid { session_key, pid }
}

impl ConsumptionSources for OnConnection<'_> {
    fn now(&self) -> i64 {
        now_ms()
    }

    fn table(&self) -> Option<ConsumptionTable> {
        let fleet = &self.of.fleet;
        let usage = fleet.usage();
        let table = fleet.last_table()?;
        if usage["supported"] != Value::Bool(true) {
            return None;
        }
        let self_pid = i64::from(std::process::id());
        let roots = fleet.roots(&table.rows, self_pid).into_iter().map(|(id, pid)| AttrRoot { id, pid }).collect();
        let rows = table
            .rows
            .into_iter()
            .map(|r| AttrRow {
                pid: r.pid,
                ppid: r.ppid,
                mem_kb: r.footprint_kb.unwrap_or(r.rss_kb),
                cpu: table.instant_cpu.get(&r.pid).copied(),
                command: r.command,
            })
            .collect();
        Some(ConsumptionTable { rows, roots, cores: fleet.cpu_cores() })
    }

    fn responsible_of(&self, pid: i64) -> Option<i64> {
        responsible_pid(pid)
    }

    fn in_progress_tasks(&self) -> Vec<Value> {
        let input = ListTasksInput {
            scope: "all".into(),
            status: Some("in_progress".into()),
            roots_only: Some(true),
            include_orphan_subtasks: Some(true),
            ..Default::default()
        };
        match TaskService::new(self.db, &*self.of.board).list(&input) {
            Ok(tasks) => tasks.iter().filter_map(|t| serde_json::to_value(t).ok()).collect(),
            Err(error) => {
                eprintln!("[consumption] the cards in progress cannot be read: {error}");
                Vec::new()
            }
        }
    }

    fn local_machine_id(&self) -> Option<String> {
        self.local.clone()
    }

    fn terminals(&self) -> Vec<TerminalOwner> {
        self.of.terminals.owners().into_iter().filter_map(|v| serde_json::from_value(v).ok()).collect()
    }

    fn cli_pids(&self) -> Vec<OwnedPid> {
        // The CLI of each chat, plus what a chat left detached: both are heads of trees billed to it.
        let cli = topics_server_providers::core::procs::list_session_cli_pids().into_iter().map(|(key, pid)| pid_of(key, pid.into()));
        let detached = self.of.fleet.detached_pids().into_iter().flat_map(|(key, pids)| pids.into_iter().map(move |pid| pid_of(key.clone(), pid)));
        cli.chain(detached).collect()
    }

    fn native_commands(&self) -> Vec<OwnedPid> {
        let commands = self.of.agent.commands.0.lock().unwrap_or_else(PoisonError::into_inner).list();
        commands.into_iter().map(|c| pid_of(c.session_key, c.pid)).collect()
    }

    fn script_owners(&self) -> Vec<OwnedPid> {
        self.of.commands.list_session_owned_processes().into_iter().map(|(key, pid)| pid_of(key, pid.into())).collect()
    }

    fn unowned_scripts(&self) -> Vec<i64> {
        self.of.commands.list_unowned_script_pids().into_iter().map(i64::from).collect()
    }

    fn subagents(&self) -> Vec<SubagentLink> {
        running_subagents(self.db, None)
            .into_iter()
            .map(|s| SubagentLink {
                key: s.session_key.unwrap_or(s.id),
                parent_key: s.parent_session_key,
                name: s.name,
                started_at: topics_server_chat::checks::util::parse_date(&s.created_at),
                machine: s.remote_machine_id.filter(|m| !m.is_empty()).map(|id| self.machine_name(&id).unwrap_or(id)),
            })
            .collect()
    }

    fn detached(&self, rows: &[AttrRow], heads: &[OwnedPid]) -> Vec<(String, Vec<i64>)> {
        let rows: Vec<PsRow> = rows.iter().map(|r| PsRow { pid: r.pid, ppid: r.ppid, command: r.command.clone(), ..PsRow::default() }).collect();
        let heads: Vec<LineageHead> = heads.iter().map(|h| LineageHead { session_key: h.session_key.clone(), pid: h.pid }).collect();
        let mut lineage = self.of.lineage.0.lock().unwrap_or_else(PoisonError::into_inner);
        lineage.observe(&rows, &heads, &read_env_session_key).into_iter().collect()
    }

    fn server_jobs(&self) -> Vec<ServerJob> {
        list_server_jobs()
    }

    fn task_by_id(&self, task_id: &str) -> Option<Value> {
        let found = TaskService::new(self.db, &*self.of.board).get(task_id, None).ok()??;
        serde_json::to_value(found.task).ok()
    }

    fn native_usage(&self, session_key: &str) -> Option<UsageReading> {
        let u = NATIVE_USAGE.read(session_key)?;
        Some(UsageReading {
            input_tokens: u.input_tokens,
            output_tokens: u.output_tokens,
            cache_read_tokens: u.cache_read_tokens,
            cache_write_tokens: u.cache_write_tokens,
            billable_tokens: u.billable_tokens,
            source: String::new(),
        })
    }

    fn transcript_usage(&self, session_key: &str) -> Option<UsageReading> {
        let workspace = MeteringWorkspace::new(self.db, &self.of.app.ctx.home);
        let mut ledger = self.of.dispatch_usage.lock().unwrap_or_else(PoisonError::into_inner);
        let mut transcripts = self.of.transcripts.lock().unwrap_or_else(PoisonError::into_inner);
        let u = ledger.read(self.db, &workspace, &mut transcripts, session_key);
        Some(UsageReading {
            input_tokens: u.input_tokens,
            output_tokens: u.output_tokens,
            cache_read_tokens: u.cache_read_tokens,
            cache_write_tokens: u.cache_write_tokens,
            billable_tokens: u.billable_tokens,
            source: String::new(),
        })
    }

    fn projects(&self) -> Vec<(String, String)> {
        let read = || -> topics_server_core::rusqlite::Result<Vec<(String, String)>> {
            let mut statement = self.db.prepare("SELECT path, name FROM projects WHERE archived = 0")?;
            let rows = statement.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
            rows.collect()
        };
        read().unwrap_or_default()
    }

    fn project_label(&self, board_id: &str, names: &IndexMap<String, String>) -> Option<String> {
        let names = names.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
        Some(topics_server_shared::shared::project_label::project_label(board_id, &names))
    }

    fn machine_name(&self, machine_id: &str) -> Option<String> {
        self.db.query_row("SELECT name FROM machines WHERE id = ?", [machine_id], |r| r.get(0)).ok()
    }

    fn topic_session_key(&self, topic_id: &str) -> String {
        topics_server_shared::services::agent_census::topic_session_key(topic_id)
    }

    fn project_id_for_path(&self, path: &str) -> String {
        topics_server_tasks::pure::board_base::project_id_for_path(path)
    }
}
