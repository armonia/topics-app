//! The disk scanner of `native/disk`, off the event loop and at the lowest priority.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use napi::bindgen_prelude::AsyncTask;
use napi::Task;
use napi_derive::napi;

#[napi(object)]
pub struct DiskNode {
    pub name: String,
    pub dir: bool,
    /// Bytes are doubles: a disk is far below 2^53.
    pub bytes: f64,
    pub reclaim: f64,
    pub files: f64,
    pub unreadable: f64,
    pub children: Vec<DiskNode>,
    pub rest_count: f64,
    pub rest_bytes: f64,
}

fn wire(node: topics_disk::Node) -> DiskNode {
    DiskNode {
        name: node.name,
        dir: node.dir,
        bytes: node.bytes as f64,
        reclaim: node.reclaim as f64,
        files: node.files as f64,
        unreadable: node.unreadable as f64,
        children: node.children.into_iter().map(wire).collect(),
        rest_count: node.rest_count as f64,
        rest_bytes: node.rest_bytes as f64,
    }
}

#[napi(object)]
pub struct DiskRound {
    pub listed: f64,
    pub reused: f64,
}

/// What a round keeps on disk for the next one, and what it may take from an earlier one.
#[napi(object)]
pub struct DiskKeep {
    pub dir: String,
    pub changes: String,
    pub watched: Vec<String>,
}

/// One round of measures: what an earlier folder counted is not counted again by a later one.
/// Meant for a process that ends with the round: see `DiskWatch` for what stays.
#[napi]
pub struct DiskScanSession {
    session: Arc<Mutex<topics_disk::Session>>,
}

#[napi]
impl DiskScanSession {
    #[napi(constructor)]
    #[allow(clippy::new_without_default)]
    pub fn new() -> Self {
        DiskScanSession { session: Arc::default() }
    }

    #[napi]
    pub fn begin_round(&self, keep: Option<DiskKeep>) {
        let keep = keep.map(|k| topics_disk::Keep { dir: k.dir.into(), changes: k.changes.into(), watched: paths(k.watched) });
        self.lock().begin_round(keep);
    }

    #[napi]
    pub fn round(&self) -> DiskRound {
        let round = self.lock().round();
        DiskRound { listed: round.listed as f64, reused: round.reused as f64 }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, topics_disk::Session> {
        self.session.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Reads the tree for about `millis`, so a round can stop or wait between two calls. True when it is all read.
    #[napi]
    pub fn read(&self, root: String, exclude: Vec<String>, closed: Vec<String>, depth: u32, top: u32, millis: u32) -> AsyncTask<DiskReadTask> {
        AsyncTask::new(DiskReadTask {
            walk: self.walk(root, exclude, closed, depth, top),
            slice: Duration::from_millis(millis.into()),
        })
    }

    fn walk(&self, root: String, exclude: Vec<String>, closed: Vec<String>, depth: u32, top: u32) -> Walk {
        Walk {
            session: self.session.clone(),
            root: root.into(),
            exclude: paths(exclude),
            closed,
            depth: depth as usize,
            top: top as usize,
        }
    }

    #[napi]
    pub fn scan(&self, root: String, exclude: Vec<String>, closed: Vec<String>, depth: u32, top: u32) -> AsyncTask<DiskScanTask> {
        AsyncTask::new(DiskScanTask(self.walk(root, exclude, closed, depth, top)))
    }
}

fn paths(from: Vec<String>) -> Vec<PathBuf> {
    from.into_iter().map(PathBuf::from).collect()
}

/// Follows what changes under the measured folders, for as long as it lives. It
/// writes the changes to disk and holds nothing about the folders themselves.
#[napi]
pub struct DiskWatch {
    watch: topics_disk::Watch,
}

#[napi]
impl DiskWatch {
    #[napi(constructor)]
    pub fn new(dir: String) -> Self {
        DiskWatch { watch: topics_disk::Watch::new(std::path::Path::new(&dir)) }
    }

    /// Watches these folders and no other; returns those it covers.
    #[napi]
    pub fn follow(&mut self, roots: Vec<String>) -> Vec<String> {
        self.watch.follow(&paths(roots)).into_iter().map(|p| p.to_string_lossy().into_owned()).collect()
    }

    /// The changes so far, as a file for the round to read.
    #[napi]
    pub fn hand_over(&mut self) -> String {
        self.watch.hand_over().to_string_lossy().into_owned()
    }

    #[napi]
    pub fn used_up(&self) {
        self.watch.used_up();
    }

    #[napi]
    pub fn forget(&self) {
        self.watch.forget();
    }
}

/// One tree of a round, and how it is walked.
struct Walk {
    session: Arc<Mutex<topics_disk::Session>>,
    root: PathBuf,
    exclude: Vec<PathBuf>,
    closed: Vec<String>,
    depth: usize,
    top: usize,
}

impl Walk {
    /// A thread of its own: the pool's thread also serves other work, and must not stay in the background.
    fn in_background<T: Send>(&self, work: impl FnOnce(&mut topics_disk::Session, &topics_disk::Options) -> T + Send) -> napi::Result<T> {
        std::thread::scope(|scope| {
            std::thread::Builder::new()
                .name("disk-scan".into())
                .spawn_scoped(scope, || {
                    topics_disk::lower_priority();
                    let mut session = self.session.lock().unwrap_or_else(|e| e.into_inner());
                    let options = topics_disk::Options { exclude: &self.exclude, closed: &self.closed, depth: self.depth, top: self.top };
                    work(&mut session, &options)
                })
                .map_err(|e| napi::Error::from_reason(e.to_string()))?
                .join()
                .map_err(|_| napi::Error::from_reason("disk scan failed"))
        })
    }
}

pub struct DiskScanTask(Walk);

impl Task for DiskScanTask {
    type Output = Option<DiskNode>;
    type JsValue = Option<DiskNode>;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        let root = &self.0.root;
        self.0.in_background(|session, options| session.scan(root, options).map(wire))
    }

    fn resolve(&mut self, _env: napi::Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(output)
    }
}

pub struct DiskReadTask {
    walk: Walk,
    slice: Duration,
}

impl Task for DiskReadTask {
    type Output = bool;
    type JsValue = bool;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        let (root, slice) = (&self.walk.root, self.slice);
        self.walk.in_background(|session, options| session.read(root, options, slice))
    }

    fn resolve(&mut self, _env: napi::Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(output)
    }
}
