//! `bun run primary claim` (`primary-claim.ts`): a node takes the primary over
//! from a computer that died without warning.
//!
//! Nothing can be shipped from a dead primary, so the state comes from the
//! replica of its DB, restored by a command the installation configures. The
//! copy is checked like a shipped one and committed through the same staged
//! manifest a planned switch uses, at the epoch above this server's; the restart
//! swaps it in and sets this server's own DB aside.
//!
//! With the lease configured the claim goes through it and never around it: a
//! claim the lease refuses changes nothing, a done state that does not land
//! throws the restore away.
//!
//! Secrets: the age identity of the replica reaches the restore command in ITS
//! environment only, never a command line, a log or a file of ours.

use std::collections::BTreeMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_core::rusqlite::{Connection, OpenFlags};
use topics_server_core::{js, Db, SOLE_WRITER};

use super::fsx;
use super::holder::random_uuid;
use super::lease::RENEW_EVERY_MS;
use super::lease_claim::{claim_primary_lease, ClaimDeps as LeaseClaimDeps, LeaseTransfer};
use super::role::PrimaryRole;
use super::store::Env;
use super::switch::{
    free_bytes_of, sha256_file, verify_database_file, CommitLocal, CommitVerdict, ReceiveChecks, RowCounts, Switch, DB_NAME,
    INCOMING_DIR,
};
use crate::machine::store::MachineStore;
use crate::ports::machine::CpuGate;

pub const RESTORE_COMMAND_ENV: &str = "TOPICS_REPLICA_RESTORE_COMMAND";
pub const AGE_SECRET_ENV: &str = "TOPICS_REPLICA_AGE_SECRET";
pub const CHANNELS_COMMAND_ENV: &str = "TOPICS_CLAIM_CHANNELS_COMMAND";
/// What the restore command receives in its environment.
pub const RESTORE_OUTPUT_ENV: &str = "TOPICS_RESTORE_OUTPUT";
pub const AGE_IDENTITY_ENV: &str = "TOPICS_REPLICA_AGE_IDENTITY";

/// A primary heard from more recently than this is not presumed dead without `--force`.
pub const PRIMARY_ALIVE_WINDOW_MS: i64 = 10 * 60_000;
const CLAIM_COMMAND_TIMEOUT: Duration = Duration::from_secs(10 * 60);

#[derive(Debug, Clone, Default)]
pub struct ClaimSettings {
    pub restore: Option<String>,
    pub age_secret: Option<String>,
    pub channels: Option<String>,
}

pub fn claim_settings_from_env(env: &Env) -> ClaimSettings {
    let read = |name: &str| env.get(name).map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
    ClaimSettings { restore: read(RESTORE_COMMAND_ENV), age_secret: read(AGE_SECRET_ENV), channels: read(CHANNELS_COMMAND_ENV) }
}

/// Runs one configured command line through the shell with extra environment;
/// why it failed, or `None`.
pub type CommandRunner = Box<dyn Fn(String, BTreeMap<String, String>) -> Pin<Box<dyn Future<Output = Option<String>> + Send>> + Send + Sync>;

/// Asynchronous: a restore takes minutes and the server goes on answering.
pub async fn run_claim_command(command: &str, extra_env: &BTreeMap<String, String>) -> Option<String> {
    #[cfg(unix)]
    let mut shell = {
        let mut shell = tokio::process::Command::new("sh");
        shell.arg("-c").arg(command);
        shell
    };
    // `cmd /c` reads the rest of its line raw: quoting it again would break the command.
    #[cfg(windows)]
    let mut shell = {
        let mut shell = tokio::process::Command::new("cmd");
        shell.raw_arg("/c").raw_arg(command);
        shell
    };
    // Output ignored: whatever the command prints is not ours to copy into a log.
    let spawned = shell.envs(extra_env).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true).spawn();
    let mut child = match spawned {
        Ok(child) => child,
        Err(error) => return Some(error.to_string()),
    };
    let status = match tokio::time::timeout(CLAIM_COMMAND_TIMEOUT, child.wait()).await {
        Ok(Ok(status)) => status,
        Ok(Err(error)) => return Some(error.to_string()),
        Err(_) => {
            let _ = child.kill().await;
            return Some("exit null, signal SIGKILL".into());
        }
    };
    if status.success() {
        return None;
    }
    #[cfg(unix)]
    if let Some(signal) = std::os::unix::process::ExitStatusExt::signal(&status) {
        return Some(format!("exit null, signal {signal}"));
    }
    Some(format!("exit {}, signal null", status.code().map_or_else(|| "null".into(), |c| c.to_string())))
}

pub fn shell_runner() -> CommandRunner {
    Box::new(|command, env| Box::pin(async move { run_claim_command(&command, &env).await }))
}

/// The lease side of a claim, present only when the lease is configured.
pub struct ClaimLease {
    pub deps: LeaseClaimDeps,
    /// The done state landed: the restart takes the lease back at once.
    pub record_holder: Box<dyn Fn(&str) + Send + Sync>,
    pub renew_every: Duration,
}

impl ClaimLease {
    pub fn new(deps: LeaseClaimDeps, record_holder: impl Fn(&str) + Send + Sync + 'static) -> Self {
        Self { deps, record_holder: Box::new(record_holder), renew_every: Duration::from_millis(RENEW_EVERY_MS as u64) }
    }
}

pub struct ClaimDeps {
    pub role: Arc<PrimaryRole>,
    pub lease: Option<ClaimLease>,
    /// The checkout the server runs from (the machine row records its version).
    pub root_dir: PathBuf,
    pub hostname: String,
    pub state_dir: PathBuf,
    pub cpu: Arc<dyn CpuGate>,
    pub switch: Arc<Switch>,
    /// The folders and replica the boot will write: the same checks a planned switch's receiver runs.
    pub receive: ReceiveChecks,
    pub settings: ClaimSettings,
    pub read_secret: Box<dyn Fn(&str) -> Option<String> + Send + Sync>,
    /// When the primary last called this server since it started, in ms since the epoch.
    pub last_heard: Option<i64>,
    pub force: bool,
    pub restart: Box<dyn Fn() + Send + Sync>,
    pub run: CommandRunner,
    pub now: Box<dyn Fn() -> i64 + Send + Sync>,
    pub log: Box<dyn Fn(&str) + Send + Sync>,
}

fn refusal(code: &str, error: &str, heard: &Option<String>) -> Value {
    json!({ "ok": false, "outcome": "refused", "code": code, "error": error, "lastHeardFromPrimary": heard })
}

/// The id this computer will have once it boots on the restored copy. The boot
/// finds its row by hostname, and the copy comes from ANOTHER computer's DB:
/// the very same rule runs on the copy, before it is hashed.
async fn local_machine_id_in(db_path: &Path, deps: &ClaimDeps) -> Result<String, String> {
    let db = Db::new(Some(db_path.to_path_buf()), [SOLE_WRITER.to_string()]);
    let store = MachineStore::with_hostname(db, deps.root_dir.clone(), deps.cpu.clone(), deps.hostname.clone());
    let row = store.upsert_local().await.map_err(|e| e.to_string())?;
    let id = row.id.as_str().filter(|id| !id.is_empty()).ok_or("the local machine row has no id")?.to_string();
    drop(store);
    // The boot moves the main file alone: every page has to be in it.
    let flush = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX)
        .map_err(|e| e.to_string())?;
    let busy: i64 = flush.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| r.get(0)).map_err(|e| e.to_string())?;
    drop(flush);
    let mut wal = db_path.as_os_str().to_os_string();
    wal.push("-wal");
    if busy != 0 || std::fs::metadata(wal).is_ok_and(|m| m.len() > 0) {
        return Err("the restored copy could not be checkpointed".into());
    }
    Ok(id)
}

/// The newest timestamp of a message or a card in a DB file.
pub fn newest_write(path: &Path) -> Option<String> {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX).ok()?;
    ["SELECT MAX(timestamp) AS t FROM messages", "SELECT MAX(updated_at) AS t FROM tasks"]
        .iter()
        // A copy without that table or column: the other one still answers.
        .filter_map(|sql| db.query_row(sql, [], |r| r.get::<_, Option<String>>(0)).ok().flatten())
        .max()
}

/// The report of `primary claim`: `{ok: true, outcome: "claimed", ..}` or a refusal with its code.
pub async fn claim_primary(mut deps: ClaimDeps) -> Value {
    let heard = deps.last_heard;
    let heard_at = heard.map(js::iso_time);
    let refuse = |code: &str, error: String| refusal(code, &error, &heard_at);
    if deps.role.is_primary() {
        return refuse("already_primary", "this server already is the primary".into());
    }
    let Some(restore) = deps.settings.restore.clone() else {
        return refuse("no_restore_command", format!("{RESTORE_COMMAND_ENV} is not set: there is no replica to take the primary from"));
    };
    if heard.is_none() && !deps.force {
        return refuse(
            "no_primary_signal",
            "the primary has not called this server since it started, so nothing says it is dead: check it, then claim with --force".into(),
        );
    }
    if let Some(at) = heard.filter(|_| !deps.force) {
        let ago = (deps.now)() - at;
        if ago < PRIMARY_ALIVE_WINDOW_MS {
            let seconds = (ago as f64 / 1000.0).round();
            return refuse("primary_alive", format!("the primary called this server {seconds} s ago, so it may not be dead: check it, then claim with --force"));
        }
    }
    let mut identity = None;
    if let Some(name) = &deps.settings.age_secret {
        identity = (deps.read_secret)(name).filter(|v| !v.is_empty());
        if identity.is_none() {
            return refuse("no_age_identity", format!("the secret {name} is not in the secret store"));
        }
    }

    let mut transfer: Option<Arc<LeaseTransfer>> = None;
    let mut record_holder = None;
    let mut renewer = None;
    if let Some(lease) = deps.lease.take() {
        match claim_primary_lease(lease.deps, deps.force, deps.role.epoch() + 1).await {
            Err(not) => {
                let detail = not.detail.map(|d| format!(": {d}")).unwrap_or_default();
                return refuse(&format!("lease_{}", not.reason), format!("the primary lease was not taken ({}{detail}): nothing changed", not.reason));
            }
            Ok(taken) => {
                let taken = Arc::new(taken);
                // The in-progress state lives one lease: renewed while the replica is restored, which can take minutes.
                let (renewing, every) = (taken.clone(), lease.renew_every);
                renewer = Some(Renewer(tokio::spawn(async move {
                    let mut beat = tokio::time::interval(every);
                    beat.tick().await;
                    loop {
                        beat.tick().await;
                        renewing.renew().await;
                    }
                })));
                record_holder = Some(lease.record_holder);
                transfer = Some(taken);
            }
        }
    }
    let report = restore_and_commit(&deps, &restore, identity, &heard_at, transfer.as_deref(), record_holder).await;
    drop(renewer);
    report
}

/// Stopped however the claim ends.
struct Renewer(tokio::task::JoinHandle<()>);

impl Drop for Renewer {
    fn drop(&mut self) {
        self.0.abort();
    }
}

async fn restore_and_commit(
    deps: &ClaimDeps,
    restore: &str,
    identity: Option<String>,
    heard_at: &Option<String>,
    transfer: Option<&LeaseTransfer>,
    record_holder: Option<Box<dyn Fn(&str) + Send + Sync>>,
) -> Value {
    let log = deps.log.as_ref();
    let dropped = |code: &str, error: String| {
        log(&format!("[primary] claim refused ({code}): {error}"));
        let _ = Switch::discard_incoming(&deps.state_dir);
        refusal(code, &error, heard_at)
    };
    let incoming = deps.state_dir.join(INCOMING_DIR);
    if let Err(error) = Switch::discard_incoming(&deps.state_dir).and_then(|()| private_dir(&incoming)) {
        return dropped("restore_failed", format!("the staging folder could not be prepared: {error}"));
    }
    let restored = incoming.join(DB_NAME);
    let mut env = BTreeMap::from([(RESTORE_OUTPUT_ENV.to_string(), restored.to_string_lossy().into_owned())]);
    if let Some(identity) = identity {
        env.insert(AGE_IDENTITY_ENV.into(), identity);
    }
    if let Some(failed) = (deps.run)(restore.to_string(), env).await {
        return dropped("restore_failed", format!("the restore command failed: {failed}"));
    }
    if !restored.exists() {
        return dropped("restore_empty", format!("the restore command wrote nothing at {RESTORE_OUTPUT_ENV}"));
    }
    // The row first, the checks after: the counts and the hash then describe the file the boot opens.
    let to_machine_id = match local_machine_id_in(&restored, deps).await {
        Ok(id) => id,
        Err(error) => return dropped("integrity", error),
    };
    let checked = tokio::task::block_in_place(|| -> Result<(RowCounts, u64, String), String> {
        let counts = verify_database_file(&restored)?;
        let size = std::fs::metadata(&restored).map_err(|e| e.to_string())?.len();
        Ok((counts, size, sha256_file(&restored).map_err(|e| e.to_string())?))
    });
    let (counts, size, sha256) = match checked {
        Ok(found) => found,
        Err(error) => return dropped("integrity", error),
    };
    let newest = tokio::task::block_in_place(|| newest_write(&restored));

    // With the lease, its epoch: the claim asked for at least the role's next one.
    let epoch = transfer.map_or_else(|| deps.role.epoch() + 1, LeaseTransfer::epoch);
    let from = deps.role.state().primary_machine_id.unwrap_or_else(|| "unknown".into());
    let counts_json = serde_json::to_value(counts).unwrap_or(Value::Null);
    let manifest = json!({
        "version": 1,
        "epoch": epoch,
        "toMachineId": to_machine_id,
        "toHostname": deps.hostname,
        "fromMachineId": from,
        "createdAt": js::iso_time((deps.now)()),
        "counts": counts_json,
        "files": [{ "name": DB_NAME, "size": size, "sha256": sha256 }],
        // Nobody waits on this restore; the hash satisfies the receiver's checks and names its status file.
        "confirmSha256": sha256_of(&random_uuid()),
    });
    let committed = tokio::task::block_in_place(|| {
        let local = CommitLocal { hostname: &deps.hostname, epoch: deps.role.epoch(), free_bytes: &free_bytes_of, receive: Some(&deps.receive) };
        deps.switch.commit_incoming(&deps.state_dir, &manifest, &local)
    });
    match committed {
        Ok(CommitVerdict::Committed(_)) => {}
        Ok(CommitVerdict::Refused { code, error }) => return dropped(code, error),
        Err(error) => return dropped("commit_failed", error),
    }
    if let Some(transfer) = transfer {
        // Done state last: until it lands the restore is not the primary's, and the boot never applies it.
        if transfer.finish().await.is_none() {
            return dropped("lease_lost", "the done state of the lease did not land (the previous primary resumed or another claim won): the restore is thrown away".into());
        }
        if let Some(record) = record_holder {
            record(transfer.nonce());
        }
    }
    log(&format!(
        "[primary] claimed the primary at epoch {epoch} from the replica of {from}: {}, newest write {}",
        js::stringify(&counts_json),
        newest.as_deref().unwrap_or("none")
    ));

    let mut report = json!({
        "ok": true, "outcome": "claimed", "epoch": epoch, "counts": counts_json,
        "newestWrite": newest, "lastHeardFromPrimary": heard_at,
    });
    if let Some(channels) = &deps.settings.channels {
        if let Some(failed) = (deps.run)(channels.clone(), BTreeMap::new()).await {
            let warning = format!("the channels command failed ({failed}): this primary runs without them until they are brought up by hand");
            log(&format!("[primary] {warning}"));
            report["warning"] = warning.into();
        }
    }
    (deps.restart)();
    report
}

fn private_dir(dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    fsx::set_mode(dir, 0o700)
}

fn sha256_of(text: &str) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(text.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}
