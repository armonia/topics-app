//! The disk scanner of `native/disk`, off the event loop and at the lowest priority.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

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
    }
}

#[napi(object)]
pub struct DiskRound {
    pub listed: f64,
    pub reused: f64,
}

/// One round of measures: what an earlier folder counted is not counted again by a later one.
/// `watch` keeps what it read, so the next `begin_round` leaves only what changed to read.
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
    pub fn watch(&self, roots: Vec<String>) -> u32 {
        let roots: Vec<PathBuf> = roots.into_iter().map(PathBuf::from).collect();
        self.lock().watch(&roots) as u32
    }

    #[napi]
    pub fn begin_round(&self) {
        self.lock().begin_round();
    }

    #[napi]
    pub fn forget(&self) {
        self.lock().forget();
    }

    #[napi]
    pub fn round(&self) -> DiskRound {
        let round = self.lock().round();
        DiskRound { listed: round.listed as f64, reused: round.reused as f64 }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, topics_disk::Session> {
        self.session.lock().unwrap_or_else(|e| e.into_inner())
    }

    #[napi]
    pub fn scan(&self, root: String, exclude: Vec<String>, closed: Vec<String>, depth: u32, top: u32) -> AsyncTask<DiskScanTask> {
        AsyncTask::new(DiskScanTask {
            session: self.session.clone(),
            root: root.into(),
            exclude: exclude.into_iter().map(PathBuf::from).collect(),
            closed,
            depth: depth as usize,
            top: top as usize,
        })
    }
}

pub struct DiskScanTask {
    session: Arc<Mutex<topics_disk::Session>>,
    root: PathBuf,
    exclude: Vec<PathBuf>,
    closed: Vec<String>,
    depth: usize,
    top: usize,
}

impl Task for DiskScanTask {
    type Output = Option<DiskNode>;
    type JsValue = Option<DiskNode>;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        // A thread of its own: the pool's thread also serves other work, and must not stay in the background.
        std::thread::scope(|scope| {
            std::thread::Builder::new()
                .name("disk-scan".into())
                .spawn_scoped(scope, || {
                    topics_disk::lower_priority();
                    let mut session = self.session.lock().unwrap_or_else(|e| e.into_inner());
                    let options = topics_disk::Options { exclude: &self.exclude, closed: &self.closed, depth: self.depth, top: self.top };
                    session.scan(&self.root, &options).map(wire)
                })
                .map_err(|e| napi::Error::from_reason(e.to_string()))?
                .join()
                .map_err(|_| napi::Error::from_reason("disk scan failed"))
        })
    }

    fn resolve(&mut self, _env: napi::Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(output)
    }
}
