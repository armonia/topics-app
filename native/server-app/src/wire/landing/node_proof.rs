//! The visual proof of a node delivery, wired (`server/boot/preview-delivery.ts`):
//! the prover of `server-landing` with the preview manager, the board and the
//! worktree helpers of this server.

use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock, PoisonError, Weak};

use topics_server_landing::github::node_delivery_proof::{Abort, NodeProver, ProofLimits, ProofPorts, ProofRequest, WorktreeLending};
use topics_server_landing::ports::flow::FlowCards;
use topics_server_landing::history::delivery_branch_ref::DeliveryBranchDeps;
use topics_server_landing::ports::{timeouts, Checkouts, Runner};
use topics_server_review::api::preview as preview_api;
use topics_server_review::ports::preview::PreviewHost;
use topics_server_worktrees::api as trees;
use topics_server_worktrees::ports::BranchPorts;

use super::super::capacity::ResourceBlock;
use super::super::review::{Previews, ReviewHost};
use super::LandingDesk;
use crate::App;

/// One per server: its prover takes one proof at a time.
pub(crate) struct NodeProofs {
    app: Weak<App>,
    runtime: tokio::runtime::Handle,
    lending: WorktreeLending,
    /// Built at the first proof: the root of the worktrees is a setting.
    prover: OnceLock<NodeProver>,
}

impl NodeProofs {
    pub(crate) fn new(app: Weak<App>, runtime: tokio::runtime::Handle, lending: WorktreeLending) -> Self {
        Self { app, runtime, lending, prover: OnceLock::new() }
    }

    /// The new tip of the branch, or `None` when nothing was written. Blocks for
    /// the whole preparation: a thread of its own calls it.
    pub(crate) fn prove(&self, task_id: &str, project_id: &str, branch: &str) -> Result<Option<String>, String> {
        let desk = self.app.upgrade().and_then(|app| app.services.find::<LandingDesk>()).ok_or("not wired: server-landing::LandingDesk")?;
        let prover = self.prover.get_or_init(|| {
            let root = trees::scratch_dir(trees::ScratchKind::NodeProofs, &desk.host.worktree_root());
            let runner: Arc<dyn Runner> = desk.runner().clone();
            let ports = Arc::new(Ports { app: self.app.clone(), runtime: self.runtime.clone(), signal: Mutex::default() });
            NodeProver::new(ports, runner, self.lending.clone(), root, ProofLimits::default())
        });
        Ok(prover.prove(ProofRequest { task_id, project_id, branch }))
    }
}

struct Ports {
    app: Weak<App>,
    runtime: tokio::runtime::Handle,
    /// Of the one preparation running.
    signal: Mutex<preview_api::AbortSignal>,
}

impl Ports {
    fn app(&self) -> Result<Arc<App>, String> {
        self.app.upgrade().ok_or_else(|| "the server is closing".to_string())
    }

    fn desk(&self) -> Result<Arc<LandingDesk>, String> {
        self.app()?.services.find::<LandingDesk>().ok_or_else(|| "not wired: server-landing::LandingDesk".to_string())
    }

    fn previews(&self) -> Result<Arc<Previews>, String> {
        self.app()?.services.find::<Previews>().ok_or_else(|| "not wired: server-review::PreviewManager".to_string())
    }

    fn host(&self) -> Result<Arc<ReviewHost>, String> {
        self.app()?.services.find::<ReviewHost>().ok_or_else(|| "not wired: server-review::ReviewHost".to_string())
    }

    /// A string field of the card.
    fn field(&self, task_id: &str, key: &str) -> Option<String> {
        let card = FlowCards::get(&self.desk().ok()?.flow_host(), task_id, None)?;
        card.task[key].as_str().filter(|v| !v.is_empty()).map(str::to_string)
    }

    fn current_signal(&self) -> preview_api::AbortSignal {
        self.signal.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }
}

impl ProofPorts for Ports {
    fn repo_path(&self, task_id: &str) -> Option<String> {
        let project = self.field(task_id, "projectId")?;
        self.desk().ok()?.host.board_repo_path(&project)
    }

    fn floor_block(&self) -> Option<String> {
        match self.app().ok().and_then(|app| app.services.find::<ResourceBlock>()) {
            Some(gauge) => gauge.verdict(&ResourceBlock::preview_hold()).reason,
            None => Some("not wired: server-dispatcher: dispatch resource block (memory floor)".to_string()),
        }
    }

    /// An unreadable diff counts as touching: nobody can tell the proof was not due.
    fn touches_ui(&self, task_id: &str, repo: &str, branch: &str) -> bool {
        let own = self.field(task_id, "baseBranch").filter(|b| !b.is_empty()).unwrap_or_else(|| topics_server_core::work_branch::of(std::path::Path::new(repo)));
        let base = topics_server_review::evidence::api::proof_base_ref(Some(&own));
        let Ok(desk) = self.desk() else { return true };
        let changed = desk.runner().git(repo, &["diff", "--name-only", &format!("{base}...refs/heads/{branch}")], timeouts::QUERY);
        changed.code != 0 || changed.stdout.lines().any(|f| f.ends_with(".tsx"))
    }

    fn install_deps(&self, checkout: &Path) -> Result<(), String> {
        BranchPorts::install_deps(&self.desk()?.host, checkout)
    }

    fn prepare(&self, task_id: &str, _abort: &Abort) -> Result<(), String> {
        let previews = self.previews()?;
        let signal = preview_api::AbortSignal::default();
        *self.signal.lock().unwrap_or_else(PoisonError::into_inner) = signal.clone();
        let options = preview_api::PrepareOptions { explain: false, signal: Some(signal) };
        self.runtime.block_on(previews.prepare_for_review(task_id, options));
        Ok(())
    }

    fn abort_settled(&self, _abort: &Abort) -> Result<(), String> {
        let (previews, signal) = (self.previews()?, self.current_signal());
        let _inside = self.runtime.enter();
        signal.abort();
        self.runtime.block_on(previews.abort_settled(&signal));
        Ok(())
    }

    fn stop_preview(&self, task_id: &str) -> Result<(), String> {
        let previews = self.previews()?;
        self.runtime.block_on(previews.teardown(task_id));
        Ok(())
    }

    fn close_card(&self, task_id: &str) -> Result<(), String> {
        let host = self.host()?;
        let note = preview_api::ReviewNote {
            content: format!("{} chiusa dopo la prova visiva (consegna dal nodo): non c'è più un indirizzo vivo, restano le foto.", preview_api::PREVIEW_NOTE_PREFIX), // allow-italian: note on the card
            media: Vec::new(),
            kind: preview_api::NoteKind::Service,
            replaces: preview_api::PREVIEW_NOTE_SLOT,
        };
        self.runtime.block_on(async {
            host.set_output_url(task_id, None).await.map_err(|e| e.0)?;
            host.add_review_note(task_id, note).await.map_err(|e| e.0)
        })
    }

    fn note(&self, task_id: &str, text: &str) {
        let Ok(host) = self.host() else { return eprintln!("[node-proof] {task_id}: {text}") };
        let note = preview_api::ReviewNote {
            content: text.to_string(),
            media: Vec::new(),
            kind: preview_api::NoteKind::Service,
            replaces: preview_api::VISUAL_PROOF_NOTE_SLOT,
        };
        if let Err(error) = self.runtime.block_on(host.add_review_note(task_id, note)) {
            eprintln!("[node-proof] note on {task_id} not written: {}", error.0);
        }
    }

    fn log(&self, line: &str, error: &str) {
        eprintln!("{line}: {error}");
    }

    fn discard(&self, repo: &str, path: &Path) -> Result<(), String> {
        Checkouts::discard(&self.desk()?.host, repo, &path.to_string_lossy()).map_err(|t| t.0)
    }
}
