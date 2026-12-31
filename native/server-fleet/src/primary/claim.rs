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
use super::order::{order_fields, Order};
use super::replica::run_command_with_env;
use super::role::PrimaryRole;
use super::store::Env;
use super::switch::{free_bytes_of, sha256_file, verify_database_file, CommitLocal, CommitVerdict, ReceiveChecks, RowCounts, Switch, DB_NAME, INCOMING_DIR};
use crate::machine::store::upsert_local_row_as;

pub const RESTORE_COMMAND_ENV: &str = "TOPICS_REPLICA_RESTORE_COMMAND";
pub const AGE_SECRET_ENV: &str = "TOPICS_REPLICA_AGE_SECRET";
pub const CHANNELS_COMMAND_ENV: &str = "TOPICS_CLAIM_CHANNELS_COMMAND";
/// What the restore command receives in its environment.
pub const RESTORE_OUTPUT_ENV: &str = "TOPICS_RESTORE_OUTPUT";
pub const AGE_IDENTITY_ENV: &str = "TOPICS_REPLICA_AGE_IDENTITY";

/// A primary heard from more recently than this is not presumed dead without `force`.
pub const PRIMARY_ALIVE_WINDOW_MS: i64 = 10 * 60_000;
const CLAIM_COMMAND_TIMEOUT: Duration = Duration::from_secs(10 * 60);
/// A copy whose newest write is older than this is claimed only with `force`.
pub const COPY_STALE_AFTER_MS: i64 = 24 * 60 * 60_000;
/// Where a preview restores: never the folder a switch or a claim stages into.
const PREVIEW_DIR: &str = "primary-preview";
/// The replica is the database alone: said before the person confirms.
pub const NOT_IN_THE_COPY: [&str; 3] = ["attachments", "transcripts", "node tokens"];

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
    /// The signed request of this claim: it must name what the claim does, and it
    /// is what makes the other computers believe it.
    pub order: Option<Order>,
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

/// How old the newest write is; `None` when the copy does not say.
fn age_of(newest: Option<&str>) -> Option<i64> {
    let db = Connection::open_in_memory().ok()?;
    let seconds: Option<i64> = db.query_row("SELECT unixepoch(?1)", [newest?], |row| row.get(0)).ok()?;
    seconds.map(|s| (js::now_ms() - s * 1000).max(0))
}

fn is_stale(age: Option<i64>) -> bool {
    age.is_none_or(|age| age > COPY_STALE_AFTER_MS)
}

fn refusal(code: &str, error: &str, heard: Option<i64>) -> Value {
    json!({ "ok": false, "outcome": "refused", "code": code, "error": error, "lastHeardFromPrimary": heard.map(js::iso_time) })
}

/// What every claim and preview needs: a secondary, a restore command and, when
/// one is named, the identity that opens the replica.
fn prerequisites(deps: &ClaimDeps) -> Result<(String, Option<String>), (&'static str, String)> {
    if deps.role.is_primary() {
        return Err(("already_primary", "this server already is the primary".into()));
    }
    let Some(restore) = deps.settings.restore.clone() else {
        return Err(("no_restore_command", format!("{RESTORE_COMMAND_ENV} is not set: there is no replica to take the primary from")));
    };
    let mut identity = None;
    if let Some(name) = &deps.settings.age_secret {
        identity = (deps.read_secret)(name).filter(|v| !v.is_empty());
        if identity.is_none() {
            return Err(("no_age_identity", format!("the secret {name} is not in the secret store")));
        }
    }
    Ok((restore, identity))
}

/// Why a claim without `force` would be refused for what this server heard.
fn alive_refusal(heard: Option<i64>) -> Option<(&'static str, String)> {
    match heard {
        None => Some(("no_primary_signal", "the primary has not called this server since it started, so nothing says it is dead: check it, then claim with --force".into())),
        Some(at) if js::now_ms() - at < PRIMARY_ALIVE_WINDOW_MS => {
            let seconds = (js::now_ms() - at + 500) / 1000;
            Some(("primary_alive", format!("the primary called this server {seconds} s ago, so it may not be dead: check it, then claim with --force")))
        }
        Some(_) => None,
    }
}

/// Runs the restore command into `folder`, emptied first and readable by the owner alone.
fn restore_into(folder: &Path, restore: &str, identity: Option<&str>) -> Result<PathBuf, (String, String)> {
    let failed = |code: &str, error: String| (code.to_string(), error);
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(folder).map_err(|e| failed("error", e.to_string()))?;
    let restored = folder.join(DB_NAME);
    let output = restored.to_string_lossy().into_owned();
    let mut env = vec![(RESTORE_OUTPUT_ENV, output.as_str())];
    if let Some(identity) = identity {
        env.push((AGE_IDENTITY_ENV, identity));
    }
    if let Some(why) = run_command_with_env(restore, &env, CLAIM_COMMAND_TIMEOUT) {
        return Err(failed("restore_failed", format!("the restore command failed: {why}")));
    }
    if !restored.exists() {
        return Err(failed("restore_empty", format!("the restore command wrote nothing at {RESTORE_OUTPUT_ENV}")));
    }
    Ok(restored)
}

/// What a claim would bring, read before anyone confirms it: the replica is
/// restored aside, looked at and thrown away. Nothing changes. Blocking.
pub fn preview_claim(deps: &ClaimDeps) -> Value {
    let heard = deps.role.last_call_from_primary();
    let (restore, identity) = match prerequisites(deps) {
        Ok(found) => found,
        Err((code, error)) => return refusal(code, &error, heard),
    };
    let folder = deps.state_dir.join(PREVIEW_DIR);
    let _ = std::fs::remove_dir_all(&folder);
    // With the newest write, the id this computer would take in the copy: the order names it.
    let newest = restore_into(&folder, &restore, identity.as_deref())
        .and_then(|copy| Ok((newest_write(&copy), local_row_in(&copy, deps)?)));
    let _ = std::fs::remove_dir_all(&folder);
    let (newest, primary) = match newest {
        Ok(found) => found,
        Err((code, error)) => return refusal(&code, &error, heard),
    };
    let age = age_of(newest.as_deref());
    let mut report = json!({
        "ok": true, "outcome": "preview", "newestWrite": newest, "copyAgeMs": age, "stale": is_stale(age),
        "notInTheCopy": NOT_IN_THE_COPY, "lastHeardFromPrimary": heard.map(js::iso_time),
        "order": order_fields(deps.role.epoch() + 1, &primary, &deps.hostname),
    });
    if let Some((code, error)) = alive_refusal(heard) {
        report["warning"] = json!(error);
        report["code"] = json!(code);
    }
    report
}

/// The row of this computer in a restored copy, made if missing: its id is the
/// one this server takes once it runs on that copy.
fn local_row_in(copy: &Path, deps: &ClaimDeps) -> Result<String, (String, String)> {
    let failed = |e: topics_server_core::rusqlite::Error| ("integrity".to_string(), e.to_string());
    let db = Connection::open_with_flags(copy, OpenFlags::SQLITE_OPEN_READ_WRITE).map_err(failed)?;
    upsert_local_row_as(&db, &deps.hostname, &deps.version, &deps.role.local_machine_id()).map_err(failed)
}

const ORDER_OUTDATED: &str = "what was signed is not what this claim would do (the epoch or the computer changed): ask again and confirm";

/// The answer of `POST /__daemon/primary-claim`: `ok`, `outcome` and, on a
/// claim, how far the copy goes (`newestWrite`).
pub async fn claim_primary(deps: Arc<ClaimDeps>, force: bool) -> Value {
    let heard = deps.role.last_call_from_primary();
    let heard_at = heard.map(js::iso_time);
    let refuse = |code: String, error: String| refusal(&code, &error, heard);
    let (restore, identity) = match prerequisites(&deps) {
        Ok(found) => found,
        Err((code, error)) => return refuse(code.into(), error),
    };
    if let Some((code, error)) = alive_refusal(heard).filter(|_| !force) {
        return refuse(code.into(), error);
    }
    if deps.order.as_ref().is_some_and(|o| o.host().as_deref() != Some(deps.hostname.as_str()) || !epoch_is(o, deps.role.epoch() + 1)) {
        return refuse("order_outdated".into(), ORDER_OUTDATED.into());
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
    let mut restoring = tokio::task::spawn_blocking(move || restore_and_commit(&worker, &restore, identity, epoch, force));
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
        "newestWrite": restored.newest, "notInTheCopy": NOT_IN_THE_COPY, "lastHeardFromPrimary": heard_at,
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

fn epoch_is(order: &Order, epoch: i64) -> bool {
    serde_json::from_str::<Value>(&order.body).is_ok_and(|said| said["epoch"].as_i64() == Some(epoch))
}

struct Restored {
    counts: RowCounts,
    newest: Option<String>,
    from: String,
}

fn restore_and_commit(deps: &ClaimDeps, restore: &str, identity: Option<String>, epoch: i64, force: bool) -> Result<Restored, (String, String)> {
    fn failed(code: &str, error: impl ToString) -> (String, String) {
        (code.to_string(), error.to_string())
    }
    Switch::discard_incoming(&deps.state_dir).map_err(|e| failed("error", e))?;
    let restored = restore_into(&deps.state_dir.join(INCOMING_DIR), restore, identity.as_deref())?;
    // The row first, the checks after: the counts and the hash then describe the file the boot opens.
    let to_machine = local_row_in(&restored, deps)?;
    if deps.order.as_ref().is_some_and(|o| !o.names(epoch, &to_machine)) {
        return Err(failed("order_outdated", ORDER_OUTDATED));
    }
    let counts = verify_database_file(&restored).map_err(|e| failed("integrity", e))?;
    let newest = newest_write(&restored);
    if !force && is_stale(age_of(newest.as_deref())) {
        let said = newest.as_deref().unwrap_or("unknown");
        return Err(failed("stale_copy", format!("the newest write of the replica is {said}, more than a day old: what came after it is lost. Claim with --force to take it anyway")));
    }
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
        CommitVerdict::Committed(_) => {
            if let Some(order) = &deps.order {
                deps.role.record_order(order);
            }
            Ok(Restored { counts, newest, from })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::role::RoleDeps;
    use super::*;
    use std::sync::Mutex;

    /// A secondary of `gone` whose replica's newest write is `newest`.
    fn node(name: &str, newest: &str) -> (PathBuf, ClaimDeps) {
        let dir = std::env::temp_dir().join(format!("claim-age-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        for file in ["topics.db", "replica.db"] {
            let db = Connection::open(dir.join(file)).unwrap();
            db.execute_batch(
                "CREATE TABLE messages (timestamp TEXT); CREATE TABLE tasks (updated_at TEXT);
                 CREATE TABLE topics (id TEXT, session_key TEXT); CREATE TABLE claude_code_sessions (claude_session_id TEXT, session_key TEXT);
                 CREATE TABLE machines (id TEXT PRIMARY KEY, name TEXT, hostname TEXT, arch TEXT, platform TEXT, daemon_version TEXT, status TEXT,
                     last_heartbeat_at TEXT, last_seen_at TEXT, base_url TEXT, acknowledged_warnings TEXT, created_at TEXT, updated_at TEXT);
                 CREATE TABLE primary_state (id INTEGER PRIMARY KEY, primary_machine_id TEXT, epoch INTEGER NOT NULL DEFAULT 0, since TEXT, channel_device_id TEXT, channel_machine_id TEXT);
                 INSERT INTO primary_state (id, primary_machine_id, epoch) VALUES (1, 'gone', 1);",
            )
            .unwrap();
            db.execute("INSERT INTO messages VALUES (?1)", [newest]).unwrap();
        }
        let db = Connection::open(dir.join("topics.db")).unwrap();
        let role = PrimaryRole::new(RoleDeps::new(Arc::new(Mutex::new(db)), dir.join("primary-state.json"), || "me".to_string())).unwrap();
        let replica = dir.join("replica.db");
        let deps = ClaimDeps {
            role: Arc::new(role),
            lease: None,
            hostname: "me.test".into(),
            version: "test".into(),
            state_dir: dir.clone(),
            receive: ReceiveChecks::new(dir.join("secrets"), dir.clone(), dir.join("topics.db"), dir.join("projects"), Default::default()),
            commit: Arc::new(|_, _, _| Err("the commit was reached".into())),
            settings: ClaimSettings { restore: Some(format!("cp '{}' \"${RESTORE_OUTPUT_ENV}\"", replica.display())), ..Default::default() },
            read_secret: Box::new(|_| None),
            restart: Box::new(|| {}),
            log: |_| {},
            order: None,
        };
        (dir, deps)
    }

    fn outcome(deps: &ClaimDeps, force: bool) -> (String, String) {
        restore_and_commit(deps, deps.settings.restore.as_deref().unwrap(), None, 2, force).err().unwrap()
    }

    /// @covers RUSTSRV-31
    #[cfg(unix)]
    #[test]
    fn a_copy_older_than_a_day_is_taken_only_with_force() {
        let (dir, deps) = node("old", "2026-01-02T03:04:05.000Z");
        assert_eq!(outcome(&deps, false).0, "stale_copy");
        assert_eq!(outcome(&deps, true), ("error".into(), "the commit was reached".into()));
        let _ = std::fs::remove_dir_all(dir);
        let (dir, deps) = node("fresh", &js::iso_time(js::now_ms() - 3_600_000));
        assert_eq!(outcome(&deps, false), ("error".into(), "the commit was reached".into()));
        let _ = std::fs::remove_dir_all(dir);
    }
}
