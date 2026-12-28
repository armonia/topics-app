//! THE MAP OF EACH DISK OF THIS MACHINE (`services/disk-map-service.ts`): which
//! use takes its space, down to the folder, what grew and who wrote it.
//!
//! A round weighs the folders of the catalog one after the other, so shared data
//! is counted once across them. Each result is shown as soon as it is read and
//! saved within half a minute, and `state()` never waits for a folder. What no
//! folder explains is `unmeasuredBytes`. Measuring removes nothing.
//!
//! A round starts by itself at most once a day, slows down while the computer is
//! hot and can be stopped between two slices. One cut by a restart goes on from where it was. Where the system says what changed
//! (FSEvents, Windows), a round reads only those folders, and a whole round is
//! taken again now and then.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::catalog::{is_within, CatalogRoot};
use super::round::{PlanRoot, RoundEvents, RoundPlan, RoundRunner, Running, ScannedNode};
use super::volumes::{Volume, Volumes};
use crate::nodes::jsval::{iso_time, parse_time};

/// How long a round rests between two slices of its walk, and between two slices on a hot computer.
/// Slower and never still: some computers are hot all day, and a round that waited for a cool
/// one never ended there. The walk already runs behind the rest of the computer.
const BREATH: Duration = Duration::from_millis(500);
const HOT_WAIT: Duration = Duration::from_secs(30);
/// How long `state()` waits for a fresh reading of the disks before it answers with the last one.
const DISKS_WAIT: Duration = Duration::from_millis(100);
const HOUR_MS: i64 = 60 * 60 * 1000;
const DAY_MS: i64 = 24 * HOUR_MS;
/// Events say which folders changed, not all they changed elsewhere (a clone, a second hard link).
const WHOLE_EVERY_MS: i64 = 7 * DAY_MS;
/// Readings closer than this replace each other, so a day of history stays small.
const SAMPLE_EVERY_MS: i64 = 3 * HOUR_MS;
const TICK: Duration = Duration::from_secs(2 * 60);
/// A round writes what it has read at most this often: the whole map is rewritten each time.
const SAVE_EVERY_MS: i64 = 30_000;
/// Levels of folders kept under each root, and how many per folder.
const DEPTH: usize = 2;
const TOP: usize = 20;
/// Smaller changes are the everyday noise of a disk.
const GROWTH_FLOOR_BYTES: i64 = 100_000_000;
const GROWTH_SHOWN: usize = 15;

/// What only the running app knows.
pub trait MapHost: Send + Sync {
    /// The folders to weigh, asked again at every round.
    fn roots(&self) -> Vec<CatalogRoot>;
    /// What no walk may enter.
    fn closed(&self) -> Vec<String>;
    /// What no walk enters and nothing reports.
    fn skipped(&self) -> Vec<String>;
    /// True while the computer is too hot for a round.
    fn hot(&self) -> bool;
    /// `{ project?, card?, chat? }` of who works under `path`, or null.
    fn writer_of(&self, path: &str) -> Value;
    fn now_ms(&self) -> i64;
}

/// The changes under the folders of a round, kept between two rounds.
pub trait Watching: Send {
    fn follow(&mut self, roots: &[String]) -> usize;
    fn covers(&self, path: &str) -> bool;
    fn take(&mut self, file: &Path);
    fn done(&mut self);
}

impl Watching for topics_disk::Watch {
    fn follow(&mut self, roots: &[String]) -> usize {
        topics_disk::Watch::follow(self, &roots.iter().map(PathBuf::from).collect::<Vec<_>>())
    }
    fn covers(&self, path: &str) -> bool {
        topics_disk::Watch::covers(self, Path::new(path))
    }
    fn take(&mut self, file: &Path) {
        // Marks that were not written read back as "everything".
        if let Err(error) = topics_disk::Watch::take(self).save(file) {
            eprintln!("[disk-map] changes not written: {error}");
            let _ = std::fs::remove_file(file);
        }
    }
    fn done(&mut self) {
        topics_disk::Watch::done(self);
    }
}

pub type NewWatch = Box<dyn Fn() -> Box<dyn Watching> + Send + Sync>;

/// The watcher once a round needed one, and when the last whole round was taken.
type Watched = (Option<Box<dyn Watching>>, Option<i64>);

/// Not on Linux, where each folder takes one of the system's few watches.
pub fn system_watch() -> Option<NewWatch> {
    (!cfg!(target_os = "linux")).then(|| Box::new(|| Box::new(topics_disk::Watch::default()) as Box<dyn Watching>) as NewWatch)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Rest {
    count: u64,
    bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Folder {
    path: String,
    name: String,
    /// `None`: could not be read. Never zero for that.
    bytes: Option<u64>,
    reclaim_bytes: Option<u64>,
    unreadable: u64,
    measured_at: String,
    children: Vec<Folder>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    rest: Option<Rest>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SavedRoot {
    #[serde(rename = "use")]
    usage: String,
    folder: Folder,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
struct Sample {
    at: i64,
    bytes: u64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
struct VolumeSample {
    at: i64,
    used: u64,
    sum: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Saved {
    roots: IndexMap<String, SavedRoot>,
    folders: IndexMap<String, Vec<Sample>>,
    volumes: IndexMap<String, Vec<VolumeSample>>,
    growth: Vec<Value>,
    /// The last reading of the disks: what `state()` answers with when a new one is slow.
    disks: Vec<Volume>,
    /// When the last round began, by itself or asked: the next one is a day later.
    started_at: Option<String>,
    /// True on disk while a round runs: still true at start-up, a restart cut it.
    under_way: bool,
    measured_at: Option<String>,
    /// When the round a restart cut began: the next one goes on from there.
    #[serde(skip)]
    cut: Option<String>,
}

fn join(folder: &str, name: &str) -> String {
    Path::new(folder).join(name).to_string_lossy().into_owned()
}

fn to_folder(path: String, node: &ScannedNode, measured_at: &str) -> Folder {
    // Refused and nothing seen: a protected folder reads as empty. That is not zero.
    let blind = node.unreadable > 0 && node.files == 0;
    Folder {
        name: node.name.clone(),
        bytes: (!blind).then_some(node.bytes),
        reclaim_bytes: (!blind).then_some(node.reclaim),
        unreadable: node.unreadable,
        measured_at: measured_at.into(),
        children: node.children.iter().filter(|c| c.bytes > 0 || c.unreadable > 0).map(|c| to_folder(join(&path, &c.name), c, measured_at)).collect(),
        rest: (node.rest_bytes > 0).then_some(Rest { count: node.rest_count, bytes: node.rest_bytes }),
        path,
    }
}

/// Every folder of a tree, parents before children.
fn walk<'a>(folder: &'a Folder, visit: &mut impl FnMut(&'a Folder)) {
    visit(folder);
    for child in &folder.children {
        walk(child, visit);
    }
}

/// The reading to compare with: the newest one a day old or more, else the oldest there is.
fn baseline<T>(samples: &[T], now: i64, at: impl Fn(&T) -> i64) -> Option<&T> {
    if samples.len() < 2 {
        return None;
    }
    samples.iter().rfind(|s| at(s) <= now - DAY_MS).or_else(|| samples.first())
}

/// The last day of readings, and the one just before it to compare with; the newest is always `next`.
fn record<T: Clone>(before: &[T], next: T, at: impl Fn(&T) -> i64) -> Vec<T> {
    let now = at(&next);
    let close = before.len() >= 2 && now - at(&before[before.len() - 2]) < SAMPLE_EVERY_MS;
    let mut samples = before[..before.len() - usize::from(close)].to_vec();
    samples.push(next);
    let first = samples.iter().rposition(|s| at(s) <= now - DAY_MS).unwrap_or(0);
    samples.split_off(first)
}

fn born_after(path: &str, at: i64) -> bool {
    let born = std::fs::metadata(path).and_then(|m| m.created()).ok();
    born.and_then(|b| b.duration_since(std::time::UNIX_EPOCH).ok()).is_some_and(|b| b.as_millis() as i64 > at)
}

impl Saved {
    /// The disk of a path: the one with the longest of its mounts that contains it.
    fn mount_of(&self, path: &str) -> Option<&str> {
        self.disks
            .iter()
            .flat_map(|d| std::iter::once(&d.mount).chain(&d.also).map(move |at| (at, &d.mount)))
            .filter(|(at, _)| is_within(at, path))
            .max_by_key(|(at, _)| at.len())
            .map(|(_, disk)| disk.as_str())
    }

    /// The roots measured on each disk, added up.
    fn sum_of(&self, mount: &str) -> u64 {
        self.roots.iter().filter(|(path, _)| self.mount_of(path) == Some(mount)).map(|(_, r)| r.folder.bytes.unwrap_or(0)).sum()
    }

    /// The sizes of a finished round join the history, and say what grew.
    fn add_round(&mut self, at: i64, host: &dyn MapHost) {
        let mut folders = IndexMap::new();
        for root in self.roots.values() {
            walk(&root.folder, &mut |f| {
                if let Some(bytes) = f.bytes {
                    let before = self.folders.get(&f.path).map_or(&[][..], Vec::as_slice);
                    folders.insert(f.path.clone(), record(before, Sample { at, bytes }, |s| s.at));
                }
            });
        }
        self.folders = folders;
        for disk in self.disks.clone() {
            let sum = self.sum_of(&disk.mount);
            let before = self.volumes.get(&disk.mount).map_or(&[][..], Vec::as_slice);
            let next = record(before, VolumeSample { at, used: disk.used_bytes, sum }, |s| s.at);
            self.volumes.insert(disk.mount, next);
        }
        self.growth = self.growth(at, host);
    }

    /// The folders that grew, the deepest first: a parent is listed only for the
    /// growth its listed children do not explain.
    fn growth(&self, now: i64, host: &dyn MapHost) -> Vec<Value> {
        let mut found: Vec<(&Folder, &str, i64, i64)> = Vec::new();
        for root in self.roots.values() {
            walk(&root.folder, &mut |folder| {
                let (Some(bytes), Some(samples)) = (folder.bytes, self.folders.get(&folder.path).filter(|s| !s.is_empty())) else { return };
                let base = match baseline(samples, now, |s| s.at) {
                    Some(base) => *base,
                    None => {
                        // Seen once: it grew from nothing only when the folder itself is newer than the reading to compare with.
                        let older = self.folders.get(&root.folder.path).and_then(|s| baseline(s, now, |s| s.at));
                        let Some(older) = older.filter(|o| born_after(&folder.path, o.at)) else { return };
                        Sample { at: older.at, bytes: 0 }
                    }
                };
                found.push((folder, &root.usage, bytes as i64 - base.bytes as i64, now - base.at));
            });
        }
        found.sort_by_key(|f| std::cmp::Reverse(f.0.path.len()));
        let mut listed: Vec<(&str, i64, Value)> = Vec::new();
        for (folder, usage, delta, since) in found {
            let under = format!("{}{}", folder.path, std::path::MAIN_SEPARATOR);
            let explained: i64 = listed.iter().filter(|l| l.0.starts_with(&under)).map(|l| l.1).sum();
            let bytes = delta - explained;
            if bytes < GROWTH_FLOOR_BYTES {
                continue;
            }
            let line = json!({ "path": folder.path, "use": usage, "bytes": bytes, "sinceHours": (since + HOUR_MS / 2) / HOUR_MS, "writer": host.writer_of(&folder.path) });
            listed.push((&folder.path, bytes, line));
        }
        listed.sort_by_key(|l| std::cmp::Reverse(l.1));
        listed.into_iter().take(GROWTH_SHOWN).map(|l| l.2).collect()
    }

    fn view(&self, now: i64) -> Vec<Value> {
        self.disks
            .iter()
            .map(|disk| {
                let mut uses: IndexMap<&str, Vec<&Folder>> = IndexMap::new();
                for (path, root) in &self.roots {
                    if self.mount_of(path) == Some(&disk.mount) {
                        uses.entry(&root.usage).or_default().push(&root.folder);
                    }
                }
                let mut uses: Vec<(Option<u64>, Value)> = uses
                    .into_iter()
                    .map(|(usage, mut folders)| {
                        // Nothing read is not zero.
                        let bytes = (!folders.iter().all(|f| f.bytes.is_none())).then(|| folders.iter().filter_map(|f| f.bytes).sum::<u64>());
                        let partial = folders.iter().any(|f| f.bytes.is_none() || f.unreadable > 0);
                        folders.sort_by_key(|f| std::cmp::Reverse(f.bytes));
                        (bytes, json!({ "use": usage, "bytes": bytes, "partial": partial, "folders": folders }))
                    })
                    .collect();
                uses.sort_by_key(|u| std::cmp::Reverse(u.0));
                let sum = self.sum_of(&disk.mount);
                let samples = self.volumes.get(&disk.mount).map_or(&[][..], Vec::as_slice);
                let change = samples.last().zip(baseline(samples, now, |s| s.at));
                json!({
                    "mount": disk.mount, "totalBytes": disk.total_bytes, "freeBytes": disk.free_bytes, "usedBytes": disk.used_bytes,
                    "uses": uses.into_iter().map(|u| u.1).collect::<Vec<_>>(),
                    "unmeasuredBytes": disk.used_bytes.saturating_sub(sum),
                    "overcountBytes": sum.saturating_sub(disk.used_bytes),
                    "grownBytes": change.map(|(last, base)| last.used as i64 - base.used as i64),
                    "unmeasuredGrownBytes": change.map(|(last, base)| (last.used as i64 - last.sum as i64) - (base.used as i64 - base.sum as i64)),
                    "sinceHours": change.map(|(last, base)| (last.at - base.at + HOUR_MS / 2) / HOUR_MS),
                })
            })
            .collect()
    }
}

pub struct DiskMapService {
    data_dir: PathBuf,
    host: Arc<dyn MapHost>,
    /// `None`: no scanner on this machine.
    scanner: Option<Arc<dyn RoundRunner>>,
    volumes: Arc<dyn Volumes>,
    new_watch: Option<NewWatch>,
    saved: Mutex<Saved>,
    saved_at: Mutex<i64>,
    busy: AtomicBool,
    paused: AtomicBool,
    /// Only while measuring: folders of the round read so far, and all it weighs.
    progress: Mutex<Option<(usize, usize)>>,
    stopping: tokio::sync::watch::Sender<bool>,
    /// Never two readings of the disks at once.
    reading: tokio::sync::Mutex<()>,
    // Changes are only seen while the server runs: after a restart the first round is a whole one.
    watch: Mutex<Watched>,
}

/// A stopped or failed round keeps what it had read, and frees the service.
struct Ending<'a>(&'a DiskMapService);

impl Drop for Ending<'_> {
    fn drop(&mut self) {
        self.0.save();
        self.0.busy.store(false, Ordering::SeqCst);
        self.0.paused.store(false, Ordering::SeqCst);
        *self.0.progress() = None;
    }
}

struct Recording<'a> {
    service: &'a DiskMapService,
    open: &'a [CatalogRoot],
    since: Option<&'a str>,
}

impl RoundEvents for Recording<'_> {
    fn root(&mut self, index: usize, node: Option<ScannedNode>) {
        if let Some(root) = self.open.get(index) {
            self.service.note(root, node, self.since);
        }
    }

    fn between(&mut self) -> Running<'_, bool> {
        Box::pin(self.service.go_on())
    }
}

impl DiskMapService {
    pub fn new(data_dir: PathBuf, host: Box<dyn MapHost>, scanner: Option<Arc<dyn RoundRunner>>, volumes: Arc<dyn Volumes>, new_watch: Option<NewWatch>) -> Arc<Self> {
        // First run, or an unreadable file: everything is measured again.
        let mut saved: Saved = std::fs::read(data_dir.join("disk-map.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        // A server that restarts every few hours would otherwise never see a whole round.
        // What was read more than a day ago is read again.
        if std::mem::take(&mut saved.under_way) {
            let recent = |at: &String| parse_time(at).is_some_and(|at| host.now_ms() - at < DAY_MS);
            saved.cut = saved.started_at.take().filter(recent);
        }
        Arc::new(Self {
            data_dir,
            host: Arc::from(host),
            scanner,
            volumes,
            new_watch,
            saved: Mutex::new(saved),
            saved_at: Mutex::new(0),
            busy: AtomicBool::new(false),
            paused: AtomicBool::new(false),
            progress: Mutex::new(None),
            stopping: tokio::sync::watch::Sender::new(false),
            reading: tokio::sync::Mutex::new(()),
            watch: Mutex::new((None, None)),
        })
    }

    fn lock(&self) -> MutexGuard<'_, Saved> {
        self.saved.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn progress(&self) -> MutexGuard<'_, Option<(usize, usize)>> {
        self.progress.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn save(&self) {
        *self.saved_at.lock().unwrap_or_else(|p| p.into_inner()) = self.host.now_ms();
        let file = self.data_dir.join("disk-map.json");
        let tmp = self.data_dir.join("disk-map.json.tmp");
        // Written as it is serialized: the whole text is megabytes.
        let write = || -> std::io::Result<()> {
            std::fs::create_dir_all(&self.data_dir)?;
            let mut out = std::io::BufWriter::with_capacity(64 * 1024, std::fs::File::create(&tmp)?);
            serde_json::to_writer(&mut out, &*self.lock())?;
            out.flush()?;
            std::fs::rename(&tmp, &file)
        };
        if let Err(error) = write() {
            eprintln!("[disk-map] state not saved: {error}");
        }
    }

    async fn read_disks(&self) {
        let _one = self.reading.lock().await;
        let disks = self.volumes.read().await;
        self.lock().disks = disks;
    }

    /// One root of the round under way. `since`: when the cut round it goes on from began.
    fn note(&self, root: &CatalogRoot, node: Option<ScannedNode>, since: Option<&str>) {
        // Read before the cut: it keeps the time of that reading.
        let before = since.filter(|_| node.is_some()).and_then(|since| self.lock().roots.get(&root.path).map(|r| r.folder.measured_at.clone()).filter(|at| at.as_str() >= since));
        let measured_at = before.unwrap_or_else(|| iso_time(self.host.now_ms()));
        let folder = match node {
            Some(node) => Folder { name: root.path.clone(), ..to_folder(root.path.clone(), &node, &measured_at) },
            None => Folder { path: root.path.clone(), name: root.path.clone(), bytes: None, reclaim_bytes: None, unreadable: 1, measured_at, children: Vec::new(), rest: None },
        };
        self.lock().roots.insert(root.path.clone(), SavedRoot { usage: root.usage.clone(), folder });
        if let Some((read, _)) = self.progress().as_mut() {
            *read += 1;
        }
        let due = self.host.now_ms() - *self.saved_at.lock().unwrap_or_else(|p| p.into_inner()) >= SAVE_EVERY_MS;
        if due {
            self.save();
        }
    }

    /// Between two pieces of a round: a longer rest while the computer is hot. False when the round was stopped.
    async fn go_on(&self) -> bool {
        let mut stopped = self.stopping.subscribe();
        for wait in [BREATH, HOT_WAIT] {
            if wait == HOT_WAIT {
                if !self.host.hot() {
                    break;
                }
                self.paused.store(true, Ordering::SeqCst);
            }
            tokio::select! {
                () = tokio::time::sleep(wait) => {}
                _ = stopped.wait_for(|s| *s) => break,
            }
        }
        self.paused.store(false, Ordering::SeqCst);
        let go = !*stopped.borrow();
        go
    }

    /// Takes the service for a round: false with no scanner, or one already under way.
    fn begin(&self) -> bool {
        if self.scanner.is_none() || self.busy.swap(true, Ordering::SeqCst) {
            return false;
        }
        self.stopping.send_replace(false);
        {
            let mut saved = self.lock();
            saved.started_at = saved.cut.clone().or_else(|| Some(iso_time(self.host.now_ms())));
            saved.under_way = true;
        }
        self.save();
        true
    }

    /// Every folder, one at a time. Asked again while it runs, it does not start twice.
    pub async fn measure(&self) {
        if self.begin() {
            self.round().await;
        }
    }

    /// The same behind the caller: the state already says it is measuring.
    pub fn measure_behind(self: &Arc<Self>) {
        if self.begin() {
            let me = self.clone();
            tokio::spawn(async move { me.round().await });
        }
    }

    async fn round(&self) {
        let _ending = Ending(self);
        self.read_all().await;
        // Not in `Ending`: a server that shuts down drops the round, and that one is still owed.
        self.lock().under_way = false;
    }

    async fn read_all(&self) {
        let Some(scanner) = self.scanner.clone() else { return };
        let since = self.lock().cut.take();
        self.read_disks().await;
        let roots = self.host.roots();
        // A folder that left the catalog must stop counting before its space is charged elsewhere.
        self.lock().roots.retain(|path, _| roots.iter().any(|r| r.path == *path));
        let closed = self.host.closed();
        let is_shut = |path: &str| closed.iter().any(|c| !c.starts_with('*') && is_within(c, path));
        let skipped = self.host.skipped();
        let open: Vec<CatalogRoot> = roots.iter().filter(|r| !is_shut(&r.path)).cloned().collect();
        *self.progress() = Some((0, roots.len()));
        let marks = self.data_dir.join("disk-round").join("marks");
        // Watched before anything is read, so what changes meanwhile is in the next round.
        let (whole, watching, plan_roots) = {
            let mut held = self.watch.lock().unwrap_or_else(|p| p.into_inner());
            if held.0.is_none() {
                held.0 = self.new_watch.as_ref().map(|new| new());
            }
            let paths: Vec<String> = open.iter().map(|r| r.path.clone()).collect();
            let watched = held.0.as_mut().map_or(0, |w| w.follow(&paths));
            let whole = watched == 0 || held.1.is_none_or(|at| self.host.now_ms() - at >= WHOLE_EVERY_MS);
            if let Some(watch) = held.0.as_mut() {
                watch.take(&marks);
            }
            let plan_roots: Vec<PlanRoot> = open
                .iter()
                .map(|root| PlanRoot {
                    path: root.path.clone(),
                    exclude: roots.iter().map(|r| &r.path).chain(&skipped).filter(|p| **p != root.path && is_within(&root.path, p)).cloned().collect(),
                    reuse: !whole && held.0.as_ref().is_some_and(|w| w.covers(&root.path)),
                })
                .collect();
            (whole, held.0.is_some(), plan_roots)
        };
        for root in roots.iter().filter(|r| is_shut(&r.path)) {
            self.note(root, None, None);
        }
        // A stopped round keeps what it saved, and is not a whole measure.
        if !self.go_on().await {
            return;
        }
        let plan = RoundPlan { roots: plan_roots, closed, depth: DEPTH, top: TOP, state: Some(self.data_dir.join("disk-round")), marks: (watching && since.is_none()).then_some(marks), since: since.as_deref().and_then(parse_time).map(|ms| ms as u64) };
        match scanner.run(plan, &mut Recording { service: self, open: &open, since: since.as_deref() }).await {
            Ok(true) => {}
            Ok(false) => return,
            Err(error) => return eprintln!("[disk-map] round failed: {error}"),
        }
        {
            let mut held = self.watch.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(watch) = held.0.as_mut() {
                watch.done();
            }
            // What changed before this server was watching is not known: the next one reads everything.
            if whole && since.is_none() {
                held.1 = Some(self.host.now_ms());
            }
        }
        let at = self.host.now_ms();
        {
            let mut saved = self.lock();
            // Taken up again after a restart, a measure is as old as what it had read before.
            let oldest = since.as_ref().and_then(|_| saved.roots.values().map(|r| r.folder.measured_at.clone()).min());
            saved.measured_at = oldest.or_else(|| Some(iso_time(at)));
        }
        self.remember(at).await;
    }

    /// What one finished round adds to the history.
    async fn remember(&self, at: i64) {
        self.read_disks().await;
        // On a copy, and where waiting stops nobody: who works in a folder is asked to the
        // database, and `state()` needs the lock.
        let mut saved = self.lock().clone();
        let host = self.host.clone();
        let done = tokio::task::spawn_blocking(move || {
            saved.add_round(at, host.as_ref());
            saved
        });
        match done.await {
            Ok(next) => {
                let mut saved = self.lock();
                (saved.folders, saved.volumes, saved.growth) = (next.folders, next.volumes, next.growth);
            }
            Err(error) => eprintln!("[disk-map] history not updated: {error}"),
        }
    }

    /// Ends the round under way at the next piece.
    pub fn stop(&self) {
        if self.busy.load(Ordering::SeqCst) {
            self.stopping.send_replace(true);
        }
    }

    /// The `DiskMap` of `shared/disk-map.ts`.
    pub async fn state(self: &Arc<Self>) -> Value {
        if self.lock().disks.is_empty() {
            self.read_disks().await;
        } else if self.reading.try_lock().is_ok() {
            let me = self.clone();
            let _ = tokio::time::timeout(DISKS_WAIT, tokio::spawn(async move { me.read_disks().await })).await;
        }
        let progress = *self.progress();
        let saved = self.lock();
        let mut map = json!({
            "scanner": self.scanner.is_some(),
            "measuring": self.busy.load(Ordering::SeqCst),
            "paused": self.paused.load(Ordering::SeqCst),
            "measuredAt": saved.measured_at,
            "volumes": saved.view(self.host.now_ms()),
            "growth": saved.growth,
        });
        if let Some((read, total)) = progress {
            map["progress"] = json!({ "read": read, "total": total });
        }
        map
    }

    /// A round by itself: a day after the last one began, and never on a hot computer.
    /// One that was cut goes on at once: it slows down by itself.
    pub fn due(&self) -> bool {
        if self.busy.load(Ordering::SeqCst) {
            return false;
        }
        let hot = self.host.hot();
        let saved = self.lock();
        if hot || saved.cut.is_some() {
            return saved.cut.is_some();
        }
        match saved.started_at.as_ref().or(saved.measured_at.as_ref()) {
            Some(last) => parse_time(last).is_some_and(|at| self.host.now_ms() - at >= DAY_MS),
            None => true,
        }
    }

    /// Every machine measures itself, a node too: measuring removes nothing.
    pub fn start(self: Arc<Self>) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            let mut beat = tokio::time::interval(TICK);
            beat.tick().await;
            loop {
                beat.tick().await;
                if self.due() {
                    self.measure().await;
                }
            }
        })
    }
}

#[cfg(test)]
mod tests;
