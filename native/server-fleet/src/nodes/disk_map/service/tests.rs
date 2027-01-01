//! The cases of `disk-map-service.test.ts` that hold the numbers of the screen.

use super::*;
use std::sync::atomic::AtomicI64;
use std::sync::{OnceLock, Weak};

const GB: u64 = 1_000_000_000;

#[derive(Default)]
struct Machine {
    roots: Vec<CatalogRoot>,
    closed: Vec<String>,
    hot: AtomicBool,
    now: AtomicI64,
    used: AtomicI64,
    service: OnceLock<Weak<DiskMapService>>,
    /// The names of the writers were asked with the map locked.
    held: AtomicBool,
}

struct Host(Arc<Machine>);

impl MapHost for Host {
    fn roots(&self) -> Vec<CatalogRoot> {
        self.0.roots.clone()
    }
    fn closed(&self) -> Vec<String> {
        self.0.closed.clone()
    }
    fn skipped(&self) -> Vec<String> {
        Vec::new()
    }
    fn hot(&self) -> bool {
        self.0.hot.load(Ordering::SeqCst)
    }
    fn writer_of(&self, path: &str) -> Value {
        let service = self.0.service.get().and_then(Weak::upgrade).expect("service");
        self.0.held.fetch_or(service.saved.try_lock().is_err(), Ordering::SeqCst);
        json!({ "project": path })
    }
    fn now_ms(&self) -> i64 {
        self.0.now.load(Ordering::SeqCst)
    }
}

struct Disks(Arc<Machine>);

impl Volumes for Disks {
    fn read(&self) -> super::super::volumes::Reading<'_> {
        let used = self.0.used.load(Ordering::SeqCst) as u64;
        Box::pin(async move { vec![Volume { mount: "/".into(), total_bytes: 100 * GB, free_bytes: 100 * GB - used, used_bytes: used, also: Vec::new() }] })
    }
}

type Sizes = Arc<Mutex<IndexMap<String, u64>>>;

/// A round that answers from a table and keeps the plans it was given.
struct Scripted(Sizes, Arc<Mutex<Vec<RoundPlan>>>);

impl RoundRunner for Scripted {
    fn run<'a>(&'a self, plan: RoundPlan, on: &'a mut dyn RoundEvents) -> Running<'a, Result<bool, String>> {
        self.1.lock().expect("plans").push(plan.clone());
        Box::pin(async move {
            for (index, root) in plan.roots.iter().enumerate() {
                if index > 0 && !on.between().await {
                    return Ok(false);
                }
                let bytes = self.0.lock().expect("sizes").get(&root.path).copied();
                on.root(index, bytes.map(|bytes| ScannedNode { name: root.path.clone(), dir: true, bytes, reclaim: bytes, files: 1, ..ScannedNode::default() }));
            }
            Ok(true)
        })
    }
}

struct Fixture {
    service: Arc<DiskMapService>,
    machine: Arc<Machine>,
    sizes: Sizes,
    plans: Arc<Mutex<Vec<RoundPlan>>>,
    dir: PathBuf,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn fixture(name: &str, roots: &[(&str, &str, Option<u64>)], closed: &[&str]) -> Fixture {
    let dir = std::env::temp_dir().join(format!("disk-map-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let machine = Arc::new(Machine {
        roots: roots.iter().map(|r| CatalogRoot::new(r.0, r.1)).collect(),
        closed: closed.iter().map(|c| c.to_string()).collect(),
        now: AtomicI64::new(1_790_000_000_000),
        used: AtomicI64::new(50 * GB as i64),
        ..Machine::default()
    });
    let sizes: Sizes = Arc::new(Mutex::new(roots.iter().filter_map(|r| Some((r.1.to_string(), r.2? * GB))).collect()));
    let plans = Arc::new(Mutex::new(Vec::new()));
    let scanner: Arc<dyn RoundRunner> = Arc::new(Scripted(sizes.clone(), plans.clone()));
    let service = DiskMapService::new(dir.clone(), Box::new(Host(machine.clone())), Some(scanner), Arc::new(Disks(machine.clone())), None);
    machine.service.set(Arc::downgrade(&service)).expect("one service");
    Fixture { service, machine, sizes, plans, dir }
}

#[tokio::test(start_paused = true)]
async fn uses_plus_not_measured_is_the_used_space_and_the_file_is_read_again() {
    let f = fixture("sum", &[("apps", "/lib", Some(10)), ("cache", "/lib/caches", Some(4)), ("files", "/shut", Some(1)), ("ai", "/gone", None)], &["/shut"]);
    f.service.measure().await;
    let map = f.service.state().await;
    let volume = &map["volumes"][0];
    let uses: Vec<(&str, Option<u64>)> = volume["uses"].as_array().expect("uses").iter().map(|u| (u["use"].as_str().expect("use"), u["bytes"].as_u64())).collect();
    assert_eq!(uses, [("apps", Some(10 * GB)), ("cache", Some(4 * GB)), ("files", None), ("ai", None)]);
    assert_eq!(volume["unmeasuredBytes"].as_u64(), Some(36 * GB));
    assert_eq!(volume["overcountBytes"].as_u64(), Some(0));
    assert_eq!((&map["measuring"], map["measuredAt"].is_string()), (&json!(false), true));
    assert_eq!(f.plans.lock().expect("plans")[0].roots[0].exclude, ["/lib/caches"]);
    let again = DiskMapService::new(f.dir.clone(), Box::new(Host(f.machine.clone())), None, Arc::new(Disks(f.machine.clone())), None);
    assert_eq!(again.state().await["volumes"], map["volumes"]);
}

#[tokio::test(start_paused = true)]
async fn what_grew_in_a_day_is_named_and_the_next_round_is_a_day_later() {
    let f = fixture("growth", &[("apps", "/lib", Some(10))], &[]);
    f.service.measure().await;
    assert!(!f.service.due());
    f.machine.now.fetch_add(DAY_MS, Ordering::SeqCst);
    assert!(f.service.due());
    f.sizes.lock().expect("sizes").insert("/lib".into(), 13 * GB);
    f.machine.used.fetch_add(5 * GB as i64, Ordering::SeqCst);
    f.service.measure().await;
    let map = f.service.state().await;
    assert_eq!(map["growth"], json!([{ "path": "/lib", "use": "apps", "bytes": 3 * GB, "sinceHours": 24, "writer": { "project": "/lib" } }]));
    let volume = &map["volumes"][0];
    assert_eq!((volume["grownBytes"].as_u64(), volume["unmeasuredGrownBytes"].as_u64(), volume["sinceHours"].as_u64()), (Some(5 * GB), Some(2 * GB), Some(24)));
    assert!(!f.machine.held.load(Ordering::SeqCst), "the database was asked with the map locked");
}

/// @covers SYSTEM-DISK-11
#[tokio::test(start_paused = true)]
async fn a_hot_computer_slows_a_round_and_a_stopped_one_is_not_a_whole_measure() {
    let f = fixture("stop", &[("apps", "/a", Some(1)), ("apps", "/b", Some(1))], &[]);
    f.machine.hot.store(true, Ordering::SeqCst);
    f.service.measure_behind();
    f.service.measure_behind();
    tokio::time::sleep(Duration::from_secs(20)).await;
    let waiting = f.service.state().await;
    assert_eq!((&waiting["measuring"], &waiting["paused"]), (&json!(true), &json!(true)));
    assert_eq!(waiting["progress"], json!({ "read": 0, "total": 2 }));
    f.service.stop();
    tokio::time::sleep(Duration::from_secs(1)).await;
    let ended = f.service.state().await;
    assert_eq!((&ended["measuring"], &ended["paused"], &ended["measuredAt"]), (&json!(false), &json!(false), &Value::Null));
    assert_eq!(ended.get("progress"), None);
    assert!(f.plans.lock().expect("plans").is_empty());
    assert!(!f.service.due());
    // Hot from the first piece to the last, and it still ends.
    f.service.measure().await;
    assert!(f.service.state().await["measuredAt"].is_string());
}

#[tokio::test(start_paused = true)]
async fn a_round_cut_by_a_restart_goes_on_from_where_it_was() {
    let f = fixture("cut", &[("apps", "/a", Some(1)), ("apps", "/b", Some(1))], &[]);
    let began = f.machine.now.load(Ordering::SeqCst);
    f.machine.hot.store(true, Ordering::SeqCst);
    f.service.measure_behind();
    // Past the first folder, before the second.
    tokio::time::sleep(Duration::from_secs(45)).await;
    f.service.save();
    // The file as a server that ends now leaves it.
    let cut = std::fs::read(f.dir.join("disk-map.json")).expect("saved");
    f.service.stop();
    tokio::time::sleep(Duration::from_secs(1)).await;
    let again = || {
        let scanner: Arc<dyn RoundRunner> = Arc::new(Scripted(f.sizes.clone(), f.plans.clone()));
        DiskMapService::new(f.dir.clone(), Box::new(Host(f.machine.clone())), Some(scanner), Arc::new(Disks(f.machine.clone())), None)
    };
    assert!(!again().due(), "a round the person stopped waits for tomorrow");

    std::fs::write(f.dir.join("disk-map.json"), &cut).expect("written");
    f.machine.now.fetch_add(3 * HOUR_MS, Ordering::SeqCst);
    let resumed = again();
    assert!(resumed.due(), "also on a hot computer");
    resumed.measure().await;
    let since = |n: usize| f.plans.lock().expect("plans")[n].since;
    assert_eq!((since(0), since(1)), (None, Some(began as u64)));
    let folders = resumed.lock().roots.values().map(|r| r.folder.measured_at.clone()).collect::<Vec<_>>();
    assert_eq!(folders, [iso_time(began), iso_time(began + 3 * HOUR_MS)]);
    let whole = || resumed.lock().measured_at.clone();
    assert_eq!(whole(), Some(iso_time(began)), "as old as its oldest reading");
    resumed.measure().await;
    assert_eq!(whole(), Some(iso_time(began + 3 * HOUR_MS)));
    assert_eq!(since(2), None);

    std::fs::write(f.dir.join("disk-map.json"), cut).expect("written");
    f.machine.now.fetch_add(DAY_MS, Ordering::SeqCst);
    let late = again();
    assert!(!late.due(), "too old to go on from, a new round waits for a cool computer");
    f.machine.hot.store(false, Ordering::SeqCst);
    assert!(late.due());
    late.measure().await;
    assert_eq!(since(3), None);
}
