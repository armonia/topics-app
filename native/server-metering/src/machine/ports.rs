//! What the machine area needs from other parts of the server.

use serde_json::Value;
use topics_server_core::rusqlite::Connection;

use super::card_price::{CardPriceBoard, CardPriceTask, LiveMemory};
use super::fleet::PsRow;
use super::usage_ledger::{SessionLedger, SessionUsage, TaskSnapshot, TurnEnd};

/// The ps parser and the summary of `scripts/lib/usage/fleet-summary.ts`, and the
/// machine readings of `machine-cores.ts`, `machine-cpu.ts`, `spawn-metrics.ts`.
pub trait FleetHost: Send + Sync {
    fn parse_ps_rows(&self, text: &str) -> Vec<PsRow>;
    /// `summarizeFleet`: the answer is its JSON object.
    fn summarize(&self, input: FleetSummaryInput<'_>) -> Value;
    fn machine_cores(&self) -> f64;
    /// Share of the whole machine in use, 0 to 100.
    fn machine_cpu_percent(&self) -> Option<f64>;
    fn record_spawn(&self) {}
}

pub struct FleetSummaryInput<'a> {
    pub rows: &'a [PsRow],
    /// `(kind, pid)`, the server itself first.
    pub roots: Vec<(String, i64)>,
    /// CPU percent since the previous sample, per pid. `None` on a first sample.
    pub instant_cpu: Option<&'a dyn Fn(&PsRow) -> Option<f64>>,
    pub cores: f64,
    pub sessions: Vec<Value>,
    pub scripts: Vec<Value>,
    /// Present on macOS only.
    pub responsible_pid: Option<&'a dyn Fn(i64) -> Option<i64>>,
    pub cwd_of: &'a dyn Fn(i64) -> Option<String>,
    pub project_paths: Vec<String>,
}

/// What the job quota asks of dispatch capacity, settings, census and worktrees.
pub trait QuotaHost: Send + Sync {
    /// `readTaskWeight` of the board: `light`, `medium`, `heavy` or nothing.
    fn read_task_weight(&self, stored: Option<&str>) -> Option<String>;
    /// `sizingDispatchCap(readGlobalCap(db), structuralDispatchCapacity(cli))`.
    /// `None` when the settings cannot be read.
    fn concurrency_cap(&self, db: &Connection) -> Option<f64>;
    /// `topicSessionKeyMatchesSql(column, id)`: a SQL condition.
    fn topic_session_key_matches_sql(&self, column: &str, topic_id: &str) -> String;
    /// `topicsHome()`.
    fn topics_home(&self) -> String;
    /// `worktreeCargoEnv(db, sessionKey)`.
    fn worktree_cargo_env(&self, db: &Connection, session_key: &str) -> Vec<(String, String)>;
}

/// The process tree of `server/lib/process-tree.ts`.
pub trait ProcessTree: Send + Sync {
    fn descendants(&self, pid: i32) -> Vec<i32>;
}

/// What the governor acts through.
pub trait GovernorHost: Send + Sync {
    /// `(used, budget, at)`; `None` when nothing was measured.
    fn read(&self) -> Option<(f64, f64, Option<f64>)>;
    /// `Err`: the signal did not go out.
    fn signal_tree(&self, pid: i32, signal: super::governor::Signal) -> Result<(), String>;
    fn log(&self, message: &str);
    /// The process table as the brakes weigh it, with the command that routes
    /// work elsewhere. Only what loads this computer is stopped, check or
    /// command; with no table (`None`) nothing new is.
    fn load_table(&self) -> Option<(Vec<super::heat::HeatRow>, String)>;
    fn note(&self, _task_id: &str, _text: &str) {}
    /// The commands of agent sessions, when the process table can tell them.
    fn agent_commands(&self) -> Option<Result<Vec<super::governor::FreezableRun>, String>> {
        None
    }
    /// Written before a stop, so that a boot can thaw it. `Err`: do not stop.
    fn record(&self, _id: &str, _pid: i32) -> Result<(), String> {
        Ok(())
    }
    fn release(&self, _id: &str) {}
    /// A command of this card was stopped, or let go: its work clock follows.
    fn work_frozen(&self, _task_id: &str, _pid: i32) {}
    fn work_thawed(&self, _task_id: &str, _pid: i32) {}
    fn now_ms(&self) -> f64 {
        super::util::now_ms()
    }
}

/// What the price of a card asks of the board and of the measurements.
/// A method that cannot answer says `None`, as the throwing Bun dependency does.
pub trait CardPriceHost {
    fn peaks(&self) -> Vec<f64>;
    fn is_cli_runtime(&self) -> bool;
    fn board(&self, project_id: &str) -> Option<CardPriceBoard>;
    fn task_of(&self, task_id: &str) -> Option<CardPriceTask>;
    fn measured(&self, _project_id: &str) -> Option<f64> {
        None
    }
    fn machine_measured(&self) -> Option<f64> {
        None
    }
    fn observed_gb(&self, _task_id: &str) -> Option<f64> {
        None
    }
    fn live_gb(&self, _task_id: &str) -> Option<LiveMemory> {
        None
    }
    fn burst_gb(&self, _task_id: &str) -> Option<f64> {
        None
    }
    fn own_peak_gb(&self, _task_id: &str) -> Option<f64> {
        None
    }
    fn measured_peaks(&self) -> Vec<f64> {
        Vec::new()
    }
    /// `process.env[HEAVY_QUEUE_ENV] ?? ""`.
    fn remote_template(&self) -> String;
    /// `boardHasNoLocalChecks(checks, template)`.
    fn has_no_local_checks(&self, board: &CardPriceBoard, template: &str) -> bool;
    /// Some check is CI evidence or runs remotely.
    fn declared_elsewhere(&self, board: &CardPriceBoard, template: &str) -> bool;
    /// `reservationForRuntime(isCli)`.
    fn reservation_for_runtime(&self, cli: bool) -> f64;
}

/// What the dispatcher's token ledger asks of tasks, sessions and admission.
/// An `Err` is a Bun dependency that threw: the ledger swallows it.
pub trait UsageLedgerHost {
    fn session_usage(&self, session_key: &str) -> Option<SessionUsage>;
    fn task(&self, task_id: &str) -> Option<TaskSnapshot>;
    /// `bookSessionCost(ledger, reading)` of the spend cap.
    fn book_session_cost(&self, ledger: &mut SessionLedger, reading: &SessionUsage);
    fn raise_agent_usage(&self, task_id: &str, tokens: f64, cache_read: f64, cost_cents: f64, unpriced: f64) -> Result<(), String>;
    fn record_agent_ms(&self, task_id: &str, add_ms: f64) -> Result<(), String>;
    /// `framingMark(taskId)`: text, automatic priority, number of marks.
    fn framing_mark(&self, task_id: &str) -> Option<(String, bool, f64)>;
    fn session_activity(&self, session_key: &str) -> Option<(String, Value, f64)>;
    fn summarize_tool_input(&self, name: &str, input: &Value) -> Option<String>;
    fn describe_turn_end(&self, end: &TurnEnd) -> String;
    fn broadcast(&self, frame: Value);
    /// The admission verdict now: `(kind, reason)` when something holds.
    fn admission_block(&self) -> Option<(String, String)>;
    fn day_spend_block_sentence(&self) -> Option<String>;
    fn pressure_block(&self) -> Option<String>;
    fn queue_chip(&self, task_id: &str);
    /// A service comment of `system` that replaces `RESUME_WAIT_OPENINGS`, once.
    fn add_wait_comment(&self, task_id: &str, content: &str) -> Result<(), String>;
    fn now_ms(&self) -> f64 {
        super::util::now_ms()
    }
}

/// What the resume of sessions stopped by a plan limit asks of the Claude provider.
pub trait LimitResumeHost: Send + Sync {
    /// `parseClaudeUsageLimit(text, now)`: the reset instant.
    fn usage_limit_until(&self, text: &str, now_ms: f64) -> Option<f64>;
    fn resume(&self, session: &super::limit_resume::StoppedSession) -> bool;
    fn log(&self, message: &str);
}

/// The launch of the CLI and the boot switches.
pub trait LimitResumeBoot: LimitResumeHost {
    /// Ids Topics runs itself.
    fn known_session_ids(&self) -> Vec<String>;
    /// `resolveCliPath()`.
    fn cli_path(&self) -> String;
    /// `buildSafeEnv()`.
    fn cli_env(&self) -> Vec<(String, String)>;
    /// `quietSkip("external session limit resume")`.
    fn quiet_skip(&self, what: &str) -> bool;
    /// `bootTimerDelay(ms)`.
    fn boot_timer_delay(&self, ms: u64) -> u64;
}

/// What the quota pause sweep asks of the project quota, the pause and its alerts.
pub trait QuotaSweepHost: Send + Sync {
    /// `sharedProjectQuota(db, now)?.data.projects`; `Ok(None)`: not computed.
    fn project_rows(&self, db: &Connection, now: f64) -> Result<Option<Vec<super::quota_sweep::ProjectRow>>, String>;
    fn note_agent_home(&self, project_id: &str, project_path: Option<&str>);
    /// `reconcilePause`: writes `project_quota`, which its owner keeps writing.
    fn reconcile_pause(&self, db: &Connection, project_id: &str, points: Option<f64>, now: f64) -> Result<Option<super::quota_sweep::PauseChange>, String>;
    fn is_paused(&self, db: &Connection, project_id: &str) -> Result<bool, String>;
    fn log(&self, message: &str);
    /// `projectPauseInfo`: `{paused, reason, limit, points24h, measureUnit}`.
    fn pause_info(&self, project_id: &str, points: Option<f64>) -> Value;
    fn broadcast(&self, frame: Value);
    /// Bell notice, owner command and push. `Some(text)`: nobody was reached.
    fn announce_opened(&self, project_id: &str, points: Option<f64>) -> Option<String>;
    /// The delivery adapter of the scheduled jobs. `true`: it went out.
    fn deliver_pause_to_owner(&self, project_id: &str, title: &str, text: &str) -> bool;
    fn record_notice(&self, key: &str, cycle: &str, title: &str, body: &str);
    fn resumed(&self, project_id: &str);
}

