//! The `machines` table (`services/machine-store.ts`). Rust writes it only as
//! its one owner: see [`OWNED_TABLES`].

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};

use serde::Serialize;
use serde_json::{Map, Value};
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension, Row};
use topics_server_core::{js, Db, DbError};

use super::capabilities::MachineCapabilities;
use super::host;
use crate::ports::machine::CpuGate;

pub const OWNED_TABLES: &[&str] = &["machines"];
const READING_TTL_MS: i64 = 3 * 60_000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Machine {
    pub id: Value,
    pub name: Value,
    pub hostname: Value,
    pub arch: Value,
    pub platform: Value,
    pub daemon_version: Value,
    pub status: Value,
    pub last_heartbeat_at: Value,
    pub last_seen_at: Value,
    pub acknowledged_warnings: Value,
    pub base_url: Value,
    pub slots: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub models: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtimes: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<MachineCapabilities>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub free_memory_mb: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub free_disk_gb: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cpu_busy_percent: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cpu_closed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resources_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource_report: Option<bool>,
    pub created_at: Value,
    pub updated_at: Value,
}

#[derive(Debug)]
pub enum StoreError {
    /// `MachineInUseError`.
    InUse { topics: i64, tasks: i64 },
    Db(DbError),
}

impl std::fmt::Display for StoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            StoreError::InUse { topics, tasks } => write!(f, "Machine has {topics} topic(s) and {tasks} task(s). Clear or reassign them first."),
            StoreError::Db(error) => write!(f, "{error}"),
        }
    }
}

impl std::error::Error for StoreError {}

impl From<DbError> for StoreError {
    fn from(error: DbError) -> Self {
        StoreError::Db(error)
    }
}

/// An outer `None` leaves the stored reading alone, an inner `None` clears it.
#[derive(Debug, Clone, Default)]
pub struct Reported {
    pub version: Option<String>,
    pub models: Option<Vec<String>>,
    pub runtimes: Option<Vec<String>>,
    pub free_memory_mb: Option<Option<f64>>,
    pub free_disk_gb: Option<Option<f64>>,
    pub cpu_busy_percent: Option<Option<f64>>,
    pub resource_report: Option<bool>,
    pub capabilities: Option<MachineCapabilities>,
}

/// What nodes said on their last probe: kept in memory, the next one refills it.
#[derive(Default)]
struct Readings {
    models: HashMap<String, Vec<String>>,
    runtimes: HashMap<String, Vec<String>>,
    capabilities: HashMap<String, MachineCapabilities>,
    free_disk: HashMap<String, (f64, i64)>,
    free_memory: HashMap<String, (f64, i64)>,
    cpu: HashMap<String, (f64, i64)>,
    cpu_closed: HashMap<String, bool>,
    declares_report: HashSet<String>,
}

/// A reading still fresh, forgotten once older than the TTL.
fn fresh(map: &mut HashMap<String, (f64, i64)>, id: &str) -> Option<(f64, i64)> {
    let reading = *map.get(id)?;
    if js::now_ms() - reading.1 > READING_TTL_MS {
        map.remove(id);
        return None;
    }
    Some(reading)
}

fn cell(row: &Row<'_>, column: &str) -> rusqlite::Result<Value> {
    use rusqlite::types::ValueRef;
    let value = match row.get_ref(column) {
        Ok(value) => value,
        // A database older than the column.
        Err(rusqlite::Error::InvalidColumnName(_)) => return Ok(Value::Null),
        Err(error) => return Err(error),
    };
    Ok(match value {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(n) => Value::from(n),
        ValueRef::Real(n) => Value::from(n),
        ValueRef::Text(t) | ValueRef::Blob(t) => Value::from(String::from_utf8_lossy(t).into_owned()),
    })
}

fn from_row(row: &Row<'_>) -> rusqlite::Result<Machine> {
    let warnings = cell(row, "acknowledged_warnings")?;
    let warnings = warnings.as_str().filter(|w| !w.is_empty()).and_then(|w| serde_json::from_str(w).ok()).unwrap_or_else(|| Value::Object(Map::new()));
    Ok(Machine {
        id: cell(row, "id")?,
        name: cell(row, "name")?,
        hostname: cell(row, "hostname")?,
        arch: cell(row, "arch")?,
        platform: cell(row, "platform")?,
        daemon_version: cell(row, "daemon_version")?,
        status: cell(row, "status")?,
        last_heartbeat_at: cell(row, "last_heartbeat_at")?,
        last_seen_at: cell(row, "last_seen_at")?,
        acknowledged_warnings: warnings,
        base_url: cell(row, "base_url")?,
        slots: cell(row, "slots")?,
        models: None,
        runtimes: None,
        capabilities: None,
        free_memory_mb: None,
        free_disk_gb: None,
        cpu_busy_percent: None,
        cpu_closed: None,
        resources_at_ms: None,
        resource_report: None,
        created_at: cell(row, "created_at")?,
        updated_at: cell(row, "updated_at")?,
    })
}

fn one(db: &Connection, column: &str, value: &str) -> rusqlite::Result<Option<Machine>> {
    db.query_row(&format!("SELECT * FROM machines WHERE {column} = ?"), [value], from_row).optional()
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or("")
}

/// Under the 30 s heartbeat, so every tick of the timer still writes.
const LOCAL_FRESH_MS: i64 = 20_000;

#[derive(Clone)]
pub struct MachineStore {
    db: Db,
    base_dir: PathBuf,
    cpu_gate: Arc<dyn CpuGate>,
    readings: Arc<Mutex<Readings>>,
    hostname: String,
}

fn daemon_version(base_dir: &std::path::Path) -> String {
    std::fs::read_to_string(base_dir.join("package.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|p| p["version"].as_str().map(str::to_string))
        .unwrap_or_else(|| "0.0.0".into())
}

/// Insert or refresh the row of the machine called `host`, and answer its id.
pub(crate) fn upsert_local_row(db: &Connection, host: &str, version: &str) -> rusqlite::Result<String> {
    upsert_local_row_as(db, host, version, &random_uuid())
}

/// The same, with the id a new row takes.
pub(crate) fn upsert_local_row_as(db: &Connection, host: &str, version: &str, new_id: &str) -> rusqlite::Result<String> {
    let now = now();
    if let Some(existing) = one(db, "hostname", host)? {
        let id = text(&existing.id).to_string();
        db.execute("UPDATE machines SET daemon_version = ?1, status = 'online', last_heartbeat_at = ?2, last_seen_at = ?2, updated_at = ?2 WHERE id = ?3", params![version, now, id])?;
        return Ok(id);
    }
    let id = new_id.to_string();
    db.execute(
        "INSERT INTO machines (id, name, hostname, arch, platform, daemon_version, status, last_heartbeat_at, last_seen_at, acknowledged_warnings, created_at, updated_at) VALUES (?1, ?2, ?2, ?3, ?4, ?5, 'online', ?6, ?6, NULL, ?6, ?6)",
        params![id, host, host::arch(), host::platform(), version, now],
    )?;
    Ok(id)
}

/// A random version 4 UUID.
pub fn random_uuid() -> String {
    let mut b = [0u8; 16];
    if getrandom::fill(&mut b).is_err() {
        b[..8].copy_from_slice(&js::now_ms().to_le_bytes());
    }
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let hex: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}

fn now() -> String {
    js::iso_time(js::now_ms())
}

impl MachineStore {
    pub fn new(db: Db, base_dir: PathBuf, cpu_gate: Arc<dyn CpuGate>) -> Self {
        Self::with_hostname(db, base_dir, cpu_gate, host::hostname())
    }

    pub fn with_hostname(db: Db, base_dir: PathBuf, cpu_gate: Arc<dyn CpuGate>, hostname: String) -> Self {
        Self { db, base_dir, cpu_gate, readings: Arc::default(), hostname }
    }

    fn readings(&self) -> MutexGuard<'_, Readings> {
        self.readings.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// The row with what its node last reported.
    fn dress(&self, mut m: Machine) -> Machine {
        let id = text(&m.id).to_string();
        let mut r = self.readings();
        m.models = r.models.get(&id).cloned();
        m.runtimes = r.runtimes.get(&id).cloned();
        m.capabilities = r.capabilities.get(&id).cloned();
        let memory = fresh(&mut r.free_memory, &id);
        let cpu = fresh(&mut r.cpu, &id);
        m.free_memory_mb = memory.map(|x| x.0);
        m.free_disk_gb = fresh(&mut r.free_disk, &id).map(|x| x.0);
        m.cpu_busy_percent = cpu.map(|x| x.0);
        m.cpu_closed = cpu.map(|_| r.cpu_closed.get(&id).copied().unwrap_or(true));
        m.resources_at_ms = memory.zip(cpu).map(|(a, b)| a.1.min(b.1));
        m.resource_report = r.declares_report.contains(&id).then_some(true);
        m
    }

    async fn find(&self, column: &'static str, value: String) -> Result<Option<Machine>, StoreError> {
        let found = self.db.read(move |db| one(db, column, &value)).await?;
        Ok(found.map(|m| self.dress(m)))
    }

    /// Runs a change and returns the row it names, if it says the row is there.
    async fn change(&self, change: impl FnOnce(&Connection) -> rusqlite::Result<Option<Machine>> + Send + 'static) -> Result<Option<Machine>, StoreError> {
        let found = self.db.write(change).await?;
        Ok(found.map(|m| self.dress(m)))
    }

    pub async fn get(&self, id: &str) -> Result<Option<Machine>, StoreError> {
        self.find("id", id.to_string()).await
    }

    pub async fn get_by_hostname(&self, host: &str) -> Result<Option<Machine>, StoreError> {
        self.find("hostname", host.to_string()).await
    }

    /// The local row, read only: safe under the primary switch fence.
    pub async fn get_local(&self) -> Result<Option<Machine>, StoreError> {
        self.find("hostname", self.hostname.clone()).await
    }

    pub async fn list(&self) -> Result<Vec<Machine>, StoreError> {
        let rows: Vec<Machine> = self.db.read(|db| db.prepare("SELECT * FROM machines ORDER BY last_heartbeat_at DESC")?.query_map([], from_row)?.collect()).await?;
        Ok(rows.into_iter().map(|m| self.dress(m)).collect())
    }

    /// The local row, inserted or refreshed. Nearly every caller only wants to
    /// know which machine this is, several times a second: a row still fresh is
    /// read and left alone, or each call is a page the replica ships.
    pub async fn upsert_local(&self) -> Result<Machine, StoreError> {
        let (host, version) = (self.hostname.clone(), daemon_version(&self.base_dir));
        if let Some(row) = self.get_local().await? {
            let fresh_since = js::iso_time(js::now_ms() - LOCAL_FRESH_MS);
            if text(&row.status) == "online" && text(&row.daemon_version) == version && text(&row.last_heartbeat_at) > fresh_since.as_str() {
                return Ok(row);
            }
        }
        let row = self
            .change(move |db| {
                let id = upsert_local_row(db, &host, &version)?;
                one(db, "id", &id)
            })
            .await?;
        row.ok_or_else(|| StoreError::Db(DbError::Stopped("upsertLocal: row missing after write".into())))
    }

    /// Marks the other machines with an old heartbeat offline; those that flipped.
    pub async fn mark_stale_offline(&self, stale_ms: i64) -> Result<Vec<Machine>, StoreError> {
        let host = self.hostname.clone();
        let rows: Vec<Machine> = self
            .db
            .write(move |db| {
                let now = now();
                let threshold = js::iso_time(js::now_ms() - stale_ms);
                let local = one(db, "hostname", &host)?.map(|m| text(&m.id).to_string()).unwrap_or_default();
                db.execute("UPDATE machines SET status = 'offline', updated_at = ?1 WHERE last_heartbeat_at < ?2 AND status = 'online' AND id != ?3", params![now, threshold, local])?;
                db.prepare("SELECT * FROM machines WHERE updated_at = ?1 AND status = 'offline' AND id != ?2")?.query_map(params![now, local], from_row)?.collect()
            })
            .await?;
        Ok(rows.into_iter().map(|m| self.dress(m)).collect())
    }

    /// Insert or refresh a paired node, keyed by hostname like the local one.
    pub async fn upsert_node(&self, host: &str, name: &str, base_url: &str, reported_hostname: Option<&str>) -> Result<Machine, StoreError> {
        let (host, name, base_url, local) = (host.to_string(), name.to_string(), base_url.to_string(), self.hostname.clone());
        let reported = reported_hostname.filter(|h| !h.is_empty()).map(str::to_string);
        let row = self
            .change(move |db| {
                let now = now();
                // A machine known before it had an address is reused: never the local row, never one already paired.
                let reusable = match reported {
                    Some(reported) => one(db, "hostname", &reported)?.filter(|m| m.base_url.is_null() && text(&m.hostname) != local),
                    None => None,
                };
                let by_url = db.query_row("SELECT * FROM machines WHERE base_url = ? ORDER BY created_at LIMIT 1", [&base_url], from_row).optional()?;
                let existing = one(db, "hostname", &host)?.or(by_url).or(reusable);
                let id = match existing {
                    Some(existing) => {
                        let id = text(&existing.id).to_string();
                        db.execute("UPDATE machines SET name = ?1, base_url = ?2, status = 'online', last_heartbeat_at = ?3, last_seen_at = ?3, updated_at = ?3 WHERE id = ?4", params![name, base_url, now, id])?;
                        id
                    }
                    None => {
                        let id = random_uuid();
                        db.execute(
                            "INSERT INTO machines (id, name, hostname, arch, platform, daemon_version, status, last_heartbeat_at, last_seen_at, acknowledged_warnings, base_url, created_at, updated_at) VALUES (?1, ?2, ?3, '', '', '0.0.0', 'online', ?4, ?4, NULL, ?5, ?4, ?4)",
                            params![id, name, host, now, base_url],
                        )?;
                        id
                    }
                };
                one(db, "id", &id)
            })
            .await?;
        row.ok_or_else(|| StoreError::Db(DbError::Stopped("upsertNode: row missing after write".into())))
    }

    /// Refused (`None`) when the name is empty, the row is gone or the name is taken.
    pub async fn set_node_hostname(&self, id: &str, host: &str) -> Result<Option<Machine>, StoreError> {
        let (id, host) = (id.to_string(), host.to_string());
        self.change(move |db| {
            if host.is_empty() || one(db, "hostname", &host)?.is_some() {
                return Ok(None);
            }
            let Some(current) = one(db, "id", &id)? else { return Ok(None) };
            let changed = db.execute("UPDATE machines SET hostname = ?, updated_at = ? WHERE id = ? AND hostname = ?", params![host, now(), id, text(&current.hostname)])?;
            if changed == 0 {
                return Ok(None);
            }
            one(db, "id", &id)
        })
        .await
    }

    /// A heartbeat and nothing else.
    pub async fn touch_node(&self, id: &str) -> Result<Option<Machine>, StoreError> {
        let id = id.to_string();
        self.change(move |db| {
            db.execute("UPDATE machines SET status = 'online', last_heartbeat_at = ?1, last_seen_at = ?1, updated_at = ?1 WHERE id = ?2", params![now(), id])?;
            one(db, "id", &id)
        })
        .await
    }

    pub async fn mark_node_offline(&self, id: &str) -> Result<Option<Machine>, StoreError> {
        let id = id.to_string();
        self.change(move |db| {
            if db.execute("UPDATE machines SET status = 'offline', updated_at = ? WHERE id = ? AND status != 'offline'", params![now(), id])? == 0 {
                return Ok(None);
            }
            one(db, "id", &id)
        })
        .await
    }

    pub async fn record_reported(&self, id: &str, input: Reported) -> Result<Option<Machine>, StoreError> {
        if let Some(version) = input.version.filter(|v| !v.is_empty()) {
            let id = id.to_string();
            self.db.write(move |db| db.execute("UPDATE machines SET daemon_version = ? WHERE id = ?", params![version, id])).await?;
        }
        {
            let mut r = self.readings();
            let key = id.to_string();
            let at = js::now_ms();
            if let Some(models) = input.models {
                r.models.insert(key.clone(), models);
            }
            if let Some(runtimes) = input.runtimes {
                r.runtimes.insert(key.clone(), runtimes);
            }
            if let Some(capabilities) = input.capabilities {
                r.capabilities.insert(key.clone(), capabilities);
            }
            match input.free_memory_mb {
                Some(Some(mb)) => drop(r.free_memory.insert(key.clone(), (mb, at))),
                Some(None) => drop(r.free_memory.remove(&key)),
                None => {}
            }
            match input.resource_report {
                Some(true) => drop(r.declares_report.insert(key.clone())),
                Some(false) => drop(r.declares_report.remove(&key)),
                None => {}
            }
            match input.cpu_busy_percent {
                Some(Some(busy)) => {
                    r.cpu.insert(key.clone(), (busy, at));
                    let was = r.cpu_closed.get(&key).copied().unwrap_or(true);
                    let closed = self.cpu_gate.closed(busy, was);
                    r.cpu_closed.insert(key.clone(), closed);
                }
                Some(None) => {
                    r.cpu.remove(&key);
                    r.cpu_closed.remove(&key);
                }
                None => {}
            }
            match input.free_disk_gb {
                Some(Some(gb)) => drop(r.free_disk.insert(key, (gb, at))),
                Some(None) => drop(r.free_disk.remove(&key)),
                None => {}
            }
        }
        self.get(id).await
    }

    /// Kept only when it changed; a database without the column keeps nothing.
    pub async fn record_worktree_report(&self, id: &str, supported: bool, summary: Value) -> Result<(), StoreError> {
        let id = id.to_string();
        let next = js::stringify(&serde_json::json!({ "supported": supported, "summary": summary }));
        let previous = self.stored_report(&id).await?;
        let Some(previous) = previous else { return Ok(()) };
        if previous.as_deref() != Some(next.as_str()) {
            self.db.write(move |db| db.execute("UPDATE machines SET worktree_summary = ? WHERE id = ?", params![next, id])).await?;
        }
        Ok(())
    }

    /// Outer `None`: no such column.
    async fn stored_report(&self, id: &str) -> Result<Option<Option<String>>, StoreError> {
        let id = id.to_string();
        Ok(self
            .db
            .read(move |db| {
                let Ok(mut statement) = db.prepare("SELECT worktree_summary FROM machines WHERE id = ?") else { return Ok(None) };
                Ok(Some(statement.query_row([&id], |r| r.get::<_, Option<String>>(0)).optional()?.flatten()))
            })
            .await?)
    }

    pub async fn worktree_report(&self, id: &str) -> Result<Option<Value>, StoreError> {
        let Some(Some(raw)) = self.stored_report(id).await? else { return Ok(None) };
        let parsed: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
        Ok(parsed["supported"].as_bool().map(|supported| serde_json::json!({ "supported": supported, "summary": parsed["summary"] })))
    }

    async fn count(&self, table: &'static str, id: &str) -> Result<i64, StoreError> {
        let id = id.to_string();
        Ok(self.db.read(move |db| db.query_row(&format!("SELECT COUNT(*) FROM {table} WHERE machine_id = ?"), [&id], |r| r.get(0))).await?)
    }

    pub async fn rename(&self, id: &str, name: &str) -> Result<Option<Machine>, StoreError> {
        let (id, name) = (id.to_string(), name.to_string());
        self.change(move |db| {
            db.execute("UPDATE machines SET name = ?, updated_at = ? WHERE id = ?", params![name, now(), id])?;
            one(db, "id", &id)
        })
        .await
    }

    pub async fn set_slots(&self, id: &str, slots: Option<i64>) -> Result<Option<Machine>, StoreError> {
        let id = id.to_string();
        self.change(move |db| {
            db.execute("UPDATE machines SET slots = ?, updated_at = ? WHERE id = ?", params![slots, now(), id])?;
            one(db, "id", &id)
        })
        .await
    }

    /// The orphaned offload round cleanup: the job folder and the idle minutes.
    pub async fn offload_cleanup(&self, id: &str) -> Result<(Option<String>, Option<i64>), StoreError> {
        let id = id.to_string();
        let row = self
            .db
            .read(move |db| db.query_row("SELECT offload_root, offload_orphan_after_min FROM machines WHERE id = ?", [&id], |r| Ok((r.get(0)?, r.get(1)?))).optional())
            .await?;
        Ok(row.unwrap_or((None, None)))
    }

    pub async fn set_offload_cleanup(&self, id: &str, root: Option<&str>, after_min: Option<i64>) -> Result<Option<Machine>, StoreError> {
        let (id, root) = (id.to_string(), root.map(str::to_string));
        self.change(move |db| {
            db.execute("UPDATE machines SET offload_root = ?, offload_orphan_after_min = ?, updated_at = ? WHERE id = ?", params![root, after_min, now(), id])?;
            one(db, "id", &id)
        })
        .await
    }

    pub async fn set_offload_config(&self, id: &str, json: Option<&str>) -> Result<Option<Machine>, StoreError> {
        let (id, json) = (id.to_string(), json.map(str::to_string));
        self.change(move |db| {
            db.execute("UPDATE machines SET offload_config = ?, updated_at = ? WHERE id = ?", params![json, now(), id])?;
            one(db, "id", &id)
        })
        .await
    }

    pub async fn delete(&self, id: &str) -> Result<bool, StoreError> {
        let topics = self.count("topics", id).await?;
        let tasks = self.count("tasks", id).await?;
        if topics > 0 || tasks > 0 {
            return Err(StoreError::InUse { topics, tasks });
        }
        let id = id.to_string();
        Ok(self.db.write(move |db| db.execute("DELETE FROM machines WHERE id = ?", [&id])).await? > 0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_reading_older_than_three_minutes_is_forgotten() {
        let mut map = HashMap::from([("a".to_string(), (1.0, js::now_ms())), ("b".to_string(), (2.0, js::now_ms() - READING_TTL_MS - 1_000))]);
        assert_eq!(fresh(&mut map, "a").map(|r| r.0), Some(1.0));
        assert_eq!(fresh(&mut map, "b"), None);
        assert!(!map.contains_key("b"));
    }
}
