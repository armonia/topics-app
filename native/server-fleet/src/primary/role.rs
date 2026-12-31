//! Which computer is the primary, and in which epoch (`primary-role.ts`). The
//! only writer of the `primary_state` table.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use serde::{Deserialize, Serialize};
use topics_server_core::{js, write_fence};
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};

use super::fence::Refusal;
use super::fsx;
use super::lease::PrimaryLease;
use super::order::{Order, PRIMARY_PROOF_HEADER};
use crate::ports::primary::Host;

pub const PRIMARY_EPOCH_HEADER: &str = "x-topics-primary-epoch";
pub const PAIRING_MACHINE_HEADER: &str = "x-topics-machine-id";
pub const PRIMARY_MACHINE_HEADER: &str = "x-topics-primary-machine";
pub const STALE_EPOCH_CODE: &str = "stale_primary_epoch";
pub const LOCAL_MACHINE_ID_FILE: &str = "primary-local-id.json";
/// The signed order of the move this server last learnt of, beside the state file.
const ORDER_FILE: &str = "primary-order.json";

/// Field order is the order in `primary-state.json`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrimaryState {
    pub primary_machine_id: Option<String>,
    pub epoch: i64,
    pub since: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrimaryChannel {
    pub device_id: String,
    pub machine_id: String,
}

/// What a pairing request declared.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingClaim {
    pub device_id: String,
    pub machine_id: String,
    #[serde(default)]
    pub epoch: Option<i64>,
}

/// The two headers of a request this role reads; the name is lower case.
pub trait RequestHeaders {
    fn header(&self, name: &str) -> Option<String>;
}

impl<S: std::hash::BuildHasher> RequestHeaders for std::collections::HashMap<String, String, S> {
    fn header(&self, name: &str) -> Option<String> {
        self.get(name).cloned()
    }
}

/// What the role reads from the lease: whether it is valid right now.
pub trait LeaseView: Send + Sync {
    fn lease_is_primary(&self) -> bool;
}

impl LeaseView for PrimaryLease {
    fn lease_is_primary(&self) -> bool {
        self.is_primary()
    }
}

/// Whether the person ordered that the computer `.1` be primary at epoch `.0`.
pub type Vouches = Box<dyn Fn(i64, &str, Option<&Order>) -> bool + Send + Sync>;

pub struct RoleDeps {
    /// A connection allowed to write `primary_state`.
    pub db: Arc<Mutex<Connection>>,
    pub state_file: PathBuf,
    pub local_machine_id: Box<dyn Fn() -> String + Send + Sync>,
    pub now: Box<dyn Fn() -> String + Send + Sync>,
    pub log: Box<dyn Fn(&str) + Send + Sync>,
    /// Says no until the server wires the person's keys.
    pub vouches: Vouches,
}

impl RoleDeps {
    pub fn new(db: Arc<Mutex<Connection>>, state_file: PathBuf, local_machine_id: impl Fn() -> String + Send + Sync + 'static) -> Self {
        Self { db, state_file, local_machine_id: Box::new(local_machine_id), now: Box::new(fsx::now_iso), log: Box::new(|line| eprintln!("{line}")), vouches: Box::new(|_, _, _| false) }
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

/// `database`: the file is of the server whose data that is. Another server on the
/// same folder writes its own primary there, which says nothing of this one. A file
/// that names no database was left by a switch, or by a server before this rule.
fn read_state_file(path: &std::path::Path, database: Option<&str>) -> Option<PrimaryState> {
    let raw = fsx::read_json(path)?;
    let of = raw.get("database").and_then(|v| v.as_str());
    if of.is_some() && of != database {
        return None;
    }
    let epoch = raw.get("epoch").and_then(fsx::integer).filter(|e| *e >= 0)?;
    let text = |key: &str| raw.get(key).and_then(|v| v.as_str()).map(str::to_string);
    Some(PrimaryState { primary_machine_id: text("primaryMachineId").filter(|id| !id.is_empty()), epoch, since: text("since") })
}

fn read_db(db: &Connection) -> rusqlite::Result<PrimaryState> {
    let row = db
        .query_row("SELECT primary_machine_id, epoch, since FROM primary_state WHERE id = 1", [], |r| {
            Ok(PrimaryState { primary_machine_id: r.get(0)?, epoch: r.get(1)?, since: r.get(2)? })
        })
        .optional()?;
    Ok(row.unwrap_or(PrimaryState { primary_machine_id: None, epoch: 0, since: None }))
}

fn channel_row(db: &Connection) -> (Option<String>, Option<String>) {
    db.query_row("SELECT channel_device_id, channel_machine_id FROM primary_state WHERE id = 1", [], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap_or((None, None))
}

/// The device of the primary that paired this server, even without a machine id.
pub fn read_channel_device_id(db: &Connection) -> Option<String> {
    channel_row(db).0.filter(|d| !d.is_empty())
}

fn write_db(db: &Connection, s: &PrimaryState) -> rusqlite::Result<()> {
    db.execute(
        "INSERT INTO primary_state (id, primary_machine_id, epoch, since) VALUES (1, ?1, ?2, ?3) \
         ON CONFLICT(id) DO UPDATE SET primary_machine_id = excluded.primary_machine_id, epoch = excluded.epoch, since = excluded.since",
        rusqlite::params![s.primary_machine_id, s.epoch, s.since],
    )?;
    Ok(())
}

fn declared_machine(req: &dyn RequestHeaders) -> Option<String> {
    let raw = req.header(PRIMARY_MACHINE_HEADER)?.trim().to_string();
    (!raw.is_empty() && raw.encode_utf16().count() <= 128).then_some(raw)
}

fn declared_epoch(req: &dyn RequestHeaders) -> Option<i64> {
    let raw = req.header(PRIMARY_EPOCH_HEADER)?;
    let raw = raw.trim();
    (!raw.is_empty() && raw.bytes().all(|b| b.is_ascii_digit())).then(|| raw.parse().unwrap_or(i64::MAX))
}

/// The id this computer had at its last boot. `dir` is the folder of the database: two
/// servers can share the folder of Topics, and each is a row of its own data.
pub fn read_local_machine_id(dir: &std::path::Path) -> Option<String> {
    fsx::read_json(&dir.join(LOCAL_MACHINE_ID_FILE))?.get("machineId")?.as_str().filter(|id| !id.is_empty()).map(str::to_string)
}

/// `writeLocalMachineId`: best effort, a failure never stops the server.
pub fn write_local_machine_id(dir: &std::path::Path, machine_id: &str, log: &dyn Fn(&str)) {
    let body = js::stringify(&serde_json::json!({ "machineId": machine_id }));
    let written = std::fs::create_dir_all(dir).and_then(|()| fsx::write_atomic(&dir.join(LOCAL_MACHINE_ID_FILE), body.as_bytes()));
    if let Err(error) = written {
        log(&format!("[primary] could not write {LOCAL_MACHINE_ID_FILE}, booting without it: {error}"));
    }
}

/// The flags the switch and the boot wait set on this server's own writers, and
/// the last call of the primary (`getPrimaryRole` and its module globals).
pub struct PrimaryRole {
    deps: RoleDeps,
    local_id: std::sync::OnceLock<String>,
    current: Mutex<PrimaryState>,
    lease: Mutex<Option<Arc<dyn LeaseView>>>,
    internal_writes_fenced: AtomicBool,
    boot_hold: AtomicBool,
    last_primary_call_at: Mutex<Option<i64>>,
}

impl PrimaryRole {
    pub fn new(deps: RoleDeps) -> Result<Self, String> {
        let from_file = read_state_file(&deps.state_file, lock(&deps.db).path());
        let from_db = read_db(&lock(&deps.db)).map_err(|e| e.to_string())?;
        let current = match &from_file {
            Some(file) if file.epoch > from_db.epoch => file.clone(),
            _ => from_db.clone(),
        };
        let configured = current.epoch > 0 || current.primary_machine_id.is_some();
        let out_of_step = from_file.as_ref().map(|f| f.epoch) != Some(current.epoch) || from_db.epoch != current.epoch;
        let role = Self {
            deps,
            local_id: std::sync::OnceLock::new(),
            current: Mutex::new(current.clone()),
            lease: Mutex::new(None),
            internal_writes_fenced: AtomicBool::new(false),
            boot_hold: AtomicBool::new(false),
            last_primary_call_at: Mutex::new(None),
        };
        if configured && out_of_step {
            if let Err(error) = role.persist(&current) {
                (role.deps.log)(&format!("[primary] could not write the primary state, booting with epoch {}: {error}", current.epoch));
            }
        }
        Ok(role)
    }

    fn persist(&self, s: &PrimaryState) -> Result<(), String> {
        if let Some(dir) = self.deps.state_file.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        // File first: if the DB write fails the file holds the newer epoch and boot repairs the DB.
        let mut body = serde_json::to_value(s).map_err(|e| e.to_string())?;
        if let Some(database) = lock(&self.deps.db).path().filter(|path| !path.is_empty()) {
            body["database"] = database.into();
        }
        fsx::write_atomic(&self.deps.state_file, js::stringify(&body).as_bytes()).map_err(|e| e.to_string())?;
        // Under the switch fence the DB is read-only on purpose: the file is the record.
        match write_db(&lock(&self.deps.db), s) {
            Err(error)
                if self.internal_writes_fenced.load(Ordering::SeqCst)
                    && (write_fence::refused(&error) || matches!(&error, rusqlite::Error::SqliteFailure(e, _) if e.code == rusqlite::ErrorCode::ReadOnly)) =>
            {
                Ok(())
            }
            written => written.map_err(|e| e.to_string()),
        }
    }

    pub fn local_machine_id(&self) -> String {
        // Read once: a hostname change must not turn this server into a secondary.
        self.local_id.get_or_init(|| (self.deps.local_machine_id)()).clone()
    }

    pub fn state(&self) -> PrimaryState {
        lock(&self.current).clone()
    }

    pub fn epoch(&self) -> i64 {
        lock(&self.current).epoch
    }

    fn chosen(&self) -> bool {
        let chosen = lock(&self.current).primary_machine_id.clone();
        chosen.is_none_or(|id| id == self.local_machine_id())
    }

    /// Chosen (or nobody was), and with a lease attached, while it is valid now.
    pub fn is_primary(&self) -> bool {
        if !self.chosen() {
            return false;
        }
        let lease = lock(&self.lease).clone();
        lease.is_none_or(|l| l.lease_is_primary())
    }

    pub fn attach_lease(&self, lease: Option<Arc<dyn LeaseView>>) {
        *lock(&self.lease) = lease;
    }

    pub fn lease_attached(&self) -> bool {
        lock(&self.lease).is_some()
    }

    /// The lease named a holder: adopt its epoch when above ours, never below.
    pub fn follow_lease(&self, epoch: i64, machine_id: &str) {
        let current = self.state();
        if epoch < current.epoch || (epoch == current.epoch && current.primary_machine_id.as_deref() == Some(machine_id)) {
            if epoch < current.epoch {
                (self.deps.log)(&format!(
                    "[primary] the lease names {machine_id} at epoch {epoch}, below this server's {}: the role keeps its epoch",
                    current.epoch
                ));
            }
            return;
        }
        match self.adopt(machine_id, epoch) {
            Ok(_) => (self.deps.log)(&format!("[primary] the lease names {machine_id} at epoch {epoch}: the role follows it")),
            Err(error) => (self.deps.log)(&format!("[primary] the lease names {machine_id} at epoch {epoch}, not adopted: {error}")),
        }
    }

    /// Whether an epoch heard from the network may be taken. Epoch 1 only
    /// records who was always the primary; above it the person must have signed.
    pub fn vouches(&self, epoch: i64, primary: &str, order: Option<&Order>) -> bool {
        (self.deps.vouches)(epoch, primary, order)
    }

    fn believes(&self, epoch: i64, primary: &str, order: Option<&Order>, from: &str) -> bool {
        let believed = epoch <= 1 || self.vouches(epoch, primary, order);
        if !believed {
            (self.deps.log)(&format!(
                "[primary] epoch {epoch} naming {primary}, said by {from}, carries no signature of the person that this computer trusts: ignored. \
                 If the move was yours, an administrator adds the signing computer's public key to the peer-keys file of this one"
            ));
        }
        believed
    }

    fn order_file(&self) -> PathBuf {
        self.deps.state_file.with_file_name(ORDER_FILE)
    }

    /// Keeps the order of a move, to show it to whoever has not seen the move yet.
    pub fn record_order(&self, order: &Order) {
        let written = serde_json::to_vec(order).map_err(|e| e.to_string()).and_then(|body| {
            let file = self.order_file();
            file.parent().map_or(Ok(()), std::fs::create_dir_all).and_then(|()| fsx::write_atomic(&file, &body)).map_err(|e| e.to_string())
        });
        if let Err(error) = written {
            (self.deps.log)(&format!("[primary] the signed order was not kept, other computers may not follow this move: {error}"));
        }
    }

    /// The order behind the role this server holds now.
    pub fn order(&self) -> Option<Order> {
        let current = self.state();
        let primary = current.primary_machine_id?;
        let order: Order = serde_json::from_value(fsx::read_json(&self.order_file())?).ok()?;
        order.names(current.epoch, &primary).then_some(order)
    }

    /// Records a new primary. The epoch only goes up.
    pub fn adopt(&self, machine_id: &str, epoch: i64) -> Result<PrimaryState, String> {
        if machine_id.is_empty() {
            return Err("primary machine id is required".into());
        }
        let current = self.state();
        if epoch < current.epoch {
            return Err(format!("epoch {epoch} is below the current {}", current.epoch));
        }
        if epoch == current.epoch && current.primary_machine_id.as_deref().is_some_and(|id| id != machine_id) {
            return Err(format!("epoch {epoch} already belongs to another primary"));
        }
        let chosen = PrimaryState { primary_machine_id: Some(machine_id.to_string()), epoch, since: Some((self.deps.now)()) };
        // Persist first: a write that fails leaves the role it had.
        self.persist(&chosen)?;
        *lock(&self.current) = chosen.clone();
        Ok(chosen)
    }

    /// Records the first primary of an installation that never had one. At epoch
    /// zero a server declares nothing and waits for nobody, and a node takes
    /// itself for the primary. A no-op once any primary is recorded.
    pub fn register_first(&self, machine_id: &str, epoch: i64) -> Result<bool, String> {
        let current = self.state();
        if current.epoch > 0 || current.primary_machine_id.is_some() {
            return Ok(false);
        }
        self.adopt(machine_id, epoch.max(1)).map(|_| true)
    }

    /// A 409 for a request carrying a lower epoch than ours, with the order that
    /// lets the caller believe it.
    pub fn reject_stale(&self, req: &dyn RequestHeaders) -> Option<Refusal> {
        let presented = declared_epoch(req)?;
        let current = self.state();
        (presented < current.epoch).then(|| {
            let mut body = serde_json::json!({
                "code": STALE_EPOCH_CODE, "error": "This primary was replaced by a newer epoch", "epoch": current.epoch, "presented": presented,
            });
            if let Some(order) = self.order() {
                body["primary"] = serde_json::json!(current.primary_machine_id);
                body["proof"] = serde_json::json!(order);
            }
            Refusal::json(409, body)
        })
    }

    /// Adopts the higher epoch a request declares, only from the channel's device.
    pub fn adopt_from(&self, req: &dyn RequestHeaders, caller_device: Option<&str>) -> bool {
        let Some(presented) = declared_epoch(req).filter(|p| *p > self.epoch()) else { return false };
        let Some(channel) = self.channel() else { return false };
        if caller_device.is_none_or(|d| d != channel.device_id) {
            return false;
        }
        let id = declared_machine(req).unwrap_or(channel.machine_id);
        // Only a claim or a switch makes this computer the primary, never a header.
        if id == self.local_machine_id() {
            return false;
        }
        let from = self.epoch();
        let order = Order::from_headers(req);
        if !self.believes(presented, &id, order.as_ref(), &channel.device_id) {
            return false;
        }
        match self.adopt(&id, presented) {
            Ok(_) => {
                if let Some(order) = &order {
                    self.record_order(order);
                }
                let role = if self.is_primary() { "the primary" } else { "a secondary" };
                (self.deps.log)(&format!("[primary] adopted epoch {presented} from {id} (was {from}): this server is {role}"));
                true
            }
            Err(error) => {
                (self.deps.log)(&format!("[primary] epoch {presented} from {id} not adopted: {error}"));
                false
            }
        }
    }

    /// A node paired before pairings carried the computer's name knows no
    /// primary, and would take itself for it. The first call of a server that
    /// declares itself the primary, with the credential it was paired with, says
    /// who commands. A no-op once any primary is recorded.
    pub fn learn_primary(&self, req: &dyn RequestHeaders, caller_device: &str) -> bool {
        let Some(epoch) = declared_epoch(req).filter(|e| *e > 0) else { return false };
        let current = self.state();
        if current.epoch > 0 || current.primary_machine_id.is_some() {
            return false;
        }
        let Some(machine) = declared_machine(req) else { return false };
        let order = Order::from_headers(req);
        if machine == self.local_machine_id() || !self.is_server_credential(caller_device) || !self.believes(epoch, &machine, order.as_ref(), caller_device) {
            return false;
        }
        if let Err(error) = self.adopt(&machine, epoch) {
            (self.deps.log)(&format!("[primary] epoch {epoch} from {machine} not adopted: {error}"));
            return false;
        }
        if let Some(order) = &order {
            self.record_order(order);
        }
        let channel = PairingClaim { device_id: caller_device.to_string(), machine_id: machine, epoch: Some(epoch) };
        if let Err(error) = self.record_channel(&channel) {
            (self.deps.log)(&format!("[primary] channel not recorded: {error}"));
        }
        true
    }

    /// A live credential a server was paired with, never a person's or a guest's.
    fn is_server_credential(&self, device: &str) -> bool {
        lock(&self.deps.db)
            .query_row(
                "SELECT 1 FROM node_devices n JOIN devices d ON d.id = n.device_id
                  WHERE n.device_id = ?1 AND d.revoked_at IS NULL AND COALESCE(d.role, 'owner') != 'guest'",
                [device],
                |_| Ok(()),
            )
            .is_ok()
    }

    /// The primary that paired this server.
    pub fn channel(&self) -> Option<PrimaryChannel> {
        match channel_row(&lock(&self.deps.db)) {
            (Some(device_id), Some(machine_id)) if !device_id.is_empty() && !machine_id.is_empty() => Some(PrimaryChannel { device_id, machine_id }),
            _ => None,
        }
    }

    /// Records the primary that just paired this server.
    pub fn record_channel(&self, next: &PairingClaim) -> Result<(), String> {
        let existing = self.channel();
        let current = self.state();
        let takes_over = next.epoch.is_some_and(|e| e > current.epoch);
        if let Some(existing) = existing.filter(|e| e.machine_id != next.machine_id) {
            if current.primary_machine_id.as_deref() != Some(&next.machine_id) && !takes_over {
                let declared = next.epoch.map_or_else(|| "none".to_string(), |e| e.to_string());
                (self.deps.log)(&format!(
                    "[primary] pairing from {} at epoch {declared} ignored: the channel belongs to {} and this server is at epoch {}",
                    next.machine_id, existing.machine_id, current.epoch
                ));
                return Ok(());
            }
        }
        lock(&self.deps.db)
            .execute("UPDATE primary_state SET channel_device_id = ?1, channel_machine_id = ?2 WHERE id = 1", [&next.device_id, &next.machine_id])
            .map_err(|e| e.to_string())?;
        (self.deps.log)(&format!(
            "[primary] paired by machine {}: a higher epoch is now adopted only from its device {}",
            next.machine_id, next.device_id
        ));
        Ok(())
    }

    /// Headers of an outgoing call, only while this server is the chosen primary.
    pub fn outgoing_headers(&self) -> Vec<(&'static str, String)> {
        let current = self.state();
        if current.epoch > 0 && current.primary_machine_id.is_some() && self.is_primary() {
            let mut out = vec![(PRIMARY_EPOCH_HEADER, current.epoch.to_string()), (PRIMARY_MACHINE_HEADER, self.local_machine_id())];
            out.extend(self.order().map(|order| (PRIMARY_PROOF_HEADER, order.encode())));
            out
        } else {
            Vec::new()
        }
    }

    pub fn pairing_headers(&self) -> Vec<(&'static str, String)> {
        if !self.is_primary() {
            return Vec::new();
        }
        let mut out = vec![(PAIRING_MACHINE_HEADER, self.local_machine_id())];
        let epoch = self.epoch();
        if epoch > 0 {
            out.push((PRIMARY_EPOCH_HEADER, epoch.to_string()));
        }
        out
    }

    /// The gate of `/api/nodes/*`: a replaced primary is refused before it touches a card.
    pub fn guard_nodes_call(&self, req: &dyn RequestHeaders, caller_device: Option<&str>) -> Option<Refusal> {
        let stale = self.reject_stale(req);
        if stale.is_none() {
            self.adopt_from(req, caller_device);
            self.note_call_from_primary(req, caller_device);
        }
        stale
    }

    fn note_call_from_primary(&self, req: &dyn RequestHeaders, caller_device: Option<&str>) {
        if caller_device.is_none_or(str::is_empty) {
            return;
        }
        let state = self.state();
        if state.epoch == 0 || declared_epoch(req) != Some(state.epoch) {
            return;
        }
        if state.primary_machine_id.is_none() || declared_machine(req) != state.primary_machine_id {
            return;
        }
        *lock(&self.last_primary_call_at) = Some(js::now_ms());
    }

    pub fn last_call_from_primary(&self) -> Option<i64> {
        *lock(&self.last_primary_call_at)
    }

    /// Set by the switch fence: this server's own writers stop.
    pub fn fence_internal_writes(&self, on: bool) {
        self.internal_writes_fenced.store(on, Ordering::SeqCst);
    }

    pub fn hold_internal_writes_until_nodes_answer(&self) {
        self.boot_hold.store(true, Ordering::SeqCst);
    }

    pub fn release_boot_hold(&self) {
        self.boot_hold.store(false, Ordering::SeqCst);
    }

    pub fn is_boot_hold_active(&self) -> bool {
        self.boot_hold.load(Ordering::SeqCst)
    }

    /// `isThisServerPrimary`: the role, plus the fence, the boot wait and quiet mode.
    pub fn is_this_server_primary(&self, host: &dyn Host) -> bool {
        !self.internal_writes_fenced.load(Ordering::SeqCst) && !self.is_boot_hold_active() && !host.quiet_mode() && self.is_primary()
    }
}
