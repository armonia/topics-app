//! The send of one mail after the yes, on the machine's parts
//! (`server/routes/outbound-mail-send.ts`). The route that asks the yes is
//! chat-around's: it takes `MailSender` and `Staging` from the registry.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use topics_server_attention::api::{MailLedger, MailSend, MailSendOptions, MailSender, MailTask};
use topics_server_attention::ports::{BoxFuture, CliRequest, CliRun, ConfigError, DeliveryRegister, DeliveryRow, MailAccount, MailSendPorts, ResolveError, SqlAccess};
use topics_server_attention::post::ledger::FrozenAttachments;
use topics_server_core::rusqlite::Connection;
use topics_server_core::{dirs, js};
use topics_server_metering::schedule::deliver::registry;
use topics_server_metering::schedule::store::Fail;
use topics_server_system_around::api::{pick_account, resolve_cli_path, run_cli, verify_frozen, Staging};
use topics_server_system_around::security::outbound_cli::CLI_SEARCH_DIRS;
use topics_server_system_around::security::services::OutboundConfig;
use topics_server_tasks::ports::RunPorts;
use topics_server_tasks::AddCommentArgs;

use super::{locked, off_runtime};
use crate::wire::attention::notices::{open_connection, quiet_skip};
use crate::wire::tasks::Board;
use crate::App;

/// `CLI_TIMEOUT_MS` of `server/routes/outbound.ts`.
const CLI_TIMEOUT_MS: u64 = 120_000;

/// The register of once-only sends, through its owner (`server-metering`).
struct Register {
    db: Mutex<Connection>,
}

impl Register {
    fn on<T>(&self, step: impl FnOnce(&Connection, i64) -> Result<T, Fail>) -> Result<T, String> {
        step(&locked(&self.db), js::now_ms()).map_err(|e| e.to_string())
    }
}

impl DeliveryRegister for Register {
    fn get(&self, key: &str) -> Result<Option<DeliveryRow>, String> {
        self.on(|db, _| Ok(registry::get(db, key)?.map(|r| DeliveryRow { state: r.state, detail: r.detail })))
    }
    fn payload_of(&self, key: &str) -> Result<Option<String>, String> {
        // The text as stored: the ledger parses it itself.
        let row = locked(&self.db).query_row("SELECT payload_json FROM deliveries WHERE key = ?", [key], |r| r.get::<_, Option<String>>(0));
        match row {
            Ok(text) => Ok(text),
            Err(topics_server_core::rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    }
    fn start(&self, key: &str) -> Result<bool, String> {
        self.on(|db, now| registry::start(db, key, now))
    }
    fn drop_pending(&self, key: &str, detail: &str) -> Result<bool, String> {
        self.on(|db, now| registry::drop_pending(db, key, detail, now))
    }
    fn finish(&self, key: &str, state: &str, detail: Option<&str>) -> Result<bool, String> {
        self.on(|db, now| registry::finish(db, key, state, detail, now))
    }
    fn resume(&self, key: &str, max_attempts: i64) -> Result<bool, String> {
        self.on(|db, now| registry::resume(db, key, max_attempts, now))
    }
    fn settle_found(&self, key: &str, detail: &str) -> Result<bool, String> {
        self.on(|db, now| registry::settle_found(db, key, detail, now))
    }
    fn recover_at_boot(&self) -> Result<usize, String> {
        self.on(registry::recover_at_boot)
    }
    fn settle(&self, key: &str, reason: &str) -> Result<bool, String> {
        let changed = locked(&self.db).execute(
            "UPDATE deliveries SET payload_json = json_set(payload_json, '$.settled', ?), updated_at = ? WHERE key = ? AND state = 'unknown' AND payload_json IS NOT NULL AND json_extract(payload_json, '$.settled') IS NULL",
            [reason, &js::iso_time(js::now_ms()), key],
        );
        changed.map(|n| n == 1).map_err(|e| e.to_string())
    }
    fn mark_told(&self, key: &str, what: &str) -> Result<bool, String> {
        let changed = locked(&self.db).execute(
            "UPDATE deliveries SET payload_json = json_set(payload_json, '$.told', json(json_insert(COALESCE(json_extract(payload_json, '$.told'), '[]'), '$[#]', ?1))), updated_at = ?2
             WHERE key = ?3 AND payload_json IS NOT NULL AND NOT EXISTS (SELECT 1 FROM json_each(COALESCE(json_extract(payload_json, '$.told'), '[]')) WHERE value = ?1)",
            [what, &js::iso_time(js::now_ms()), key],
        );
        changed.map(|n| n == 1).map_err(|e| e.to_string())
    }
}

type Scheduled = (MailTask, u64, Option<BoxFuture<'static, ()>>);

struct SendPorts {
    app: Weak<App>,
    db: Mutex<Connection>,
    staging: Arc<Staging>,
    runtime: tokio::runtime::Handle,
    /// Tasks scheduled before `start`; `None` once they run by themselves.
    held: Arc<Mutex<Option<Vec<Scheduled>>>>,
}

/// A task on its own thread: it writes the board and waits for a CLI.
fn launch(app: Weak<App>, runtime: &tokio::runtime::Handle, (task, ms, after): Scheduled) {
    let handle = runtime.clone();
    runtime.spawn(async move {
        if let Some(after) = after {
            after.await;
        }
        tokio::time::sleep(Duration::from_millis(ms)).await;
        let Some(sender) = app.upgrade().and_then(|app| app.services.find::<MailSender>()) else { return };
        let ran = tokio::task::spawn_blocking(move || handle.block_on(sender.run_task(task))).await;
        if let Err(error) = ran {
            eprintln!("[outbound] mail task failed: {error}");
        }
    });
}

impl MailSendPorts for SendPorts {
    fn quiet_skip(&self, what: &str) -> bool {
        quiet_skip(what)
    }

    fn pick_account(&self, requested: Option<&str>) -> Result<MailAccount, ConfigError> {
        let refused = |e: topics_server_system_around::api::ConfigError| ConfigError { variable: e.variable, message: e.message };
        let config = OutboundConfig.mail().map_err(refused)?;
        let found = pick_account(&config, requested).map_err(refused)?;
        Ok(MailAccount { name: found.name.clone(), address: found.address.clone(), transport: found.transport.to_string(), cli: found.cli.clone() })
    }

    fn resolve_cli(&self, value: &str, variable: &str) -> Result<String, ResolveError> {
        let home = self.app.upgrade().map(|app| app.ctx.home.display().to_string()).unwrap_or_default();
        resolve_cli_path(value, variable, &home, None, None)
            .map(|path| path.display().to_string())
            .map_err(|e| ResolveError::Config(ConfigError { variable: e.variable, message: e.message }))
    }

    fn run_cli<'a>(&'a self, request: CliRequest) -> BoxFuture<'a, CliRun> {
        Box::pin(async move {
            let ran = tokio::task::spawn_blocking(move || {
                let env: HashMap<String, String> = request.env.into_iter().collect();
                let cwd = request.cwd.map(PathBuf::from);
                run_cli(&request.file, &request.argv, &env, cwd.as_deref(), Duration::from_millis(request.timeout_ms), request.max_output_chars)
            })
            .await;
            let Ok(run) = ran else {
                // Unknown, never "failed": the child may have sent.
                return CliRun { timed_out: true, ..CliRun::default() };
            };
            let drained = run.drained.map(|pipes| -> BoxFuture<'static, ()> {
                Box::pin(async move {
                    let _ = tokio::task::spawn_blocking(move || pipes.recv()).await;
                })
            });
            CliRun { exit_code: run.exit_code, stdout: run.stdout, stderr: run.stderr, timed_out: run.timed_out, drained }
        })
    }

    fn search_dirs(&self) -> Vec<String> {
        CLI_SEARCH_DIRS.iter().map(|d| d.to_string()).collect()
    }

    fn env(&self, name: &str) -> Option<String> {
        std::env::var(name).ok()
    }

    fn verify_frozen(&self, frozen: &FrozenAttachments) -> Result<(), String> {
        let frozen = topics_server_system_around::api::FrozenAttachments {
            dir: PathBuf::from(&frozen.dir),
            files: frozen
                .files
                .iter()
                .map(|f| topics_server_system_around::security::outbound_staging::FrozenAttachment {
                    path: PathBuf::from(&f.path),
                    name: f.name.clone(),
                    bytes: f.bytes,
                    sha256: f.sha256.clone(),
                    short_sha: f.short_sha.clone(),
                })
                .collect(),
        };
        verify_frozen(&frozen).map_err(|e| e.0)
    }

    fn discard_staging(&self, dir: &str) {
        if !dir.is_empty() {
            self.staging.discard(std::path::Path::new(dir));
        }
    }

    fn confirm_label(&self) -> String {
        topics_server_shared::server::outbound_gate::CONFIRM_LABEL.into()
    }

    /// A quiet comment on the card of the session, and the card to the screens.
    fn trace(&self, session_key: &str, line: &str) -> bool {
        let Some(app) = self.app.upgrade() else { return false };
        let Some(board) = app.services.find::<Board>() else {
            eprintln!("[outbound] not wired: server-tasks::TaskService::add_comment");
            return false;
        };
        let Some(card) = board.board_task_for_session(&locked(&self.db), session_key) else { return false };
        let note = AddCommentArgs {
            task_id: card.task_id.clone(),
            author: "agent".into(),
            content: line.into(),
            project_id: Some(card.project_id.clone()),
            question_options: Some(Vec::new()),
            quiet: Some(true),
            ..Default::default()
        };
        let writer = board.clone();
        if let Err(error) = off_runtime(move || writer.write(move |svc| svc.add_comment(&note))) {
            eprintln!("[outbound] card trace not written: {}", error.message);
            return false;
        }
        match board.read(|svc| svc.get(&card.task_id, Some(&card.project_id))) {
            Ok(Some(found)) => app.ctx.events.publish(serde_json::json!({ "type": "task:updated", "projectId": card.project_id, "task": found.task })),
            Ok(None) => {}
            Err(error) => eprintln!("[outbound] card {} not read back: {}", card.task_id, error.message),
        }
        true
    }

    fn schedule(&self, task: MailTask, ms: u64, after: Option<BoxFuture<'static, ()>>) {
        if let Some(held) = locked(&self.held).as_mut() {
            held.push((task, ms, after));
            return;
        }
        launch(self.app.clone(), &self.runtime, (task, ms, after));
    }
}

/// What `start` needs to release the tasks of the boot.
struct Boot {
    held: Arc<Mutex<Option<Vec<Scheduled>>>>,
}

pub fn install(app: &Arc<App>) {
    let (Some(register_db), Some(ledger_db), Some(card_db)) = (open_connection(app), open_connection(app), open_connection(app)) else { return };
    // One map of the copies in flight, shared with whoever freezes them.
    let staging = app.services.find::<Staging>().unwrap_or_else(|| {
        let staging = Arc::new(Staging::new(dirs::topics_home().join("outbound-attachments")));
        app.services.put(staging.clone());
        staging
    });
    let held = Arc::new(Mutex::new(Some(Vec::new())));
    let ports: Arc<dyn MailSendPorts> =
        Arc::new(SendPorts { app: Arc::downgrade(app), db: Mutex::new(card_db), staging, runtime: tokio::runtime::Handle::current(), held: held.clone() });
    let ledger_db: Arc<dyn SqlAccess> = Arc::new(Mutex::new(ledger_db));
    let ledger = MailLedger { db: ledger_db, registry: Arc::new(Register { db: Mutex::new(register_db) }) };
    let mut options = MailSendOptions::new(CLI_TIMEOUT_MS);
    // As Bun: a test cannot wait 150 s.
    options.reconcile_delay_ms = reconcile_delay();
    // Built here, before any request: the recovery must not meet a send of this process.
    app.services.put(Arc::new(MailSend::new(ports, ledger, options)));
    app.services.put(Arc::new(Boot { held }));
}

fn reconcile_delay() -> Option<u64> {
    std::env::var("TOPICS_MAIL_RECONCILE_DELAY_MS").ok().and_then(|v| v.parse().ok()).filter(|&ms| ms > 0)
}

pub fn start(app: &Arc<App>) {
    let Some(boot) = app.services.find::<Boot>() else { return };
    let held = locked(&boot.held).take().unwrap_or_default();
    let runtime = tokio::runtime::Handle::current();
    for scheduled in held {
        launch(Arc::downgrade(app), &runtime, scheduled);
    }
}

#[cfg(test)]
mod env_tests {
    use super::*;

    #[test]
    fn a_doubtful_send_is_checked_after_the_wait_of_the_variable() {
        std::env::set_var("TOPICS_MAIL_RECONCILE_DELAY_MS", "25");
        assert_eq!(reconcile_delay(), Some(25));
        std::env::remove_var("TOPICS_MAIL_RECONCILE_DELAY_MS");
        assert_eq!(reconcile_delay(), None);
    }
}
