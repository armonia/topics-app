//! `bun run primary claim` (`primary-claim.ts`): a node takes the primary over
//! from a computer that died without warning. The state comes from the replica
//! of its DB, restored by a configured command, checked like a shipped one and
//! committed through the staged manifest of a planned switch, one epoch above;
//! the restart swaps it in. With the lease configured the claim goes through it.
//!
//! SECURITY: the age identity of the replica goes to the restore command in its
//! environment only, never on a command line, in a log or in a file of ours.

use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use topics_server_core::js;
use topics_server_core::rusqlite::{Connection, OpenFlags};

use super::holder::random_uuid;
use super::lease::RENEW_EVERY_MS;
use super::lease_claim::{claim_primary_lease, ClaimDeps, LeaseTransfer};
use super::replica::describe;
use super::role::PrimaryRole;
use super::store::Env;
use super::switch::{
    free_bytes_of, sha256_file, staged_path, verify_database_file, CommitLocal, CommitVerdict, ReceiveChecks, RowCounts, Switch, DB_NAME,
    INCOMING_DIR,
};
use crate::machine::store::upsert_local_in;

/// Instance settings; every default is empty and leaves the claim off.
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

/// Runs one configured command line with extra environment; why it failed, or `None`.
pub type CommandRunner =
    Arc<dyn Fn(String, Vec<(String, String)>) -> Pin<Box<dyn Future<Output = Option<String>> + Send>> + Send + Sync>;

pub fn claim_command_runner() -> CommandRunner {
    Arc::new(|command, env| Box::pin(run_claim_command(command, env, CLAIM_COMMAND_TIMEOUT)))
}

/// Asynchronous: a restore that takes minutes must not stop the server answering.
pub async fn run_claim_command(command: String, extra_env: Vec<(String, String)>, timeout: Duration) -> Option<String> {
    #[cfg(not(windows))]
    let mut shell = {
        let mut shell = tokio::process::Command::new("sh");
        shell.arg("-c").arg(&command);
        shell
    };
    // `cmd /c` reads the rest of its line raw: quoting it again would break the command.
    #[cfg(windows)]
    let mut shell = {
        let mut shell = tokio::process::Command::new("cmd");
        shell.arg("/c").raw_arg(&command);
        shell
    };
    // Output ignored: whatever the command prints is not ours to copy into a log.
    shell.envs(extra_env).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true);
    let mut child = match shell.spawn() {
        Ok(child) => child,
        Err(error) => return Some(error.to_string()),
    };
    let status = match tokio::time::timeout(timeout, child.wait()).await {
        Ok(status) => status,
        Err(_) => {
            let _ = child.start_kill();
            child.wait().await
        }
    };
    match status {
        Ok(status) if status.success() => None,
        Ok(status) => Some(describe(status)),
        Err(error) => Some(error.to_string()),
    }
}

/// The lease side of a claim, present only when the lease is configured.
pub struct ClaimLease {
    pub deps: ClaimDeps,
    /// The done state landed: the restart takes the lease back at once.
    pub record_holder: Box<dyn Fn(&str) + Send + Sync>,
    pub renew_every: Duration,
}

impl ClaimLease {
    pub fn new(deps: ClaimDeps, record_holder: Box<dyn Fn(&str) + Send + Sync>) -> Self {
        Self { deps, record_holder, renew_every: Duration::from_millis(RENEW_EVERY_MS as u64) }
    }
}

pub struct Claim {
    pub role: Arc<PrimaryRole>,
    pub lease: Option<ClaimLease>,
    /// The checkout the server runs from: the machine row records its version.
    pub root: PathBuf,
    pub hostname: String,
    pub state_dir: PathBuf,
    /// The folders and replica the boot will write, as a switch's receiver checks them.
    pub receive: Arc<ReceiveChecks>,
    pub switch: Arc<Switch>,
    pub settings: ClaimSettings,
    pub read_secret: Box<dyn Fn(&str) -> Option<String> + Send + Sync>,
    /// When the primary last called this server since it started.
    pub last_heard_ms: Option<i64>,
    pub force: bool,
    pub restart: Box<dyn Fn() + Send + Sync>,
    pub run: CommandRunner,
    pub now_ms: Box<dyn Fn() -> i64 + Send + Sync>,
    pub log: Box<dyn Fn(&str) + Send + Sync>,
}

/// The newest timestamp of a message or a card in a DB file.
pub fn newest_write(path: &Path) -> Option<String> {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
    ["SELECT MAX(timestamp) FROM messages", "SELECT MAX(updated_at) FROM tasks"]
        .iter()
        // A copy without that table or column: the other one still answers.
        .filter_map(|sql| db.query_row(sql, [], |r| r.get::<_, Option<String>>(0)).ok().flatten())
        .filter(|t| !t.is_empty())
        .max()
}

impl Claim {
    fn refuse(&self, code: &str, error: impl Into<String>) -> Value {
        let heard = self.last_heard_ms.map(js::iso_time);
        json!({ "ok": false, "outcome": "refused", "code": code, "error": error.into(), "lastHeardFromPrimary": heard })
    }

    /// The report of the claim, as the CLI prints it.
    pub async fn run(self) -> Value {
        if self.role.is_primary() {
            return self.refuse("already_primary", "this server already is the primary");
        }
        let Some(restore) = self.settings.restore.clone() else {
            return self.refuse("no_restore_command", format!("{RESTORE_COMMAND_ENV} is not set: there is no replica to take the primary from"));
        };
        if !self.force {
            let Some(heard) = self.last_heard_ms else {
                return self.refuse(
                    "no_primary_signal",
                    "the primary has not called this server since it started, so nothing says it is dead: check it, then claim with --force",
                );
            };
            let since = (self.now_ms)() - heard;
            if since < PRIMARY_ALIVE_WINDOW_MS {
                let seconds = (since as f64 / 1000.0).round() as i64;
                return self.refuse("primary_alive", format!("the primary called this server {seconds} s ago, so it may not be dead: check it, then claim with --force"));
            }
        }
        let mut identity = None;
        if let Some(name) = &self.settings.age_secret {
            identity = (self.read_secret)(name).filter(|v| !v.is_empty());
            if identity.is_none() {
                return self.refuse("no_age_identity", format!("the secret {name} is not in the secret store"));
            }
        }
        let Some(lease) = &self.lease else { return self.restore_and_commit(restore, identity, None).await };
        let transfer = match claim_primary_lease(&lease.deps, self.force, self.role.epoch() + 1).await {
            Ok(transfer) => tokio::sync::Mutex::new(transfer),
            Err(refused) => {
                let detail = refused.detail().map(|d| format!(": {d}")).unwrap_or_default();
                let reason = refused.reason();
                return self.refuse(&format!("lease_{reason}"), format!("the primary lease was not taken ({reason}{detail}): nothing changed"));
            }
        };
        // The in-progress state lives one lease: renewed while the replica is restored.
        let renewer = async {
            loop {
                tokio::time::sleep(lease.renew_every).await;
                transfer.lock().await.renew().await;
            }
        };
        tokio::select! {
            report = self.restore_and_commit(restore, identity, Some(&transfer)) => report,
            () = renewer => unreachable!("the renewer never returns"),
        }
    }

    fn dropped(&self, code: &str, error: impl Into<String>) -> Value {
        let error = error.into();
        (self.log)(&format!("[primary] claim refused ({code}): {error}"));
        let _ = Switch::discard_incoming(&self.state_dir);
        self.refuse(code, error)
    }

    async fn restore_and_commit(&self, restore: String, identity: Option<String>, transfer: Option<&tokio::sync::Mutex<LeaseTransfer>>) -> Value {
        let restored = staged_path(&self.state_dir, DB_NAME);
        let prepared = Switch::discard_incoming(&self.state_dir).and_then(|()| private_dir(&self.state_dir.join(INCOMING_DIR)));
        if let Err(error) = prepared {
            return self.dropped("restore_failed", format!("the staging folder could not be prepared: {error}"));
        }
        let mut env = vec![(RESTORE_OUTPUT_ENV.to_string(), restored.to_string_lossy().into_owned())];
        if let Some(identity) = identity {
            env.push((AGE_IDENTITY_ENV.to_string(), identity));
        }
        if let Some(failed) = (self.run)(restore, env).await {
            return self.dropped("restore_failed", format!("the restore command failed: {failed}"));
        }
        if !restored.exists() {
            return self.dropped("restore_empty", format!("the restore command wrote nothing at {RESTORE_OUTPUT_ENV}"));
        }
        // With the lease, its epoch: the claim asked for at least the role's next one.
        let epoch = match transfer {
            Some(transfer) => transfer.lock().await.epoch(),
            None => self.role.epoch() + 1,
        };
        let from = self.role.state().primary_machine_id.unwrap_or_else(|| "unknown".into());
        let created = js::iso_time((self.now_ms)());
        let (verdict, newest) = match self.commit(restored, epoch, from.clone(), created).await {
            Ok(done) => done,
            Err((code, error)) => return self.dropped(code, error),
        };
        let counts = match verdict {
            CommitVerdict::Committed(counts) => counts,
            CommitVerdict::Refused { code, error } => return self.dropped(code, error),
        };
        if let Some(transfer) = transfer {
            // Done state last: until it lands the restore is not the primary's.
            let mut transfer = transfer.lock().await;
            if transfer.finish().await.is_none() {
                return self.dropped("lease_lost", "the done state of the lease did not land (the previous primary resumed or another claim won): the restore is thrown away");
            }
            if let Some(lease) = &self.lease {
                (lease.record_holder)(&transfer.nonce());
            }
        }
        (self.log)(&format!(
            "[primary] claimed the primary at epoch {epoch} from the replica of {from}: {}, newest write {}",
            counts_json(counts),
            newest.as_deref().unwrap_or("none")
        ));
        let mut warning = None;
        if let Some(channels) = self.settings.channels.clone() {
            if let Some(failed) = (self.run)(channels, Vec::new()).await {
                let text = format!("the channels command failed ({failed}): this primary runs without them until they are brought up by hand");
                (self.log)(&format!("[primary] {text}"));
                warning = Some(text);
            }
        }
        (self.restart)();
        let mut report = json!({
            "ok": true, "outcome": "claimed", "epoch": epoch, "counts": counts, "newestWrite": newest,
            "lastHeardFromPrimary": self.last_heard_ms.map(js::iso_time),
        });
        if let Some(warning) = warning {
            report["warning"] = json!(warning);
        }
        report
    }

    /// The checks of the restored copy and the staged manifest, off the runtime.
    async fn commit(
        &self,
        restored: PathBuf,
        epoch: i64,
        from: String,
        created: String,
    ) -> Result<(CommitVerdict, Option<String>), (&'static str, String)> {
        let (root, hostname, state_dir) = (self.root.clone(), self.hostname.clone(), self.state_dir.clone());
        let (receive, switch, local_epoch) = (self.receive.clone(), self.switch.clone(), self.role.epoch());
        let work = move || {
            let broken = |error: String| ("integrity", error);
            // The row first, the checks after: counts and hash describe the file the boot opens.
            // The boot finds itself by hostname, and the copy comes from another computer's DB.
            let to = upsert_local_in(&restored, &root, &hostname).map_err(broken)?;
            let counts = verify_database_file(&restored).map_err(broken)?;
            let newest = newest_write(&restored);
            let io = |error: std::io::Error| broken(error.to_string());
            let manifest = json!({
                "version": 1, "epoch": epoch, "toMachineId": to, "toHostname": hostname, "fromMachineId": from,
                "createdAt": created, "counts": counts,
                "files": [{ "name": DB_NAME, "size": std::fs::metadata(&restored).map_err(io)?.len(), "sha256": sha256_file(&restored).map_err(io)? }],
                // Nobody waits on this restore; the hash only satisfies the receiver's checks.
                "confirmSha256": Sha256::digest(random_uuid().as_bytes()).iter().map(|b| format!("{b:02x}")).collect::<String>(),
            });
            let local = CommitLocal { hostname: &hostname, epoch: local_epoch, free_bytes: &free_bytes_of, receive: Some(&receive) };
            let verdict = switch.commit_incoming(&state_dir, &manifest, &local).map_err(broken)?;
            Ok((verdict, newest))
        };
        tokio::task::spawn_blocking(work).await.map_err(|e| ("integrity", e.to_string()))?
    }
}

fn counts_json(counts: RowCounts) -> String {
    serde_json::to_value(counts).map(|v| js::stringify(&v)).unwrap_or_default()
}

fn private_dir(dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    super::fsx::set_mode(dir, 0o700)
}
