//! `ContextPorts`: what the assembly reads from the other areas.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock, PoisonError, Weak};

use serde_json::{json, Value};
use topics_server_agents_around::machine::broad_cwd::is_broad_cwd;
use topics_server_chat::checks::global_orchestrator_session as orchestrator;
use topics_server_chat::api::open_questions;
use topics_server_chat::checks::topics_agent_prompt;
use topics_server_chat::external::chat_tools;
use topics_server_chat_around::goals;
use topics_server_chat_around::ports::ProjectDirPorts;
use topics_server_chat_around::utils::paths::KnownDirs;
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};
use topics_server_core::{js, Db};
use topics_server_core::chat_evidence;
use topics_server_prompt::ports::{ContextPorts, SourceFile, TopicView};
use topics_server_providers::registry::snapshot::SnapshotManager;
use topics_server_shared::server::instance_files::{instance_entry_path, InstanceDirs, TOPIC_MEMORY};
use topics_server_shared::server::{native_parity, slash_command_source};
use topics_server_shared::services::app_settings::{get_app_settings, resolve_output_language};
use topics_server_shared::services::project_path_resolver::scan_workspace_projects;
use topics_server_system_around::product::ports::ProjectDirSources;
use topics_server_system_around::product::projects::{known_project_dirs, topic_project_paths_of};

use crate::wire::capacity::peaks::app_data_dir;
use crate::wire::chat_around::AskPictures;
use crate::App;

pub(super) struct Context {
    app: Weak<App>,
    /// A pool of its own: these reads happen while the caller holds a connection
    /// of `ctx.db`, and a full pool would wait on itself.
    reads: OnceLock<Db>,
    dirs: Mutex<KnownDirs>,
}

impl Context {
    pub(super) fn new(app: Weak<App>) -> Self {
        Self { app, reads: OnceLock::new(), dirs: Mutex::default() }
    }

    fn app(&self) -> Option<std::sync::Arc<App>> {
        super::upgrade(&self.app)
    }

    fn reads(&self) -> Option<&Db> {
        if self.reads.get().is_none() {
            let path = self.app()?.ctx.db.read_blocking(|db| Ok(db.path().map(PathBuf::from))).ok().flatten()?;
            let _ = self.reads.set(Db::new(Some(path), []));
        }
        self.reads.get()
    }

    fn read<T: Default>(&self, query: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> T {
        match self.reads().map(|db| db.read_blocking(query)) {
            Some(Ok(value)) => value,
            Some(Err(error)) => {
                eprintln!("[Context] read failed: {error}");
                T::default()
            }
            None => T::default(),
        }
    }

    fn topic(&self, column: &'static str, value: &str) -> Option<TopicView> {
        self.read(|db| topic_view(db, column, value))
    }

    fn home(&self) -> String {
        self.app().map(|a| a.ctx.home.to_string_lossy().into_owned()).unwrap_or_default()
    }
}

/// `column` is a column of `topics`, never caller text.
pub(super) fn topic_view(db: &Connection, column: &str, value: &str) -> rusqlite::Result<Option<TopicView>> {
    let row = db
        .query_row(
            &format!("SELECT id, name, session_key, model, project_path, worktree_id, system_prompt, mcp_policy, fast_mode FROM topics WHERE {column} = ? LIMIT 1"),
            [value],
            |r| {
                let text = |i: usize| -> rusqlite::Result<Option<String>> { Ok(r.get::<_, Option<String>>(i)?.filter(|v| !v.is_empty())) };
                Ok(TopicView {
                    id: r.get::<_, Option<String>>(0)?.unwrap_or_default(),
                    name: r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                    session_key: r.get::<_, Option<String>>(2)?.unwrap_or_default(),
                    model: text(3)?,
                    project_path: text(4)?,
                    worktree_id: text(5)?,
                    system_prompt: text(6)?,
                    mcp_policy: text(7)?,
                    fast_mode: r.get::<_, Option<i64>>(8)?.unwrap_or(0) != 0,
                    ..TopicView::default()
                })
            },
        )
        .optional()?;
    let Some(mut topic) = row else { return Ok(None) };
    let list = |sql: &str| -> rusqlite::Result<Vec<String>> { db.prepare(sql)?.query_map([&topic.id], |r| r.get(0))?.collect() };
    topic.context_files = list("SELECT file_path FROM topic_context_files WHERE topic_id = ?")?;
    topic.pinned_messages = list("SELECT message_id FROM topic_pinned_messages WHERE topic_id = ?")?;
    topic.disabled_context_sources = list("SELECT source_id FROM topic_disabled_sources WHERE topic_id = ?")?;
    Ok(Some(topic))
}

/// The sources of `knownProjectDirs`, read from the database and the data folder.
struct Sources<'a> {
    context: &'a Context,
}

impl Sources<'_> {
    fn column(&self, sql: &str) -> Result<Vec<Value>, ()> {
        let db = self.context.reads().ok_or(())?;
        db.read_blocking(|db| db.prepare(sql)?.query_map([], |r| Ok(json!(r.get::<_, Option<String>>(0)?)))?.collect()).map_err(|_| ())
    }
}

impl ProjectDirSources for Sources<'_> {
    fn project_store_paths(&self) -> Result<Vec<Value>, ()> {
        self.column("SELECT path FROM projects")
    }
    fn topic_project_paths(&self) -> Result<Vec<Value>, ()> {
        let db = self.context.reads().ok_or(())?;
        Ok(db.read_blocking(topic_project_paths_of).map_err(|_| ())?.into_iter().map(Value::from).collect())
    }
    fn worktree_paths(&self) -> Result<Vec<Value>, ()> {
        self.column("SELECT abs_path FROM worktrees")
    }
    fn terminal_cwds(&self) -> Result<Vec<Value>, ()> {
        self.column("SELECT DISTINCT cwd FROM terminal_sessions")
    }
    fn ui_state_values(&self) -> Result<Vec<Value>, ()> {
        self.column("SELECT value FROM ui_state")
    }
    fn workspace_projects(&self) -> Result<Vec<String>, ()> {
        let workspace = topics_server_core::dirs::app_data_dir().join("workspace");
        Ok(scan_workspace_projects(&workspace.to_string_lossy()))
    }
    fn home_dir(&self) -> String {
        std::env::var("HOME").ok().filter(|h| !h.is_empty()).unwrap_or_else(|| self.context.home())
    }
    fn is_broad_cwd(&self, dir: &str, home: &str) -> bool {
        is_broad_cwd(dir, home)
    }
}

impl ProjectDirPorts for Context {
    fn known_project_dirs(&self) -> (Vec<PathBuf>, Vec<String>) {
        let mut inputs = Vec::new();
        let dirs = known_project_dirs(&Sources { context: self }, &mut inputs);
        (dirs, inputs)
    }
    fn ready_worktree_path(&self, worktree_id: &str) -> Option<String> {
        self.read(|db| db.query_row("SELECT abs_path FROM worktrees WHERE id = ? AND status = 'ready'", [worktree_id], |r| r.get(0)).optional())
    }
}

fn env() -> BTreeMap<String, String> {
    std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))).collect()
}

fn source(rules: native_parity::UserRules) -> SourceFile {
    SourceFile { path: rules.path, content: rules.content }
}

impl ContextPorts for Context {
    fn topic_by_session_key(&self, session_key: &str) -> Option<TopicView> {
        self.topic("session_key", session_key)
    }
    fn topic_by_id(&self, id: &str) -> Option<TopicView> {
        self.topic("id", id)
    }
    fn resolve_topic_cwd(&self, topic: &TopicView) -> Option<String> {
        let home = self.app()?.ctx.home.clone();
        let value = json!({ "worktreeId": topic.worktree_id, "projectPath": topic.project_path });
        let mut dirs = self.dirs.lock().unwrap_or_else(PoisonError::into_inner);
        dirs.resolve_topic_cwd(self, Some(&value), &home, js::now_ms()).map(|p| p.to_string_lossy().into_owned())
    }
    fn set_topic_browser_state(&self, topic_id: &str, state: &Value) -> Result<(), String> {
        let app = self.app().ok_or("server is stopping")?;
        let (id, state) = (topic_id.to_string(), state.clone());
        // Fire and forget: the caller is synchronous and Bun only logs a failure.
        let db = app.ctx.db.clone();
        tokio::runtime::Handle::try_current().map_err(|e| e.to_string())?.spawn(async move {
            let write = move |db: &Connection| {
                topics_server_chat_around::utils::topics::set_topic_browser_state(db, &id, Some(&state));
                Ok(())
            };
            if let Err(error) = db.write(write).await {
                eprintln!("[topics] setTopicBrowserState failed: {error}");
            }
        });
        Ok(())
    }
    fn evidence_folder(&self, topic_id: &str, session_key: &str) -> String {
        let Some(app) = self.app() else { return String::new() };
        self.read(|db| Ok(chat_evidence::evidence_folder_of_chat(db, &app_data_dir(&app), topic_id, session_key))).to_string_lossy().into_owned()
    }
    fn is_global_orchestrator(&self, session_key: &str) -> bool {
        self.read(|db| Ok(orchestrator::is_global_orchestrator_session(db, session_key)))
    }
    /// A database that cannot be read counts as a limited chat: the doubt never adds anything.
    fn is_limited_chat(&self, session_key: &str) -> bool {
        self.reads().and_then(|db| db.read_blocking(|db| Ok(chat_tools::is_limited_chat(db, session_key))).ok()).unwrap_or(true)
    }
    fn is_eligible_global_orchestrator(&self, session_key: &str) -> bool {
        self.read(|db| Ok(orchestrator::is_eligible_global_orchestrator_session(db, session_key)))
    }
    fn active_goal_context(&self, topic_id: &str) -> Result<Option<String>, String> {
        let db = self.reads().ok_or("no database")?;
        let goal = db.read_blocking(|db| Ok(goals::get_active_goal(db, topic_id).map_err(|e| e.to_string()))).map_err(|e| e.to_string())??;
        Ok(goals::goal_context_content(goal.as_ref()))
    }
    fn open_questions_context(&self, topic_id: &str) -> Result<Option<String>, String> {
        let db = self.reads().ok_or("no database")?;
        let questions = db
            .read_blocking(|db| Ok(open_questions::list_open_questions(db, &AskPictures, topic_id).map_err(|e| e.to_string())))
            .map_err(|e| e.to_string())??;
        Ok(open_questions::open_questions_context_content(&questions, js::now_ms() as i64))
    }
    fn goal_tools_hint(&self) -> String {
        goals::goal_tools_hint_content().to_string()
    }
    fn language_directive(&self) -> String {
        let language = self.read(|db| Ok(resolve_output_language(&get_app_settings(db))));
        topics_agent_prompt::language_directive(&language).to_string()
    }
    fn native_working_dir(&self, topic_cwd: Option<&str>) -> String {
        native_parity::native_working_dir(topic_cwd, &env(), &self.home())
    }
    fn claude_memory_index(&self, cwd: &str) -> Option<SourceFile> {
        native_parity::read_claude_memory_index(cwd, &self.home(), &env()).map(source)
    }
    fn user_rules(&self) -> Option<SourceFile> {
        native_parity::read_user_rules_source(&self.home()).map(source)
    }
    fn skills_block(&self) -> String {
        native_parity::skills_block(&self.home())
    }
    fn first_skill_dir(&self) -> Option<String> {
        slash_command_source::skill_dirs(&self.home()).into_iter().next()
    }
    fn topic_memory_dir(&self) -> String {
        let Some(app) = self.app() else { return String::new() };
        let paths = crate::wire::context::paths(&app);
        let text = |p: &std::path::Path| p.to_string_lossy().into_owned();
        let dirs = InstanceDirs {
            state_dir: Some(text(&paths.state_dir)),
            data_dir: Some(text(&app.ctx.data_dir)),
            app_data_dir: Some(text(&paths.app_data_dir)),
            secrets_dir: None,
        };
        instance_entry_path(&TOPIC_MEMORY, &dirs).unwrap_or_else(|error| {
            eprintln!("[Context] topic memory folder: {error}");
            String::new()
        })
    }
    /// The windows the providers declare, out of their snapshot.
    fn declared_window(&self, model: Option<&str>) -> Option<u64> {
        let model = model.filter(|m| !m.is_empty())?.to_lowercase();
        let snapshots = self.app()?.services.find::<SnapshotManager>()?;
        topics_server_context::slice::declared_windows(&snapshots.snapshot()).get(&model).copied()
    }
    fn home_dir(&self) -> String {
        self.home()
    }
}
