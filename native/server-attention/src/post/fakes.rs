//! Stand-ins for the ports, for the parity driver and the tests only: a register
//! over SQL as `registry.ts` writes it, and a mail send whose CLI is a local
//! script. Nothing here is wired into the server.

use std::collections::HashMap;
use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};

use super::ledger::FrozenAttachments;
use super::send::MailTask;
use crate::ports::*;

pub fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub struct SqlRegister {
    pub db: Arc<Mutex<Connection>>,
    pub now: String,
}

impl SqlRegister {
    fn change(&self, sql: &str, args: impl rusqlite::Params) -> Result<bool, String> {
        lock(&self.db).execute(sql, args).map(|n| n == 1).map_err(|e| e.to_string())
    }
}

impl DeliveryRegister for SqlRegister {
    fn get(&self, key: &str) -> Result<Option<DeliveryRow>, String> {
        lock(&self.db)
            .query_row("SELECT state, detail FROM deliveries WHERE key = ?", [key], |r| Ok(DeliveryRow { state: r.get(0)?, detail: r.get(1)? }))
            .optional()
            .map_err(|e| e.to_string())
    }
    fn payload_of(&self, key: &str) -> Result<Option<String>, String> {
        lock(&self.db)
            .query_row("SELECT payload_json FROM deliveries WHERE key = ?", [key], |r| r.get::<_, Option<String>>(0))
            .optional()
            .map(Option::flatten)
            .map_err(|e| e.to_string())
    }
    fn start(&self, key: &str) -> Result<bool, String> {
        self.change("UPDATE deliveries SET state = 'delivering', attempts = attempts + 1, updated_at = ? WHERE key = ? AND state = 'pending'", [&self.now, key])
    }
    fn drop_pending(&self, key: &str, detail: &str) -> Result<bool, String> {
        self.change("UPDATE deliveries SET state = 'not_delivered', detail = ?, updated_at = ? WHERE key = ? AND state = 'pending'", [detail, &self.now, key])
    }
    fn finish(&self, key: &str, state: &str, detail: Option<&str>) -> Result<bool, String> {
        self.change("UPDATE deliveries SET state = ?, detail = COALESCE(?, detail), updated_at = ? WHERE key = ? AND state = 'delivering'", params![state, detail, self.now, key])
    }
    fn resume(&self, key: &str, max_attempts: i64) -> Result<bool, String> {
        self.change("UPDATE deliveries SET state = 'delivering', attempts = attempts + 1, updated_at = ? WHERE key = ? AND state = 'unknown' AND attempts < ?", params![self.now, key, max_attempts])
    }
    fn settle_found(&self, key: &str, detail: &str) -> Result<bool, String> {
        self.change("UPDATE deliveries SET state = 'delivered', detail = ?, updated_at = ? WHERE key = ? AND state = 'unknown'", [detail, &self.now, key])
    }
    fn recover_at_boot(&self) -> Result<usize, String> {
        lock(&self.db)
            .execute("UPDATE deliveries SET state = 'unknown', detail = 'The server stopped while this was being sent: it may have gone out.', updated_at = ? WHERE state = 'delivering'", [&self.now])
            .map_err(|e| e.to_string())
    }
    fn settle(&self, key: &str, reason: &str) -> Result<bool, String> {
        self.change("UPDATE deliveries SET payload_json = json_set(payload_json, '$.settled', ?), updated_at = ? WHERE key = ? AND state = 'unknown' AND payload_json IS NOT NULL AND json_extract(payload_json, '$.settled') IS NULL", [reason, &self.now, key])
    }
    fn mark_told(&self, key: &str, what: &str) -> Result<bool, String> {
        self.change(
            "UPDATE deliveries SET payload_json = json_set(payload_json, '$.told', json(json_insert(COALESCE(json_extract(payload_json, '$.told'), '[]'), '$[#]', ?))), updated_at = ?
             WHERE key = ? AND payload_json IS NOT NULL AND NOT EXISTS (SELECT 1 FROM json_each(COALESCE(json_extract(payload_json, '$.told'), '[]')) WHERE value = ?)",
            [what, &self.now, key, what],
        )
    }
}

/// Runs the script and waits for it, killing it at the deadline.
pub fn run_script(request: &CliRequest) -> CliRun {
    let mut command = Command::new(&request.file);
    command.args(&request.argv).env_clear().envs(request.env.iter().cloned()).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    if let Some(cwd) = &request.cwd {
        command.current_dir(cwd);
    }
    let Ok(mut child) = command.spawn() else { return CliRun { stderr: "did not start".into(), ..CliRun::default() } };
    let deadline = Instant::now() + Duration::from_millis(request.timeout_ms);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(5)),
            _ => break None,
        }
    };
    if status.is_none() {
        let _ = child.kill();
        let _ = child.wait();
        return CliRun { timed_out: true, ..CliRun::default() };
    }
    let mut out = String::new();
    let mut err = String::new();
    if let Some(mut pipe) = child.stdout.take() {
        let _ = pipe.read_to_string(&mut out);
    }
    if let Some(mut pipe) = child.stderr.take() {
        let _ = pipe.read_to_string(&mut err);
    }
    CliRun { exit_code: status.and_then(|s| s.code()), stdout: out, stderr: err, timed_out: false, drained: None }
}

#[derive(Default)]
pub struct SendLog {
    pub traced: Vec<(String, String)>,
    pub scheduled: Vec<(MailTask, u64)>,
    pub discarded: Vec<String>,
    pub requests: Vec<CliRequest>,
}

/// The accounts stand for `outbound-config`; the CLI is a script on disk.
#[derive(Default)]
pub struct FakeMail {
    pub accounts: Vec<MailAccount>,
    pub env: HashMap<String, String>,
    pub search_dirs: Vec<String>,
    /// `TOPICS_QUIET=1`.
    pub quiet: bool,
    /// What `verify_frozen` answers.
    pub frozen_error: Option<String>,
    /// Answers given instead of running the script, first to last.
    pub answers: Mutex<Vec<CliRun>>,
    pub log: Arc<Mutex<SendLog>>,
}

impl MailSendPorts for FakeMail {
    fn quiet_skip(&self, _what: &str) -> bool {
        self.quiet
    }
    fn pick_account(&self, requested: Option<&str>) -> Result<MailAccount, ConfigError> {
        let wanted = requested.map(str::trim).filter(|w| !w.is_empty());
        let found = match wanted {
            Some(name) => self.accounts.iter().find(|a| a.name == name),
            None => self.accounts.first(),
        };
        found.cloned().ok_or_else(|| {
            let names = self.accounts.iter().map(|a| a.name.as_str()).collect::<Vec<_>>().join(", ");
            ConfigError { variable: "TOPICS_MAIL_ACCOUNTS".into(), message: format!("unknown account \"{}\": declared accounts are {names}", wanted.unwrap_or("")) }
        })
    }
    fn resolve_cli(&self, value: &str, variable: &str) -> Result<String, ResolveError> {
        if std::path::Path::new(value).is_file() {
            return Ok(value.to_string());
        }
        Err(ResolveError::Config(ConfigError { variable: variable.into(), message: format!("{variable} points at \"{value}\", which is not an executable file") }))
    }
    fn run_cli<'a>(&'a self, request: CliRequest) -> BoxFuture<'a, CliRun> {
        let mut answers = lock(&self.answers);
        let answer = if answers.is_empty() { run_script(&request) } else { answers.remove(0) };
        lock(&self.log).requests.push(request);
        Box::pin(std::future::ready(answer))
    }
    fn search_dirs(&self) -> Vec<String> {
        self.search_dirs.clone()
    }
    fn env(&self, name: &str) -> Option<String> {
        self.env.get(name).cloned()
    }
    fn verify_frozen(&self, _frozen: &FrozenAttachments) -> Result<(), String> {
        self.frozen_error.clone().map_or(Ok(()), Err)
    }
    fn discard_staging(&self, dir: &str) {
        lock(&self.log).discarded.push(dir.to_string());
    }
    fn confirm_label(&self) -> String {
        "Conferma".into()
    }
    fn trace(&self, session_key: &str, line: &str) -> bool {
        lock(&self.log).traced.push((session_key.into(), line.into()));
        true
    }
    fn schedule(&self, task: MailTask, ms: u64, _after: Option<BoxFuture<'static, ()>>) {
        lock(&self.log).scheduled.push((task, ms));
    }
}
