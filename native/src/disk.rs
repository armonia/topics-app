//! The disk scanner of `native/disk`, as the server and the process of a round call it.

use std::path::PathBuf;
use std::time::Duration;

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
pub struct DiskRoot {
    pub path: String,
    pub exclude: Vec<String>,
    pub reuse: bool,
}

#[napi(object)]
pub struct DiskPlan {
    pub roots: Vec<DiskRoot>,
    pub closed: Vec<String>,
    pub depth: u32,
    pub top: u32,
    /// Folder of the files a later round reads instead of the disk.
    pub state: Option<String>,
    /// What changed since, as `DiskWatch::take` wrote it.
    pub marks: Option<String>,
    /// When the round this one takes up again began, in milliseconds.
    pub since: Option<f64>,
}

#[napi(object)]
pub struct DiskFinished {
    pub index: u32,
    /// Absent: the root itself cannot be read.
    pub node: Option<DiskNode>,
}

#[napi(object)]
pub struct DiskStep {
    pub finished: Vec<DiskFinished>,
    pub done: bool,
    pub listed: f64,
    pub reused: f64,
}

/// One round of measures. It runs on the calling thread and lowers its priority:
/// for a process that does nothing else.
#[napi]
pub struct DiskRound {
    round: topics_disk::Round,
}

#[napi]
impl DiskRound {
    #[napi(constructor)]
    pub fn new(plan: DiskPlan) -> Self {
        topics_disk::lower_priority();
        let plan = topics_disk::Plan {
            roots: plan
                .roots
                .into_iter()
                .map(|r| topics_disk::Root { path: r.path.into(), exclude: r.exclude.into_iter().map(PathBuf::from).collect(), reuse: r.reuse })
                .collect(),
            closed: plan.closed,
            depth: plan.depth as usize,
            top: plan.top as usize,
            state: plan.state.map(PathBuf::from),
            marks: plan.marks.map(|file| topics_disk::Marks::load(file.as_ref())).unwrap_or_default(),
            since: plan.since.map(|ms| std::time::UNIX_EPOCH + Duration::from_millis(ms as u64)),
        };
        DiskRound { round: topics_disk::Round::new(plan) }
    }

    /// Walks for about `millis`, so the round can stop or wait between two calls.
    #[napi]
    pub fn step(&mut self, millis: u32) -> DiskStep {
        let step = self.round.step(Duration::from_millis(millis.into()));
        let counts = self.round.counts();
        DiskStep {
            finished: step.finished.into_iter().map(|(index, node)| DiskFinished { index: index as u32, node: node.map(wire) }).collect(),
            done: step.done,
            listed: counts.listed as f64,
            reused: counts.reused as f64,
        }
    }
}

/// The changes under the folders of a round, kept by the server between two rounds.
#[napi]
pub struct DiskWatch {
    watch: topics_disk::Watch,
}

#[napi]
impl DiskWatch {
    #[napi(constructor)]
    #[allow(clippy::new_without_default)]
    pub fn new() -> Self {
        DiskWatch { watch: topics_disk::Watch::default() }
    }

    /// Follows changes under these folders and no other; how many trees are watched.
    #[napi]
    pub fn follow(&mut self, roots: Vec<String>) -> u32 {
        let roots: Vec<PathBuf> = roots.into_iter().map(PathBuf::from).collect();
        self.watch.follow(&roots) as u32
    }

    #[napi]
    pub fn covers(&self, path: String) -> bool {
        self.watch.covers(path.as_ref())
    }

    /// Writes to `file` what the round starting now must read again.
    #[napi]
    pub fn take(&mut self, file: String) -> napi::Result<()> {
        self.watch.take().save(file.as_ref()).map_err(|e| napi::Error::from_reason(e.to_string()))
    }

    /// That round finished: its marks are forgotten.
    #[napi]
    pub fn done(&mut self) {
        self.watch.done();
    }
}
