//! `FootprintPorts` of the hourly memory reading: processes from
//! `server-metering`, the board from `server-tasks`.

use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_chat::checks::topics_check::parse_settings;
use topics_server_metering::machine::fleet::{self, Fleet};
use topics_server_prompt::memory_gate::start_memory_watch;
use topics_server_prompt::ports::{FootprintPorts, PsRow};

use crate::wire::tasks::Board;
use crate::App;

struct Watch {
    app: Arc<App>,
    /// The rounds run on a thread of their own; a write of the board needs the runtime.
    runtime: tokio::runtime::Handle,
}

impl Watch {
    fn board(&self) -> Result<Arc<Board>, String> {
        self.app.services.find::<Board>().ok_or_else(|| "not wired: server-tasks::TaskService".into())
    }
}

/// `pid ppid rss pcpu time command`; the command keeps its own spacing.
fn row(line: &str) -> Option<PsRow> {
    let mut rest = line.trim_start();
    let mut head = ["", "", "", "", ""];
    for field in &mut head {
        let (value, after) = rest.split_once(char::is_whitespace)?;
        (*field, rest) = (value, after.trim_start());
    }
    Some(PsRow { pid: head[0].parse().ok()?, ppid: head[1].parse().ok()?, command: rest.to_string() })
}

impl FootprintPorts for Watch {
    fn platform(&self) -> &str {
        if cfg!(target_os = "macos") {
            "darwin"
        } else {
            std::env::consts::OS
        }
    }
    fn snapshot(&self) -> Vec<PsRow> {
        match fleet::ps_output() {
            Ok(text) => text.lines().filter_map(row).collect(),
            Err(error) => {
                eprintln!("[memory-watch] ps: {error}");
                Vec::new()
            }
        }
    }
    fn fleet_roots(&self, rows: &[PsRow]) -> Vec<(String, i64)> {
        let server = i64::from(std::process::id());
        let Some(fleet) = self.app.services.find::<Fleet>() else {
            eprintln!("[memory-watch] not wired: server-metering::Fleet (only the server itself is read)");
            return vec![("server".into(), server)];
        };
        let rows: Vec<fleet::PsRow> = rows.iter().map(|r| fleet::PsRow { pid: r.pid, ppid: r.ppid, command: r.command.clone(), ..Default::default() }).collect();
        fleet.roots(&rows, server)
    }
    fn responsible_pid(&self, pid: i64) -> Option<i64> {
        fleet::responsible_pid(pid)
    }
    fn proc_footprint_kb(&self, pid: i64) -> Option<f64> {
        fleet::proc_footprint_kb(pid)
    }
    fn investigation_board_id(&self) -> Option<String> {
        let settings = self.app.ctx.db.read_blocking(|db| Ok(topics_server_core::settings::read(db).unwrap_or_default())).ok()?;
        parse_settings(settings.get("topicsCheck").and_then(Value::as_str)).investigation.board_id
    }
    fn find_open_twin(&self, project_id: &str, fingerprint: &str) -> Result<Option<String>, String> {
        let found = self.board()?.read(|svc| svc.find_open_twin(project_id, None, None, Some(fingerprint), false));
        found.map(|task| task.and_then(|t| json!(t)["id"].as_str().map(str::to_string))).map_err(|e| e.message)
    }
    fn add_comment(&self, input: Value) -> Result<(), String> {
        let args = serde_json::from_value(input).map_err(|e| e.to_string())?;
        let board = self.board()?;
        let _in = self.runtime.enter();
        board.write(move |svc| svc.add_comment(&args)).map(drop).map_err(|e| e.message)
    }
    fn create_task(&self, input: Value) -> Result<Value, String> {
        let args = serde_json::from_value(input).map_err(|e| e.to_string())?;
        let board = self.board()?;
        let _in = self.runtime.enter();
        board.write(move |svc| svc.create(&args)).map(|task| json!(task)).map_err(|e| e.message)
    }
    fn emit(&self, task: Value) {
        self.app.ctx.events.publish(json!({ "type": "task:updated", "projectId": task["projectId"], "task": task }));
    }
}

pub(super) fn start(app: &Arc<App>) {
    start_memory_watch(Watch { app: app.clone(), runtime: tokio::runtime::Handle::current() });
}
