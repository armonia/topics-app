//! Taking the primary over from a computer that died without warning
//! (`primary-claim.ts`).
//!
//! Nothing can be shipped from a dead primary, so the state comes from the
//! replica of its database, restored by a command the installation configures.
//! The copy is checked like a shipped one and committed through the same staged
//! manifest a planned switch uses, at the epoch above this server's. Whatever
//! the dead primary wrote after its last replicated write is lost.
//!
//! Only a person asks for it. With the lease configured it goes through the
//! lease and never around it.
//!
//! The replica may be encrypted: the identity is read from the secret store and
//! handed to the restore command in ITS environment only, never on a command
//! line, in a log or in a file of ours.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use topics_server_core::js;
use topics_server_core::rusqlite::{Connection, OpenFlags, OptionalExtension};

pub use super::claim_lease::ClaimLease;
use super::claim_lease::begin_transfer;
use super::holder::{process_nonce, record_lease_holder};
use super::lease::RENEW_EVERY_MS;
use super::replica::run_command_with_env;
use super::role::PrimaryRole;
use super::store::Env;
use super::switch::{free_bytes_of, sha256_file, verify_database_file, CommitLocal, CommitVerdict, ReceiveChecks, RowCounts, Switch, DB_NAME, INCOMING_DIR};
use crate::machine::store::upsert_local_row;

pub const RESTORE_COMMAND_ENV: &str = "TOPICS_REPLICA_RESTORE_COMMAND";
pub const AGE_SECRET_ENV: &str = "TOPICS_REPLICA_AGE_SECRET";
pub const CHANNELS_COMMAND_ENV: &str = "TOPICS_CLAIM_CHANNELS_COMMAND";
/// What the restore command receives in its environment.
pub const RESTORE_OUTPUT_ENV: &str = "TOPICS_RESTORE_OUTPUT";
pub const AGE_IDENTITY_ENV: &str = "TOPICS_REPLICA_AGE_IDENTITY";

/// A primary heard from more recently than this is not presumed dead without `force`.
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

pub type CommitStaged = Arc<dyn Fn(&Path, &Value, &CommitLocal) -> Result<CommitVerdict, String> + Send + Sync>;

/// The `commit` of [`ClaimDeps`] over a [`Switch`] of its own.
pub fn commit_with(switch: Switch) -> CommitStaged {
    Arc::new(move |state_dir, manifest, local| switch.commit_incoming(state_dir, manifest, local).map_err(|error| error.to_string()))
}

/// What the claim needs of the live server.
pub struct ClaimDeps {
    pub role: Arc<PrimaryRole>,
    pub lease: Option<ClaimLease>,
    pub hostname: String,
    /// The version written on this machine's row in the restored copy.
    pub version: String,
    pub state_dir: PathBuf,
    /// The checks a planned switch's receiver runs.
    pub receive: ReceiveChecks,
    pub commit: CommitStaged,
    pub settings: ClaimSettings,
    pub read_secret: Box<dyn Fn(&str) -> Option<String> + Send + Sync>,
    pub restart: Box<dyn Fn() + Send + Sync>,
    pub log: fn(&str),
}

/// The newest timestamp of a message or a card in a database file.
pub fn newest_write(path: &Path) -> Option<String> {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
    ["SELECT MAX(timestamp) FROM messages", "SELECT MAX(updated_at) FROM tasks"]
        .into_iter()
        // A copy without that table or column: the other one still answers.
        .filter_map(|sql| db.query_row(sql, [], |row| row.get::<_, Option<String>>(0)).optional().ok().flatten().flatten())
        .max()
}

/// The answer of `POST /__daemon/primary-claim`: `ok`, `outcome` and, on a
/// claim, how far the copy goes (`newestWrite`).
pub async fn claim_primary(deps: Arc<ClaimDeps>, force: bool) -> Value {
    let heard = deps.role.last_call_from_primary();
    let heard_at = heard.map(js::iso_time);
    let refuse = |code: String, error: String| {
        json!({ "ok": false, "outcome": "refused", "code": code, "error": error, "lastHeardFromPrimary": heard_at })
    };
    if deps.role.is_primary() {
        return refuse("already_primary".into(), "this server already is the primary".into());
    }
    let Some(restore) = deps.settings.restore.clone() else {
        return refuse("no_restore_command".into(), format!("{RESTORE_COMMAND_ENV} is not set: there is no replica to take the primary from"));
    };
    if !force {
        match heard {
            None => {
                return refuse(
                    "no_primary_signal".into(),
                    "the primary has not called this server since it started, so nothing says it is dead: check it, then claim with --force".into(),
                )
            }
            Some(at) if js::now_ms() - at < PRIMARY_ALIVE_WINDOW_MS => {
                let seconds = (js::now_ms() - at + 500) / 1000;
                return refuse("primary_alive".into(), format!("the primary called this server {seconds} s ago, so it may not be dead: check it, then claim with --force"));
            }
            Some(_) => {}
        }
    }
    let mut identity = None;
    if let Some(name) = &deps.settings.age_secret {
        identity = (deps.read_secret)(name).filter(|v| !v.is_empty());
        if identity.is_none() {
            return refuse("no_age_identity".into(), format!("the secret {name} is not in the secret store"));
        }
    }
    let mut transfer = None;
    if let Some(lease) = &deps.lease {
        match begin_transfer(lease, &deps.role.local_machine_id(), force, deps.role.epoch() + 1).await {
            Ok(begun) => transfer = Some(begun),
            Err((reason, detail)) => {
                let detail = detail.map(|d| format!(": {d}")).unwrap_or_default();
                return refuse(format!("lease_{reason}"), format!("the primary lease was not taken ({reason}{detail}): nothing changed"));
            }
        }
    }

    // With the lease, its epoch: the claim asked for at least the role's next one.
    let epoch = transfer.as_ref().map_or(deps.role.epoch() + 1, |t| t.epoch());
    let worker = deps.clone();
    let mut restoring = tokio::task::spawn_blocking(move || restore_and_commit(&worker, &restore, identity, epoch));
    // The in-progress state lives one lease: renewed while the replica is restored.
    let every = deps.lease.as_ref().map_or(Duration::from_millis(RENEW_EVERY_MS as u64), |l| l.renew_every);
    let restored = loop {
        tokio::select! {
            done = &mut restoring => break done,
            () = tokio::time::sleep(every) => {
                if let Some(transfer) = &mut transfer {
                    transfer.renew().await;
                }
            }
        }
    };
    let dropped = |code: &str, error: String| {
        (deps.log)(&format!("[primary] claim refused ({code}): {error}"));
        let _ = Switch::discard_incoming(&deps.state_dir);
        refuse(code.to_string(), error)
    };
    let restored = match restored {
        Ok(Ok(restored)) => restored,
        Ok(Err((code, error))) => return dropped(&code, error),
        Err(error) => return dropped("error", error.to_string()),
    };
    if let (Some(transfer), Some(lease)) = (&mut transfer, &deps.lease) {
        // Done state last: until it lands the restore is not the primary's, and the boot never applies it.
        if !transfer.finish().await {
            return dropped("lease_lost", "the done state of the lease did not land (the previous primary resumed or another claim won): the restore is thrown away".into());
        }
        record_lease_holder(&lease.holder_file, process_nonce(), i64::from(std::process::id()), &|line| (deps.log)(line));
    }
    (deps.log)(&format!(
        "[primary] claimed the primary at epoch {epoch} from the replica of {}: {}, newest write {}",
        restored.from,
        json!(restored.counts),
        restored.newest.as_deref().unwrap_or("none")
    ));
    let mut report = json!({
        "ok": true, "outcome": "claimed", "epoch": epoch, "counts": restored.counts,
        "newestWrite": restored.newest, "lastHeardFromPrimary": heard_at,
    });
    if let Some(command) = deps.settings.channels.clone() {
        let failed = tokio::task::spawn_blocking(move || run_command_with_env(&command, &[], CLAIM_COMMAND_TIMEOUT)).await;
        if let Some(why) = failed.unwrap_or_else(|error| Some(error.to_string())) {
            let warning = format!("the channels command failed ({why}): this primary runs without them until they are brought up by hand");
            (deps.log)(&format!("[primary] {warning}"));
            report["warning"] = json!(warning);
        }
    }
    (deps.restart)();
    report
}

struct Restored {
    counts: RowCounts,
    newest: Option<String>,
    from: String,
}

fn restore_and_commit(deps: &ClaimDeps, restore: &str, identity: Option<String>, epoch: i64) -> Result<Restored, (String, String)> {
    fn failed(code: &str, error: impl ToString) -> (String, String) {
        (code.to_string(), error.to_string())
    }
    Switch::discard_incoming(&deps.state_dir).map_err(|e| failed("error", e))?;
    let incoming = deps.state_dir.join(INCOMING_DIR);
    let mut folder = std::fs::DirBuilder::new();
    folder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut folder, 0o700);
    folder.create(&incoming).map_err(|e| failed("error", e))?;
    let restored = incoming.join(DB_NAME);
    let output = restored.to_string_lossy().into_owned();
    let mut env = vec![(RESTORE_OUTPUT_ENV, output.as_str())];
    if let Some(identity) = &identity {
        env.push((AGE_IDENTITY_ENV, identity.as_str()));
    }
    if let Some(why) = run_command_with_env(restore, &env, CLAIM_COMMAND_TIMEOUT) {
        return Err(failed("restore_failed", format!("the restore command failed: {why}")));
    }
    if !restored.exists() {
        return Err(failed("restore_empty", format!("the restore command wrote nothing at {RESTORE_OUTPUT_ENV}")));
    }
    // The row first, the checks after: the counts and the hash then describe the file the boot opens.
    let to_machine = {
        let db = Connection::open_with_flags(&restored, OpenFlags::SQLITE_OPEN_READ_WRITE).map_err(|e| failed("integrity", e))?;
        upsert_local_row(&db, &deps.hostname, &deps.version).map_err(|e| failed("integrity", e))?
    };
    let counts = verify_database_file(&restored).map_err(|e| failed("integrity", e))?;
    let newest = newest_write(&restored);
    let from = deps.role.state().primary_machine_id.unwrap_or_else(|| "unknown".into());
    let mut random = [0u8; 32];
    getrandom::fill(&mut random).map_err(|e| failed("error", e))?;
    let size = std::fs::metadata(&restored).map_err(|e| failed("error", e))?.len();
    let sha256 = sha256_file(&restored).map_err(|e| failed("error", e))?;
    let manifest = json!({
        "version": 1, "epoch": epoch, "toMachineId": to_machine, "toHostname": deps.hostname,
        "fromMachineId": from, "createdAt": js::iso_time(js::now_ms()), "counts": counts,
        "files": [{ "name": DB_NAME, "size": size, "sha256": sha256 }],
        // Nobody waits on this restore: the hash satisfies the receiver's checks and names its status file.
        "confirmSha256": Sha256::digest(random).iter().map(|b| format!("{b:02x}")).collect::<String>(),
    });
    let local = CommitLocal { hostname: &deps.hostname, epoch: deps.role.epoch(), free_bytes: &free_bytes_of, receive: Some(&deps.receive) };
    match (deps.commit)(&deps.state_dir, &manifest, &local).map_err(|e| failed("error", e))? {
        CommitVerdict::Refused { code, error } => Err(failed(&code.to_string(), error)),
        CommitVerdict::Committed(_) => Ok(Restored { counts, newest, from }),
    }
}
