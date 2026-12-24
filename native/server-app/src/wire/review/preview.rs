//! `ports::preview` of `server-review`.

use std::sync::LazyLock;

use topics_server_capacity::api::{dispatch_resource_block, MemoryFloorHold};
use topics_server_capacity::ports::{BudgetSample, CapacityRules, HeldMemory, MachineBudget, MemoryFamily, PortError, PressureCause, PressureVerdict, ResourceBlockSource};
use topics_server_fleet::machine::host as machine;
use topics_server_fleet::nodes::mem_signal::{self, MemSignal, MEM_SAMPLE_GAP_MS};
use topics_server_metering::machine::budget;
use topics_server_prompt::memory_gate as gate;
use topics_server_prompt::service::PromptService;
use topics_server_providers::host::settings as provider_settings;
use topics_server_shared::server::project_scripts;

use super::*;

/// The engine of `server-browser` is Chromium only, and a preview is
/// photographed by WebKit, never Chromium (KANBAN-119).
pub(super) const CAPTURE: &str = "server-browser: no headless WebKit capture engine";
pub(super) const LSOF: [&str; 2] = ["lsof", "/usr/sbin/lsof"];
pub(super) const PAGE_CAP: usize = 200_000;

/// The stdout of a short command, "" when it fails or takes too long.
pub(super) async fn short_output(program: &str, args: &[&str]) -> Option<String> {
    let run = tokio::process::Command::new(program).args(args).stdin(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true).output();
    match tokio::time::timeout(Duration::from_secs(2), run).await {
        Ok(Ok(out)) => Some(String::from_utf8_lossy(&out.stdout).into_owned()),
        Ok(Err(_)) => None,
        Err(_) => Some(String::new()),
    }
}

pub(super) async fn lsof(args: &[&str]) -> String {
    for bin in LSOF {
        if let Some(out) = short_output(bin, args).await {
            return out;
        }
    }
    String::new()
}

/// The last 4 KB of what a child writes, on both streams.
#[derive(Clone, Default)]
pub(super) struct Tail(Arc<Mutex<Vec<u8>>>);

impl Tail {
    fn push(&self, bytes: &[u8]) {
        let mut held = lock(&self.0);
        held.extend_from_slice(bytes);
        let extra = held.len().saturating_sub(4096);
        held.drain(..extra);
    }
    pub(super) fn text(&self) -> String {
        String::from_utf8_lossy(&lock(&self.0)).into_owned()
    }
    fn follow(&self, stream: Option<impl Read + Send + 'static>) {
        let Some(mut stream) = stream else { return };
        let tail = self.clone();
        std::thread::spawn(move || {
            let mut chunk = [0u8; 4096];
            while let Ok(n @ 1..) = stream.read(&mut chunk) {
                tail.push(&chunk[..n]);
            }
        });
    }
}

pub(super) struct Server {
    child: Mutex<Child>,
    pub(super) tail: Tail,
}

impl pv::PreviewProcess for Server {
    fn pid(&self) -> Option<u32> {
        Some(lock(&self.child).id())
    }
    fn alive(&self) -> bool {
        matches!(lock(&self.child).try_wait(), Ok(None))
    }
    fn kill(&self) -> pv::HostResult<()> {
        let mut child = lock(&self.child);
        if matches!(child.try_wait(), Ok(None)) {
            child.kill().map_err(|e| pv::HostError(e.to_string()))?;
            let _ = child.wait();
        }
        Ok(())
    }
    fn tail(&self) -> String {
        self.tail.text()
    }
}

pub(super) fn start_child(argv: &[String], cwd: &str, env: &BTreeMap<String, String>) -> pv::HostResult<Server> {
    let Some((program, args)) = argv.split_first() else { return Err(pv::HostError("empty command".into())) };
    let mut child = Command::new(program)
        .args(args)
        .current_dir(cwd)
        .envs(env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| pv::HostError(e.to_string()))?;
    let tail = Tail::default();
    tail.follow(child.stdout.take());
    tail.follow(child.stderr.take());
    Ok(Server { child: Mutex::new(child), tail })
}

/// `GET` over plain HTTP, for a preview on this machine: status, location, body.
pub(super) async fn http_get(url: &str, body_cap: usize) -> Option<(u16, Option<String>, String)> {
    if !preview_api::is_local_url(url) {
        return None;
    }
    let rest = url.strip_prefix("http://")?;
    let (authority, path) = match rest.find(['/', '?']) {
        Some(at) => (&rest[..at], &rest[at..]),
        None => (rest, "/"),
    };
    let path = if path.starts_with('/') { path.to_string() } else { format!("/{path}") };
    let address = if authority.contains(':') { authority.to_string() } else { format!("{authority}:80") };
    if path.contains(['\r', '\n', ' ']) || address.contains(['\r', '\n', ' ', '@']) {
        return None;
    }
    let mut stream = tokio::net::TcpStream::connect(&address).await.ok()?;
    let request = format!("GET {path} HTTP/1.0\r\nHost: {authority}\r\nConnection: close\r\nAccept: */*\r\n\r\n");
    stream.write_all(request.as_bytes()).await.ok()?;
    let mut answer = Vec::new();
    let mut chunk = [0u8; 8192];
    // Header room on top of the body; a server that keeps the socket open is cut by the caller's deadline.
    while answer.len() < body_cap + 16_384 {
        match stream.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => answer.extend_from_slice(&chunk[..n]),
        }
        if body_cap == 0 && answer.windows(4).any(|w| w == b"\r\n\r\n") {
            break;
        }
    }
    let split = answer.windows(4).position(|w| w == b"\r\n\r\n")?;
    let head = String::from_utf8_lossy(&answer[..split]).into_owned();
    let status = head.split_whitespace().nth(1)?.parse().ok()?;
    let location = head.lines().find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.eq_ignore_ascii_case("location").then(|| value.trim().to_string())
    });
    let mut body = answer[split + 4..].to_vec();
    body.truncate(body_cap);
    Some((status, location, String::from_utf8_lossy(&body).into_owned()))
}

impl pv::PreviewHost for ReviewHost {
    async fn worktree_of(&self, task_id: &str) -> pv::HostResult<Option<preview_api::PreviewWorktree>> {
        let id = task_id.to_string();
        Ok(self.read(move |db| card_worktree(db, &id, hostname().as_deref())).await?)
    }
    async fn worktree_of_topic(&self, topic_id: &str) -> pv::HostResult<Option<preview_api::PreviewWorktree>> {
        let id = topic_id.to_string();
        Ok(self.read(move |db| topic_worktree(db, &id)).await?)
    }
    async fn touches_interface(&self, wt: &preview_api::PreviewWorktree) -> pv::HostResult<bool> {
        Ok(preview_api::worktree_touches_interface(self, &wt.abs_path, "main").await)
    }
    fn resolve_command(&self, _source_id: &str, wt: &preview_api::PreviewWorktree) -> pv::HostResult<Option<preview_api::PreviewCommand>> {
        Ok(preview_api::resolve_preview_command(&wt.abs_path, &|name| std::env::var(name).ok(), self))
    }
    /// The floor of the cards, priced as one more card (`late.resourceBlock` of
    /// `boot/dispatcher.ts`). Without a reading of the memory nothing starts.
    async fn admit_chat_preview(&self) -> pv::HostResult<Option<String>> {
        let Some(signal) = self.find::<MemSignal>() else { return host_refuse("server-fleet::nodes::mem_signal::MemSignal") };
        let Some(env) = self.find::<topics_server_projects::Env>() else { return host_refuse("server-projects::Env") };
        let db = self.db().clone();
        let asked = tokio::task::spawn_blocking(move || {
            let cli = provider_settings::agent_runtime(&provider_settings::settings(&db)) == "cli";
            let floor = db.read_blocking(|c| Ok(ChatFloor::read(c, &env, signal, cli)));
            floor.map(|floor| floor.refusal()).map_err(|e| e.to_string())
        });
        Ok(asked.await.map_err(|e| e.to_string())??)
    }

    fn spawn(&self, argv: &[String], cwd: &str, env: &BTreeMap<String, String>) -> pv::HostResult<Arc<dyn pv::PreviewProcess>> {
        Ok(Arc::new(start_child(argv, cwd, env)?))
    }
    async fn run_step(
        &self,
        argv: &[String],
        cwd: &str,
        env: &BTreeMap<String, String>,
        timeout_ms: i64,
        signal: Option<&preview_api::AbortSignal>,
    ) -> pv::HostResult<preview_api::StepOutcome> {
        let server = match start_child(argv, cwd, env) {
            Ok(server) => server,
            Err(error) => return Ok(preview_api::StepOutcome { ok: false, tail: error.0 }),
        };
        let deadline = tokio::time::Instant::now() + Duration::from_millis(u64::try_from(timeout_ms).unwrap_or(0));
        loop {
            let ended = lock(&server.child).try_wait().map_err(|e| pv::HostError(e.to_string()))?;
            if let Some(status) = ended {
                // The reader threads may still hold the last lines.
                tokio::time::sleep(Duration::from_millis(20)).await;
                return Ok(preview_api::StepOutcome { ok: status.success(), tail: server.tail.text() });
            }
            let aborted = signal.is_some_and(preview_api::AbortSignal::is_aborted);
            if aborted || tokio::time::Instant::now() >= deadline {
                // An install or a build spawns its own children: the whole tree goes.
                if let Some(pid) = pv::PreviewProcess::pid(&server) {
                    topics_server_fleet::processes::tree::kill_process_tree(pid, KILL_GRACE, false).await;
                }
                let _ = pv::PreviewProcess::kill(&server);
                return Ok(preview_api::StepOutcome { ok: false, tail: server.tail.text() });
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
    async fn kill_tree(&self, pid: u32) -> pv::HostResult<()> {
        topics_server_fleet::processes::tree::kill_process_tree(pid, KILL_GRACE, false).await;
        Ok(())
    }
    async fn listener_pid(&self, port: u16) -> pv::HostResult<Option<u32>> {
        let out = lsof(&["-nP", &format!("-iTCP:{port}"), "-sTCP:LISTEN", "-t"]).await;
        Ok(out.split_whitespace().filter_map(|w| w.parse().ok()).find(|pid| *pid > 0))
    }
    async fn process_cwd(&self, pid: u32) -> pv::HostResult<Option<String>> {
        if let Ok(cwd) = tokio::fs::read_link(format!("/proc/{pid}/cwd")).await {
            return Ok(Some(cwd.to_string_lossy().into_owned()));
        }
        let out = lsof(&["-a", "-p", &pid.to_string(), "-d", "cwd", "-Fn"]).await;
        Ok(out.lines().find(|l| l.starts_with("n/")).map(|l| l[1..].to_string()))
    }
    async fn real_path(&self, path: &str) -> Option<String> {
        tokio::fs::canonicalize(path).await.ok().map(|p| p.to_string_lossy().into_owned())
    }
    /// An error without the Processes registry, so that the orphan sweep stops
    /// before it can close a server somebody else claims.
    async fn known_worktree_paths(&self) -> pv::HostResult<Vec<String>> {
        if self.claimed().is_none() {
            return host_refuse("server-fleet::api::commands::Commands (the Processes panel)");
        }
        let paths = self.read(|db| db.prepare("SELECT abs_path FROM worktrees")?.query_map([], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()).await?;
        Ok(paths.into_iter().filter(|p| !p.is_empty()).collect())
    }
    async fn protected_pids(&self) -> pv::HostResult<Vec<u32>> {
        // Previews are rows of the panel too, and they are what the sweep is for.
        let given = self.find::<ClaimedPids>().map(|given| given.as_ref().clone());
        let roots = || self.find::<Commands>().map(|commands| ClaimedPids(Arc::new(move || commands.tracked_script_roots())));
        let Some(claimed) = given.or_else(roots) else { return host_refuse("server-fleet::api::commands::Commands") };
        let tracked = tokio::task::spawn_blocking(move || (claimed.0)()).await.map_err(|e| pv::HostError(e.to_string()))?;
        let mut pids = Vec::new();
        for pid in tracked {
            pids.push(pid);
            pids.extend(topics_server_fleet::processes::tree::descendant_pids(pid, false).await);
        }
        Ok(pids)
    }
    async fn register_process(&self, entry: &preview_api::RegisteredPreview) {
        let entry = entry.clone();
        self.on_panel(move |panel| panel.register_preview_process(&entry.source_id, entry.port, entry.pid.map(i64::from), &entry.command, &entry.cwd)).await;
    }
    async fn unregister_process(&self, source_id: &str) {
        let source_id = source_id.to_string();
        self.on_panel(move |panel| panel.unregister_preview_process(&source_id)).await;
    }

    async fn probe(&self, url: &str) -> pv::HostResult<bool> {
        Ok(matches!(tokio::time::timeout(Duration::from_secs(3), http_get(url, 0)).await, Ok(Some(_))))
    }
    async fn fetch_page(&self, url: &str) -> Option<preview_api::PreviewPage> {
        let follow = async {
            let mut url = url.to_string();
            for _ in 0..10 {
                let (status, location, body) = http_get(&url, PAGE_CAP).await?;
                match location.filter(|_| (300..400).contains(&status)) {
                    Some(next) if next.starts_with('/') => {
                        let origin = url["http://".len()..].split(['/', '?']).next().unwrap_or_default().to_string();
                        url = format!("http://{origin}{next}");
                    }
                    Some(next) if preview_api::is_local_url(&next) => url = next,
                    _ => return Some(preview_api::PreviewPage { status, body }),
                }
            }
            None
        };
        tokio::time::timeout(Duration::from_secs(5), follow).await.ok().flatten()
    }
    fn read_deep_link(&self, file: &str) -> pv::HostResult<Option<String>> {
        Ok(std::fs::read_to_string(file).ok().map(|t| t.trim().to_string()).filter(|t| !t.is_empty()))
    }
    fn ensure_media_dir(&self) -> pv::HostResult<()> {
        std::fs::create_dir_all(media_dir(&self.0.ctx)).map_err(|e| pv::HostError(e.to_string()))
    }
    async fn screenshot(&self, _url: &str, _out_path: &str, _width: u32) -> pv::HostResult<bool> {
        host_refuse(CAPTURE)
    }
    fn screenshot_failure(&self) -> Option<String> {
        Some(not_wired(CAPTURE))
    }
    /// Bytes per pixel, as in Bun. A file that is no image is not called blank.
    fn blank_shot(&self, path: &str) -> pv::HostResult<bool> {
        let (Some(shape), Ok(file)) = (image_shape::image_shape(path), std::fs::metadata(path)) else { return Ok(false) };
        Ok(image_shape::is_blank_like_image(file.len() as f64, shape.width, shape.height, shape.vector))
    }
    async fn empty_app_shell(&self, _url: &str) -> bool {
        false
    }

    async fn current_output_url(&self, task_id: &str) -> pv::HostResult<Option<String>> {
        Ok(self.card_text(task_id, "output_url").await?)
    }
    async fn set_output_url(&self, task_id: &str, url: Option<&str>) -> pv::HostResult<()> {
        self.verifier_patch(task_id, json!({ "outputUrl": url })).await
    }
    async fn current_preview_image(&self, task_id: &str) -> pv::HostResult<Option<String>> {
        Ok(self.card_text(task_id, "preview_image").await?)
    }
    async fn set_preview_image(&self, task_id: &str, path: &str) -> pv::HostResult<()> {
        self.verifier_patch(task_id, json!({ "previewImage": path })).await
    }
    async fn retire_preview(&self, task_id: &str, reason: &str) -> pv::HostResult<()> {
        let (id, reason) = (task_id.to_string(), reason.to_string());
        match self.landing(move |board| records::retire_preview(board, &id, &reason).map(drop)).await {
            Ok(()) => self.tell(task_id),
            // Bun says it and goes on.
            Err(error) => eprintln!("[preview] retirePreview {error}"),
        }
        Ok(())
    }
    async fn add_review_note(&self, task_id: &str, note: preview_api::ReviewNote) -> pv::HostResult<()> {
        let kind = match note.kind {
            preview_api::NoteKind::ReviewNote => "review-note",
            preview_api::NoteKind::Service => "service",
        };
        let args: AddCommentArgs = reshape!(json!({
            "taskId": task_id, "author": "verifier", "content": note.content, "media": note.media, "kind": kind,
            "replaces": (!note.replaces.is_empty()).then_some(note.replaces),
        }))?;
        match self.write_card(move |svc| svc.add_comment(&args).map(drop)).await {
            Ok(()) => self.tell(task_id),
            Err(error) => eprintln!("[preview] addReviewNote {error}"),
        }
        Ok(())
    }
    async fn post_chat_message(&self, topic_id: &str, content: &str, media: &[String]) -> pv::HostResult<()> {
        let id = topic_id.to_string();
        let session = self.read(move |db| db.query_row("SELECT session_key FROM topics WHERE id = ?1", [id], |r| r.get::<_, Option<String>>(0)).optional()).await?;
        let Some(session) = session.flatten().filter(|key| !key.is_empty()) else { return Ok(()) };
        let Some(prompt) = self.find::<PromptService>() else { return host_refuse("server-prompt::service::PromptService") };
        // The screenshot is served from the media folder the card previews use.
        let mut text = content.to_string();
        for name in media.iter().filter_map(|path| Path::new(path).file_name()) {
            text.push_str(&format!("\n\n![Anteprima](/media/{}/{})", media_kind::AUTO_PREVIEW_DIR, name.to_string_lossy())); // allow-italian: the text Bun writes in the chat
        }
        let (key, body) = (session.clone(), text.clone());
        let written = self.db().write(move |db| {
            let stored = prompt.thread(db).append_local_message(&key, "assistant", &body, &Default::default(), None, None);
            Ok(stored.map_err(|e| e.to_string()))
        });
        let stored = written.await.map_err(|e| e.to_string())??;
        let (id, at) = (stored.get("id"), stored.get("timestamp"));
        let preview = String::from_utf16_lossy(&content.encode_utf16().take(100).collect::<Vec<_>>());
        let events = &self.0.ctx.events;
        events.publish(json!({ "type": "message", "sessionKey": session, "message": { "id": id, "role": "assistant", "content": text, "timestamp": at } }));
        events.publish(json!({ "type": "message:new", "topicId": topic_id, "sessionKey": session, "role": "assistant", "messageId": id, "content": text, "preview": preview }));
        Ok(())
    }

    /// Any existing file on the card is kept, unless a person asked for a new shot.
    fn holds_own_evidence(&self, current: Option<&str>, explain: bool) -> bool {
        evidence_api::holds_own_evidence(self, current, explain, evidence_api::preview_file_exists)
    }
    async fn needs_visual_proof(&self, task_id: &str, wt: &preview_api::PreviewWorktree) -> pv::HostResult<bool> {
        let base = evidence_api::proof_base_ref(self.card_text(task_id, "base_branch").await?.as_deref());
        Ok(evidence_api::has_touched_ui_files(self, Path::new(&wt.abs_path), &base).await?)
    }
    async fn write_visual_proof(&self, request: preview_api::VisualProofRequest<'_>) -> pv::HostResult<Option<String>> {
        let base_ref = evidence_api::proof_base_ref(self.card_text(request.task_id, "base_branch").await?.as_deref());
        let proof = evidence_api::ProofRequest {
            cwd: PathBuf::from(&request.wt.abs_path),
            base_ref,
            url: request.url.map(str::to_string),
            branch_name: request.wt.branch_name.clone(),
            unavailable_reason: request.unavailable_reason.map(str::to_string),
        };
        Ok(match evidence_api::write_visual_proof(self, &proof).await? {
            Some(evidence_api::VisualProofResult::Failed { failure }) => Some(failure),
            _ => None,
        })
    }

    fn log(&self, message: &str, error: Option<&str>) {
        eprintln!("{message} {}", error.unwrap_or_default());
    }
}

impl ReviewHost {
    /// One change of the Processes panel. Best effort, as in Bun: the preview lives without its row.
    async fn on_panel(&self, change: impl FnOnce(&Commands) + Send + 'static) {
        let Some(panel) = self.find::<Commands>() else { return eprintln!("[preview] {}", not_wired("server-fleet::api::commands::Commands")) };
        if let Err(error) = tokio::task::spawn_blocking(move || change(&panel)).await {
            eprintln!("[preview] the Processes panel was not updated: {error}");
        }
    }

    /// `setOutputUrl` and `setPreviewImage` of `boot/preview-delivery.ts`: the
    /// verifier's patch. A card that is gone or refuses it is only logged.
    pub(super) async fn verifier_patch(&self, task_id: &str, patch: Value) -> pv::HostResult<()> {
        let id = task_id.to_string();
        let Some(found) = self.read_card(move |svc| svc.get(&id, None)).await? else { return Ok(()) };
        let args: UpdateArgs = reshape!(json!({
            "taskId": task_id, "actor": "agent", "by": "verifier", "projectId": found.task.project_id, "patch": patch,
        }))?;
        match self.write_card(move |svc| svc.update(&args)).await {
            Ok(task) => self.0.ctx.events.publish(updated_frame(&task)),
            Err(error) => eprintln!("[preview] card {task_id} not updated: {error}"),
        }
        Ok(())
    }
}

/// Swap over the last hour. Bun feeds it at every round of the dispatcher; here
/// it grows only when a chat preview is asked for, so it reads less growth, never more.
static SWAP: LazyLock<Mutex<gate::SwapHistory>> = LazyLock::new(Mutex::default);

/// `clampInto` of `shared/worktree-settings.ts`.
fn dial(written: Option<f64>, default: f64, (min, max): (i64, i64)) -> f64 {
    written.filter(|n| n.is_finite()).map_or(default, |n| (n + 0.5).floor().clamp(min as f64, max as f64))
}

/// `chatPreviewFloor` of `boot/dispatcher.ts`. The apps outside Topics are not
/// named in its sentence: `server-prompt::memory_gate::MemoryOwnersReader` is not wired.
pub(super) struct ChatFloor {
    pub(super) worktrees: String,
    pub(super) signal: Arc<MemSignal>,
    pub(super) cli: bool,
    pub(super) disk_floor_gb: f64,
    pub(super) thresholds: gate::PressureThresholds,
}

impl ChatFloor {
    fn read(db: &Connection, env: &topics_server_projects::Env, signal: Arc<MemSignal>, cli: bool) -> Self {
        let sql = "SELECT worktree_disk_floor_gb, mem_gate_pressure_level, mem_gate_free_mb, mem_gate_compressor_pct, mem_gate_swap_growth_mb, mem_gate_swap_growth_min
                     FROM app_settings WHERE id = 1";
        // A cell that is no number is an untouched setting, and so is a row that cannot be read.
        let row = db.query_row(sql, [], |r| Ok(std::array::from_fn::<Option<f64>, 6, _>(|i| r.get(i).unwrap_or(None)))).optional();
        let row = row.unwrap_or_else(|error| {
            eprintln!("[preview] settings of the resource floor not read, the defaults apply: {error}");
            None
        });
        let [disk, level, free, compressor, growth, minutes] = row.unwrap_or_default();
        Self {
            worktrees: topics_server_projects::worktree_root(env, db),
            signal,
            cli,
            disk_floor_gb: dial(disk, 12.0, (1, 500)),
            thresholds: gate::PressureThresholds {
                pressure_level: dial(level, gate::DEFAULT_MEM_GATE_PRESSURE_LEVEL, gate::MEM_GATE_PRESSURE_LEVEL_RANGE),
                free_mb: dial(free, gate::DEFAULT_MEM_GATE_FREE_MB, gate::MEM_GATE_FREE_MB_RANGE),
                compressor_pct: dial(compressor, gate::DEFAULT_MEM_GATE_COMPRESSOR_PCT, gate::MEM_GATE_COMPRESSOR_PCT_RANGE),
                swap_growth_mb: dial(growth, gate::DEFAULT_MEM_GATE_SWAP_GROWTH_MB, gate::MEM_GATE_SWAP_GROWTH_MB_RANGE),
                swap_growth_min: dial(minutes, gate::DEFAULT_MEM_GATE_SWAP_GROWTH_MIN, gate::MEM_GATE_SWAP_GROWTH_MIN_RANGE),
            },
        }
    }

    /// `our_work_running`: the exemption of the first card is not for a preview.
    pub(super) fn refusal(&self) -> Option<String> {
        dispatch_resource_block(self, &FloorRules, &MemoryFloorHold { our_work_running: true, ..Default::default() }).reason
    }
}

impl ResourceBlockSource for ChatFloor {
    fn worktrees_path(&self) -> String {
        self.worktrees.clone()
    }
    fn held_memory(&self) -> Result<HeldMemory, PortError> {
        let held = self.signal.held();
        Ok(HeldMemory { measurable: held.measurable, latest_gb: held.latest_gb, held_gb: held.held_gb, covered_ms: held.covered_ms })
    }
    fn is_cli_runtime(&self) -> bool {
        self.cli
    }
    fn free_disk_gb(&self, path: &str) -> Option<f64> {
        topics_server_fleet::primary::switch::free_bytes_of(Path::new(path)).map(|free| free as f64 / 1e9)
    }
    fn disk_floor_gb(&self) -> f64 {
        self.disk_floor_gb
    }
    /// The macOS gate on the newest sample; open on every other system.
    fn memory_pressure(&self) -> Result<Option<PressureVerdict>, PortError> {
        let samples: Vec<_> = self.signal.samples().iter().map(gate_sample).collect();
        let total = machine::memory_bytes().map(|(total, _)| total);
        let now = topics_server_core::js::now_ms() as f64;
        let verdict = gate::pressure_from_samples(&samples, now, machine::platform(), total, &self.thresholds, Some(&mut *lock(&SWAP)), MEM_SAMPLE_GAP_MS);
        Ok(verdict.map(|v| PressureVerdict {
            cause: match v.cause {
                "swap" => PressureCause::Swap,
                "compressor" => PressureCause::Compressor,
                _ => PressureCause::Pressure,
            },
            reason: v.reason,
        }))
    }
}

fn gate_sample(s: &mem_signal::MemSample) -> topics_server_prompt::ports::MemSample {
    topics_server_prompt::ports::MemSample {
        at: s.at,
        avail_gb: s.avail_gb,
        compressor_pages: s.compressor_pages,
        page_size: s.page_size,
        swap_used_mb: s.swap_used_mb,
        swap_total_mb: s.swap_total_mb,
        pressure_level: s.pressure_level,
    }
}

/// The rules of `wire/capacity/rules.rs`, which are private there. The floor asks
/// only for the names of the apps; the others answer as their owners do.
struct FloorRules;

impl CapacityRules for FloorRules {
    fn machine_budget(&self, sample: &BudgetSample, share: f64) -> MachineBudget {
        let sample = budget::MachineBudgetSample {
            cores: sample.cores,
            total_mem_gb: sample.total_mem_gb,
            our_core_units: sample.our_core_units,
            other_core_units: sample.other_core_units,
            our_mem_gb: sample.our_mem_gb,
            available_mem_gb: sample.available_mem_gb,
            running: sample.running,
            ..Default::default()
        };
        let found = budget::machine_budget(&sample, share);
        MachineBudget { cpu_core_units: found.cpu_core_units, usable_core_units: found.usable_core_units, free_quota_mem_gb: found.free_quota_mem_gb }
    }
    fn agent_core_cost(&self, recent: &[f64]) -> f64 {
        budget::estimated_agent_cost(recent)
    }
    fn agent_mem_cost(&self, recent: &[f64]) -> f64 {
        budget::estimated_agent_mem_cost(recent)
    }
    fn clamp_global_cap(&self, max: f64) -> f64 {
        board_contract::clamp_global_cap(max)
    }
    fn checks_mem_floor_gb(&self, written: Option<f64>) -> f64 {
        gate::checks_mem_floor_gb(written)
    }
    fn is_ci_evidence(&self, cmd: &str) -> bool {
        board_contract::is_ci_evidence_check(cmd)
    }
    fn runs_remotely(&self, template: &str, cmd: &str) -> bool {
        topics_server_system_around::integrations::remote_check::runs_remotely(template, cmd)
    }
    fn format_memory_owners(&self, families: &[MemoryFamily]) -> Option<String> {
        let families: Vec<_> = families.iter().map(|f| gate::MemoryFamily { name: f.name.clone(), gb: f.gb, procs: u64::from(f.procs) }).collect();
        gate::format_memory_owners(&families)
    }
    fn swap_used_mb(&self, out: &str) -> Option<f64> {
        mem_signal::parse_swap_used_mb(out)
    }
    fn swap_total_mb(&self, out: &str) -> Option<f64> {
        mem_signal::parse_swap_total_mb(out)
    }
    fn pressure_level(&self, out: &str) -> Option<f64> {
        gate::parse_pressure_level(out)
    }
}

impl pv::ProjectTools for ReviewHost {
    fn install_argv(&self, dir: &str) -> Vec<String> {
        project_scripts::install_argv(Path::new(dir))
    }
    fn run_script_argv(&self, dir: &str, script: &str) -> Vec<String> {
        project_scripts::run_script_argv(Path::new(dir), &[script.to_string()])
    }
    fn package_manager_missing(&self, dir: &str) -> bool {
        project_scripts::missing_package_manager(dir, project_scripts::which).is_some()
    }
    fn which(&self, bin: &str) -> Option<String> {
        project_scripts::which(bin)
    }
}

impl pv::GitOut for ReviewHost {
    async fn git_out(&self, cwd: &str, args: &[&str]) -> String {
        let out = ci::Git::run(self, cwd, args, 60_000, &[]).await;
        if out.code == 0 { out.stdout } else { String::new() }
    }
}

impl pv::TopicCommands for ReviewHost {
    fn stop_topic_command_processes(&self, topic_id: &str) {
        match self.find::<Commands>() {
            Some(commands) => drop(commands.stop_topic_command_processes(topic_id)),
            None => eprintln!("[review] commands of {topic_id} not stopped: {}", not_wired("server-fleet::api::commands::Commands")),
        }
    }
}

/// No WebKit driver: every way to a browser ends in the same refusal.
pub(crate) enum NoBrowser {}

impl pv::CaptureEngine for ReviewHost {
    type Browser = NoBrowser;
    async fn load(&self) -> pv::HostResult<()> {
        host_refuse(CAPTURE)
    }
    async fn launch(&self) -> pv::HostResult<NoBrowser> {
        host_refuse(CAPTURE)
    }
    async fn install(&self) -> pv::HostResult<i32> {
        host_refuse(CAPTURE)
    }
}

impl pv::CaptureBrowser for NoBrowser {
    type Page = NoBrowser;
    fn is_connected(&self) -> bool {
        match *self {}
    }
    async fn new_context(&self, _width: u32, _height: u32) -> pv::HostResult<NoBrowser> {
        match *self {}
    }
    async fn close(&self) -> pv::HostResult<()> {
        match *self {}
    }
}

impl pv::CapturePage for NoBrowser {
    async fn open_page(&self) -> pv::HostResult<()> {
        match *self {}
    }
    async fn goto(&self, _url: &str, _timeout_ms: u64) -> pv::HostResult<()> {
        match *self {}
    }
    async fn screenshot(&self, _path: &str, _jpeg_quality: Option<u8>) -> pv::HostResult<()> {
        match *self {}
    }
    async fn inner_text(&self) -> pv::HostResult<String> {
        match *self {}
    }
    async fn close(&self) -> pv::HostResult<()> {
        match *self {}
    }
}

#[cfg(test)]
#[path = "preview_tests.rs"]
mod preview_tests;
