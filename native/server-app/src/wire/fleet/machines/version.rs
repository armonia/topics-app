//! `GET /api/version` (`routes/status.ts`, `lib/node-version-report.ts`): what a
//! node answers its primary on every heartbeat.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

use axum::extract::Extension;
use axum::http::{header, HeaderValue, Method};
use axum::response::Response;
use serde_json::{json, Map, Value};
use topics_server_core::Db;
use topics_server_fleet::machine::{cpu::machine_cpu_pct, host};
use topics_server_prompt::memory_gate::{parse_vm_stat, read_linux_available_mb};

use super::ports::worktree_root;
use super::routes::{not_found, ok, St};
use super::services::server_version;

/// The sampler compares readings at least one second apart.
const CPU_WINDOW: Duration = Duration::from_millis(1050);

pub async fn version(Extension(m): St, method: Method) -> Response {
    if method != Method::GET {
        return not_found();
    }
    let cpu = match machine_cpu_pct(None) {
        Some(pct) => Some(pct),
        None => {
            tokio::time::sleep(CPU_WINDOW).await;
            machine_cpu_pct(None)
        }
    };
    let (db, root) = (m.db.clone(), m.root.clone());
    let read = tokio::task::spawn_blocking(move || (free_memory_mb(), free_disk_gb(&db), server_version(&root))).await;
    let Ok((memory, disk, version)) = read else { return super::routes::internal("version report task failed") };
    let mut report = Map::new();
    report.insert("version".into(), json!(version));
    report.insert("worktreeStandard".into(), json!(1));
    report.insert("hostname".into(), json!(host::hostname()));
    if let Some(memory) = memory {
        report.insert("freeMemoryMb".into(), json!(memory as i64));
    }
    if let Some(disk) = disk {
        report.insert("freeDiskGb".into(), json!((disk * 10.0).round() / 10.0));
    }
    if let Some(cpu) = cpu {
        report.insert("cpuBusyPercent".into(), json!(cpu as i64));
    }
    report.insert("resourceReport".into(), json!(1));
    let mut response = ok(Value::Object(report));
    response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// `None` where the system gives no reliable figure: the primary then keeps the
/// declared seats.
fn free_memory_mb() -> Option<f64> {
    if cfg!(target_os = "linux") {
        return read_linux_available_mb(&|path| std::fs::read_to_string(path).ok());
    }
    if cfg!(target_os = "macos") {
        let out = std::process::Command::new("vm_stat").output().ok().filter(|o| o.status.success())?;
        return parse_vm_stat(&String::from_utf8_lossy(&out.stdout));
    }
    // Windows: the physical memory the kernel calls available.
    host::memory_bytes().map(|(_, available)| (available / 1_048_576.0).round()).filter(|mb| *mb > 0.0)
}

/// The fullest volume among the worktree roots (`worktreeDiskRoots`): the current
/// one, and the past ones the worktree rows still name.
fn free_disk_gb(db: &Db) -> Option<f64> {
    let mut roots = BTreeSet::from([worktree_root(db)]);
    let past = db.read_blocking(|c| {
        let slugs: BTreeSet<String> = c.prepare("SELECT slug FROM projects")?.query_map([], |r| r.get(0))?.collect::<Result<_, _>>()?;
        let paths: Vec<String> = c.prepare("SELECT abs_path FROM worktrees")?.query_map([], |r| r.get(0))?.collect::<Result<_, _>>()?;
        Ok(paths.iter().filter_map(|path| past_root(Path::new(path), &slugs)).collect::<Vec<_>>())
    });
    // A database that cannot list: the current root alone.
    roots.extend(past.unwrap_or_default());
    roots.iter().filter_map(|root| host::volume(root).map(|v| v.0)).min_by(|a, b| a.total_cmp(b))
}

/// `<root>/<project slug>/<worktree>`, with the sentinel file in the root.
fn past_root(path: &Path, slugs: &BTreeSet<String>) -> Option<PathBuf> {
    let parent = path.parent()?;
    if !slugs.contains(parent.file_name()?.to_str()?) {
        return None;
    }
    let root = parent.parent()?;
    std::fs::symlink_metadata(root.join(".topics-worktree-root")).is_ok_and(|m| m.is_file()).then(|| root.to_path_buf())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @covers MACHINE-34
    #[test]
    fn this_computer_says_its_free_memory() {
        assert!(free_memory_mb().is_some_and(|mb| mb > 1.0), "{:?}", free_memory_mb());
    }

    #[test]
    fn a_past_root_needs_a_known_project_and_its_sentinel() {
        let root = std::env::temp_dir().join(format!("fleet-past-root-{}", std::process::id()));
        std::fs::create_dir_all(root.join("alpha")).expect("temp dir");
        let slugs = BTreeSet::from(["alpha".to_string()]);
        let path = root.join("alpha/card");
        assert_eq!(past_root(&path, &slugs), None, "no sentinel");
        std::fs::write(root.join(".topics-worktree-root"), "{}").expect("sentinel");
        assert_eq!(past_root(&path, &slugs), Some(root.clone()));
        assert_eq!(past_root(&root.join("beta/card"), &slugs), None);
        let _ = std::fs::remove_dir_all(&root);
    }
}
