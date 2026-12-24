//! `ports::evidence` of `server-review`.

use super::preview::CAPTURE;
use super::*;

impl ev::CommentAuthors for ReviewHost {
    fn agent_author(&self, id: Option<&str>) -> String {
        comment_author::agent_author(id)
    }
    fn canonical_agent_author(&self, author: Option<&str>) -> Option<String> {
        comment_author::canonical_agent_author(author)
    }
    fn unnamed_agent_ids(&self) -> Vec<String> {
        vec![comment_author::UNKNOWN_AGENT_ID.into(), comment_author::UNIDENTIFIED_AGENT_ID.into()]
    }
    fn is_person_speech(&self, kind: Option<&str>, author: Option<&str>, quiet: bool) -> bool {
        board_questions::is_person_speech(kind, author, Some(quiet))
    }
}

impl ev::MediaPaths for ReviewHost {
    fn is_delivery_sheet(&self, path: &str) -> bool {
        media_kind::is_delivery_sheet_path(Some(path))
    }
    fn is_auto_captured(&self, path: &str) -> bool {
        media_kind::is_auto_captured_preview(Some(path))
    }
    fn is_previewable(&self, path: &str) -> bool {
        media_kind::is_previewable_path(Some(path))
    }
}

impl ev::AskClasses for ReviewHost {
    fn parse(&self, raw: Option<&str>) -> Option<String> {
        ask_class::parse_ask_class(&Value::from(raw?)).map(str::to_string)
    }
    fn needs_person(&self, class: &str) -> Option<bool> {
        ask_class::ask_class_needs_person(class)
    }
    fn system_class(&self) -> String {
        ask_class::SYSTEM_ASK_CLASS.to_string()
    }
    fn person_classes(&self) -> Vec<String> {
        ask_class::PERSON_ASK_CLASSES.iter().map(|c| c.to_string()).collect()
    }
    fn block_asks_person(&self, text: &str) -> Option<bool> {
        board_questions::parse_question_block(text).map(|q| board_questions::question_asks_human(Some(&q.options)))
    }
}

impl ReviewHost {
    pub(super) fn provider(&self, name: Option<&str>) -> Result<Arc<dyn topics_server_providers::Provider>, String> {
        let Some(registry) = self.find::<topics_server_providers::registry::Registry>() else {
            return refuse("server-providers::registry::Registry");
        };
        registry.get(name)
    }
}

impl ev::ModelRunner for ReviewHost {
    fn connected_provider(&self) -> ev::PortResult<Option<String>> {
        let provider = self.provider(None)?;
        Ok(provider.connected().then(|| provider.name().to_string()))
    }
    fn cheap_model(&self, provider: &str) -> Option<String> {
        topics_server_system_around::integrations::backlog_triage::cheap_model(provider).map(str::to_string)
    }
    async fn complete(&self, provider: &str, prompt: &str, options: &ev::CompletionOptions) -> ev::PortResult<Option<String>> {
        let provider = self.provider(Some(provider))?;
        let message = topics_server_providers::ChatMessage { role: topics_server_providers::ChatRole::User, content: prompt.to_string() };
        let options = topics_server_providers::CompletionOptions {
            model: options.model.clone(),
            reasoning_effort: options.reasoning_effort.clone(),
            timeout_ms: Some(options.timeout_ms),
            isolated: Some(options.isolated),
            purpose: options.purpose.clone(),
            ..Default::default()
        };
        let answer = provider.complete(vec![message], options).await.map_err(|e| e.to_string())?;
        match answer.error {
            Some(error) => Err(error),
            None => Ok(Some(answer.content)),
        }
    }
}

impl ev::PngCodec for ReviewHost {
    fn decode(&self, bytes: &[u8]) -> ev::PortResult<ev::Raster> {
        let raster = topics_server_system_around::product::png::decode_png(bytes)?;
        Ok(ev::Raster { width: raster.width as u32, height: raster.height as u32, data: raster.data })
    }
    fn encode(&self, raster: &ev::Raster) -> ev::PortResult<Vec<u8>> {
        let raster = topics_server_system_around::product::png::Raster { width: raster.width as _, height: raster.height as _, data: raster.data.clone() };
        topics_server_system_around::product::png::encode_png(&raster)
    }
}

impl ev::TaskCards for ReviewHost {
    fn file_exists(&self, path: &str) -> bool {
        Path::new(path).exists()
    }
    fn image_shape(&self, path: &str) -> Option<ev::ImageShape> {
        image_shape::image_shape(path).map(|s| ev::ImageShape { width: s.width, height: s.height, ratio: s.ratio })
    }
    fn card_max_ratio(&self) -> f64 {
        topics_server_tasks::pure::board_base::PREVIEW_CARD_MAX_RATIO
    }
    /// Not wired: `server-tasks::service::core::last_word_of_thread` is `pub(crate)`.
    fn last_word_of_thread(&self, _db: &Connection, _task_id: &str) -> Option<String> {
        None
    }
    /// `reviewNote` of `services/tasks/shared-core.ts`: a raw row, so that it
    /// wakes nobody, and the same words only once on a card.
    fn review_note(&self, task_id: &str, content: &str) -> ev::PortResult<()> {
        let board = self.board()?;
        let (id, content, note, at) = (task_id.to_string(), content.to_string(), board.uuid(), board.now());
        self.sql_on_card("review note", move |db| {
            let said = db
                .query_row("SELECT 1 FROM task_comments WHERE task_id = ? AND kind = 'review-note' AND content = ? LIMIT 1", [&id, &content], |_| Ok(()))
                .optional()?;
            if said.is_none() {
                db.execute(
                    "INSERT INTO task_comments (id, task_id, author, content, mentions, media, kind, created_at) VALUES (?, ?, 'system', ?, NULL, NULL, 'review-note', ?)",
                    [&note, &id, &content, &at],
                )?;
                db.execute("UPDATE tasks SET updated_at = ? WHERE id = ?", [&at, &id])?;
            }
            Ok(())
        })
    }
    fn duplicate_preview_note(&self, other_title: &str) -> String {
        person_copy::duplicate_preview_note(other_title)
    }
    /// No sheet is drawn while its summary cannot be read (`last_word_of_thread`).
    fn draws_sheets(&self) -> bool {
        false
    }
    fn render_sheet(&self, data: &ev::DeliverySheetData) -> ev::PortResult<String> {
        Ok(sheet::render_delivery_sheet(&sheet::DeliverySheetData {
            task_id: data.task_id.clone(),
            title: data.title.clone(),
            branch: data.branch.clone(),
            files_changed: data.files_changed,
            subtasks_done: i64::try_from(data.subtasks_done).unwrap_or(i64::MAX),
            subtasks_total: i64::try_from(data.subtasks_total).unwrap_or(i64::MAX),
            labels: data.labels.clone(),
            summary: data.summary.clone(),
            uncommitted_files: data.uncommitted_files,
        }))
    }
    fn write_sheet(&self, task_id: &str, svg: &str) -> ev::PortResult<Option<String>> {
        // The id is a file name here.
        if task_id.is_empty() || task_id.contains(['/', '\\']) || task_id.contains("..") {
            return Ok(None);
        }
        Ok(sheet::write_sheet(&self.0.ctx.data_dir, task_id, svg).map(|path| path.to_string_lossy().into_owned()))
    }
    fn set_sheet_preview(&self, task_id: &str, path: &str) -> ev::PortResult<()> {
        let (id, path, at) = (task_id.to_string(), path.to_string(), self.board()?.now());
        self.sql_on_card("sheet preview", move |db| db.execute("UPDATE tasks SET preview_image = ?, updated_at = ? WHERE id = ?", [&path, &at, &id]).map(drop))
    }
    fn set_promoted_preview(&self, task_id: &str, path: &str) -> ev::PortResult<()> {
        let (id, path, at) = (task_id.to_string(), path.to_string(), self.board()?.now());
        self.sql_on_card("promoted preview", move |db| {
            db.execute("UPDATE tasks SET preview_image = ?, preview_retired_at = NULL, preview_retired_reason = NULL, updated_at = ? WHERE id = ?", [&path, &at, &id]).map(drop)
        })
    }
}

impl ev::ChatTexts for ReviewHost {
    fn readable_error_text(&self, raw: &str) -> String {
        error_text::readable_error_text(raw)
    }
    fn readable_answers(&self, raw: &str) -> String {
        topics_server_chat::resume::shared_open_questions::readable_answers(raw)
    }
    fn machine_row_sql(&self) -> String {
        MACHINE_ROW_SQL.to_string()
    }
}

impl ev::ChannelBridge for ReviewHost {
    fn channels_db_path(&self) -> PathBuf {
        let env = topics_server_shared::api::process_env();
        PathBuf::from(topics_server_shared::api::channels_db_path(&env, &self.0.ctx.home.to_string_lossy()))
    }
    fn card_threads(&self, card_id: &str) -> Vec<ev::CardThread> {
        let path = ev::ChannelBridge::channels_db_path(self);
        let flags = rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY;
        let Ok(db) = Connection::open_with_flags(path, flags) else { return Vec::new() };
        let rows = topics_server_agents::channels::card_threads(&db, card_id);
        rows.as_array().map(|rows| rows.iter().filter_map(|row| serde_json::from_value(row.clone()).ok()).collect()).unwrap_or_default()
    }
    async fn link_card_topic(&self, card_id: &str, topic_id: &str) -> ev::PortResult<()> {
        let sql = "UPDATE tasks SET channel_topic_id = ? WHERE id = ? AND channel_topic_id IS NULL";
        self.card_sql(sql, vec![Some(topic_id.into()), Some(card_id.into())]).await
    }
}

impl ev::ProofTools for ReviewHost {
    async fn diff_names(&self, cwd: &Path, base_ref: &str) -> Vec<String> {
        evidence_api::git_diff_names(cwd, base_ref, "HEAD").await
    }
    async fn screenshot(&self, _url: &str, _out: &Path, _width: u32, _quality: u8) -> ev::PortResult<bool> {
        refuse(CAPTURE)
    }
    async fn run_git(&self, cwd: &Path, args: &[String], timeout_ms: u64, identity: bool) -> ev::GitOutcome {
        let (cwd, args) = (cwd.to_path_buf(), args.to_vec());
        tokio::task::spawn_blocking(move || {
            let env = if identity { topics_server_files::exec::identity_env(&cwd) } else { Vec::new() };
            let args: Vec<&str> = args.iter().map(String::as_str).collect();
            let out = topics_server_worktrees::api::run_git(&cwd, &args, env, Duration::from_millis(timeout_ms));
            ev::GitOutcome { code: out.code, stderr: out.stderr }
        })
        .await
        .unwrap_or_else(|e| ev::GitOutcome { code: 1, stderr: e.to_string() })
    }
    fn log(&self, message: &str, error: Option<&str>) {
        eprintln!("{message} {}", error.unwrap_or_default());
    }
}

impl ev::DeliveryFiles for ReviewHost {
    /// `None`: no branch to ask about, or git could not say.
    async fn files(&self, task_id: &str, commit: &str) -> ev::PortResult<Option<Vec<String>>> {
        let (task_id, commit) = (task_id.to_string(), commit.to_string());
        self.desk(move |desk| {
            let repo = desk.delivery_ref(&task_id)?.repo_path;
            landing_files(Git::land(desk.runner().as_ref()), &repo, &commit, "main")
        })
        .await
    }
}

/// What only a running dispatcher knows, and none runs in this server.
const DRAIN: &str = "server-dispatcher::engine::Engine::drain_block (no dispatcher runs here)";
const FLOOR: &str = "server-dispatcher::engine::Engine::floor_verdict (no dispatcher runs here)";
const BUDGET: &str = "server-dispatcher::engine::Engine::budget_read (no dispatcher runs here)";
const PAUSED: &str = "server-tasks::TaskService::project_paused (this port carries no board)";

/// The drain is refused first, so the preview of an admission stays unanswered:
/// a missing ledger is not an empty one.
impl ev::AdmissionReadings for ReviewHost {
    type Cap = Value;
    fn drain_block(&self) -> ev::PortResult<Option<String>> {
        refuse(DRAIN)
    }
    fn frozen_count(&self) -> ev::PortResult<f64> {
        Ok(topics_server_metering::api::active_frozen_count() as f64)
    }
    fn floor_verdict(&self) -> ev::PortResult<Option<ev::FloorVerdict>> {
        refuse(FLOOR)
    }
    fn global_cap(&self) -> ev::PortResult<Value> {
        self.board()?.read(|svc| svc.get_global_cap()).map_err(|e| e.to_string())
    }
    fn counts_resources(&self, cap: &Value) -> bool {
        use topics_server_capacity::api::{cap_mode, CapMode};
        cap_mode(cap.get("mode").and_then(Value::as_str)) == CapMode::Resources
    }
    fn budget_verdict(&self, _cap: &Value) -> ev::PortResult<Option<ev::BudgetVerdict>> {
        refuse(BUDGET)
    }
    fn project_paused(&self) -> ev::PortResult<bool> {
        refuse(PAUSED)
    }
    fn memory_clause(&self, verdict: &ev::AdmissionVerdict, mem: &ev::MemoryUse) -> ev::PortResult<Option<String>> {
        let clause = topics_server_metering::api::memory_clause(verdict.blocked_by.as_deref(), verdict.cost_mem_gb, verdict.free_quota_mem_gb, mem.our_mem_gb, mem.usable_mem_gb);
        Ok(clause.map(str::to_string))
    }
}
