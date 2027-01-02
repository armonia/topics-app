//! `RunPorts` for the board.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::Value;
use topics_server_browser::{BrowserEngine, ChromiumEngine};
use topics_server_chat_around::utils::paths::is_path_allowed;
use topics_server_chat_around::utils::Roots;
use topics_server_core::rusqlite::{Connection, OptionalExtension};
use topics_server_prompt::service::PromptService;
use topics_server_providers::codex::models;
use topics_server_providers::registry::snapshot::SnapshotManager;
use topics_server_providers::registry::Registry;
use topics_server_providers::{ChatMessage, ChatRole, CompletionOptions};
use topics_server_review::evidence::api::{ask_local_files_verdict, LocalFilesModel};
use topics_server_shared::server::ask_user_bridge::AskUserBridge;
use topics_server_shared::server::provider_hold::ProviderHolds;
use topics_server_tasks_api::TasksApi;
use topics_server_tasks::ports::{BoardOwner, Completion, GitRun, ReplyTaken, RunPorts};
use topics_server_tasks::side::runs::ask_routing;
use topics_server_tasks::side::runs::auto_plan::CodingModel;
use topics_server_tasks::AddCommentArgs;

use super::around::not_wired;
use super::Board;
use crate::wire::review::ReviewHost;

/// `SPAWN_TIMEOUT.query` and `GIT_TIMEOUT_CODE`.
const GIT_DEADLINE: Duration = Duration::from_secs(30);
const GIT_TIMEOUT_CODE: i32 = 124;
/// `RESIDUE_SUBJECT`: the commit a prune makes of a dirty worktree is not a delivery.
const RESIDUE_SUBJECT: &str = "Residuo non committato, messo al sicuro dalla potatura"; // allow-italian: the commit subject git history carries

/// Exit code, standard output and error of a command, killed at its deadline.
pub(super) fn run_captured(command: &mut Command, stdin: Option<&str>, deadline: Duration) -> Result<(i32, String, String), String> {
    command.stdout(Stdio::piped()).stderr(Stdio::piped());
    if stdin.is_some() {
        command.stdin(Stdio::piped());
    }
    let mut child = command.spawn().map_err(|e| e.to_string())?;
    let feed = child.stdin.take().zip(stdin.map(str::to_string)).map(|(mut pipe, input)| {
        std::thread::spawn(move || {
            let _ = pipe.write_all(input.as_bytes());
        })
    });
    let drain = |mut pipe: Box<dyn Read + Send>| {
        std::thread::spawn(move || {
            let mut bytes = Vec::new();
            let _ = pipe.read_to_end(&mut bytes);
            String::from_utf8_lossy(&bytes).into_owned()
        })
    };
    let out = child.stdout.take().map(|p| drain(Box::new(p)));
    let err = child.stderr.take().map(|p| drain(Box::new(p)));
    let started = Instant::now();
    let code = loop {
        match child.try_wait().map_err(|e| e.to_string())? {
            Some(status) => break status.code().unwrap_or(1),
            None if started.elapsed() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                // A grandchild may still hold the pipes: the readers are left behind.
                return Ok((GIT_TIMEOUT_CODE, String::new(), "timeout".into()));
            }
            None => std::thread::sleep(Duration::from_millis(5)),
        }
    };
    if let Some(feed) = feed {
        let _ = feed.join();
    }
    let text = |reader: Option<std::thread::JoinHandle<String>>| reader.and_then(|r| r.join().ok()).unwrap_or_default();
    Ok((code, text(out), text(err)))
}

pub(super) fn run_bounded(command: &mut Command, stdin: Option<&str>, deadline: Duration) -> Option<(i32, String)> {
    run_captured(command, stdin, deadline).ok().map(|(code, out, _)| (code, out))
}

fn ref_name(name: &str) -> String {
    if name.starts_with("origin/") {
        format!("refs/remotes/{name}")
    } else if name.starts_with("refs/") {
        name.to_string()
    } else {
        format!("refs/heads/{name}")
    }
}

fn lines(out: &str) -> Vec<String> {
    out.split('\n').map(str::trim).filter(|l| !l.is_empty()).map(str::to_string).collect()
}

/// `decodeURIComponent`; a broken escape keeps the text.
fn decoded(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let hex = |at: usize| bytes.get(at).and_then(|b| (*b as char).to_digit(16));
        match (bytes[i], hex(i + 1), hex(i + 2)) {
            (b'%', Some(h), Some(l)) => {
                out.push((h * 16 + l) as u8);
                i += 3;
            }
            (b, ..) => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8(out).unwrap_or_else(|_| text.to_string())
}

impl RunPorts for Board {
    fn run_git(&self, cwd: &str, args: &[&str], stdin: Option<&str>) -> GitRun {
        let mut command = Command::new("git");
        command.arg("-C").arg(cwd).args(args).stdin(Stdio::null());
        match run_captured(&mut command, stdin, GIT_DEADLINE) {
            Ok((code, stdout, _)) => GitRun { code, stdout },
            Err(error) => {
                eprintln!("[tasks] git: {error}");
                GitRun { code: 1, stdout: String::new() }
            }
        }
    }

    /// `listOwnCommits`: newest first; `None` when git cannot say.
    fn list_own_commits(&self, repo: &str, branch: &str, main_ref: &str) -> Option<Vec<String>> {
        let others = self.other_local_branches(repo, branch, main_ref)?;
        let range = format!("{}..{}", ref_name(main_ref), ref_name(branch));
        let grep = format!("--grep={RESIDUE_SUBJECT}");
        let mut args = vec!["rev-list", "--fixed-strings", &grep, "--invert-grep", &range];
        // Through stdin: a thousand refs do not fit in argv everywhere.
        let excluded: String = others.iter().map(|r| format!("^{}\n", ref_name(r))).collect();
        if !others.is_empty() {
            args.push("--stdin");
        }
        let run = self.run_git(repo, &args, (!others.is_empty()).then_some(excluded.as_str()));
        (run.code == 0).then(|| lines(&run.stdout))
    }

    fn other_local_branches(&self, repo: &str, branch: &str, main_ref: &str) -> Option<Vec<String>> {
        let opts = topics_server_worktrees::api::OwnCommitsOptions { main_ref, others: None, own_refs: &[], own_ref_prefixes: &[] };
        topics_server_worktrees::api::other_local_branches(std::path::Path::new(repo), branch, &opts)
    }

    /// `previewTypeOf` of `shared/preview-kind.ts`.
    fn preview_mime(&self, path: &str) -> Option<String> {
        let name = &path[path.rfind('/').map_or(0, |i| i + 1)..];
        let dot = name.rfind('.').filter(|d| *d > 0)?;
        let mime = match name[dot + 1..].to_lowercase().as_str() {
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "gif" => "image/gif",
            "webp" => "image/webp",
            "avif" => "image/avif",
            "bmp" => "image/bmp",
            "ico" => "image/x-icon",
            "svg" => "image/svg+xml",
            "md" | "markdown" => "text/markdown; charset=utf-8",
            _ => return None,
        };
        Some(mime.into())
    }

    fn workspace_twin_context_id(&self, context_id: &str) -> String {
        topics_server_prompt::agents::workspace_twin_context_id(context_id)
    }

    fn task_tab_context_id_of(&self, context_id: &str) -> String {
        topics_server_prompt::agents::task_tab_context_id_of(context_id).to_string()
    }

    fn is_provider_error(&self, text: &str) -> bool {
        text.trim().get(..6).is_some_and(|head| head.eq_ignore_ascii_case("error:"))
    }

    /// `askImagePath`: a plain path, a `file://` URL or an `/api/media?path=` link.
    fn ask_image_path(&self, image: &str) -> String {
        let raw = image.trim();
        if let Some(rest) = raw.strip_prefix("file://") {
            let path = decoded(rest);
            let b = path.as_bytes();
            let drive = b.len() > 3 && b[0] == b'/' && b[1].is_ascii_alphabetic() && b[2] == b':' && matches!(b[3], b'/' | b'\\');
            return if drive { path[1..].to_string() } else { path };
        }
        if let Some((_, query)) = raw.split_once("/api/media?") {
            let query = query.split('#').next().unwrap_or("");
            // The last `path=` wins, as the greedy match of Bun.
            if let Some(path) = query.split('&').filter_map(|p| p.strip_prefix("path=")).filter(|p| !p.is_empty()).last() {
                return decoded(path);
            }
        }
        raw.to_string()
    }

    fn provider_snapshot(&self) -> Value {
        let Some(manager) = self.find::<SnapshotManager>() else {
            not_wired("server-providers::registry::snapshot::SnapshotManager");
            return Value::Null;
        };
        manager.snapshot()
    }

    fn codex_models(&self) -> Vec<CodingModel> {
        let cache = models::codex_home(|name| std::env::var(name).ok()).join("models_cache.json");
        models::read_models(&cache)
            .into_iter()
            .map(|m| CodingModel { provider: "codex".into(), slug: m.slug, description: m.description, default_effort: m.default_effort, efforts: m.efforts })
            .collect()
    }

    fn is_provider_held(&self, provider: &str) -> bool {
        let Some(holds) = self.find::<ProviderHolds>() else {
            not_wired("server-shared::ProviderHolds::is_provider_held");
            return false;
        };
        holds.is_provider_held(provider, holds.now())
    }

    fn provider_hold_key(&self, provider: &str) -> String {
        topics_server_providers::registry::small::provider_hold_key(provider).unwrap_or("").to_string()
    }

    fn claude_early_stop(&self) -> bool {
        let Some(holds) = self.find::<ProviderHolds>() else {
            not_wired("server-shared::ProviderHolds::claude_early_stop");
            return false;
        };
        holds.claude_early_stop(holds.now(), None).is_some()
    }

    fn claude_model_generations(&self, models: &[String]) -> HashMap<String, bool> {
        let read = topics_server_claude_code::provider::models::claude_model_generations(models);
        read.into_iter().map(|(model, read)| (model, read["generation"] == "current")).collect()
    }

    fn claude_family(&self, model: &str) -> Option<String> {
        topics_server_claude_code::provider::models::family_of(model)
    }

    fn complete(&self, request: &Completion) -> Result<String, String> {
        if Board::writing() {
            return Err("a completion cannot be asked inside a write of the board".into());
        }
        let Some(registry) = self.find::<Registry>() else { return Err(not_wired("server-providers::registry::Registry::get")) };
        let provider = registry.get(Some(&request.provider))?;
        if !provider.connected() {
            return Err(format!("{} is not connected", request.provider));
        }
        let message = ChatMessage { role: ChatRole::User, content: request.prompt.clone() };
        let options = CompletionOptions {
            model: Some(request.model.clone()),
            reasoning_effort: request.reasoning_effort.clone(),
            timeout_ms: request.timeout_ms,
            isolated: Some(request.isolated),
            purpose: Some(request.purpose.to_string()),
            ..Default::default()
        };
        let answer = self.wait(provider.complete(vec![message], options)).ok_or("no runtime for a completion")?.map_err(|e| e.to_string())?;
        match answer.error {
            Some(error) => Err(error),
            None => Ok(answer.content),
        }
    }

    fn local_files_verdict(&self, text: &str, description: Option<&str>, judge: &Completion) -> Option<bool> {
        if Board::writing() {
            return None;
        }
        let Some(host) = self.find::<ReviewHost>() else {
            not_wired("server-review::evidence::api::ask_local_files_verdict (no ReviewHost)");
            return None;
        };
        let with = LocalFilesModel { provider: &judge.provider, model: &judge.model, effort: judge.reasoning_effort.as_deref() };
        self.wait(ask_local_files_verdict(&*host, text, description, with))?
    }

    fn mark_system_chat(&self, db: &Connection, topic_id: &str, kind: &str) {
        self.mark_chat(db, topic_id, kind);
    }

    /// The tasks router's listener: what the run left behind in its worktree.
    fn attempt_finished(&self, attempt: &Value) {
        let attempt = attempt.clone();
        self.detach("run leftovers", move |board| match board.find::<TasksApi>() {
            Some(api) => {
                if let Err(error) = api.attempt_finished(&attempt) {
                    eprintln!("[run-leftovers] {}", error.message);
                }
            }
            None => {
                not_wired("server-tasks-api::TasksApi::attempt_finished");
            }
        });
    }

    /// `boardTaskForSession`: the card of a task's chat, or of a child of it.
    fn board_task_for_session(&self, db: &Connection, session_key: &str) -> Option<BoardOwner> {
        let by_key = |key: &str, is_child: bool| {
            db.query_row(
                "SELECT id, project_id FROM tasks WHERE assigned_topic_id IS NOT NULL AND archived = 0 \
                 AND (?1 = 'topic:' || substr(assigned_topic_id, 1, 8) OR ?1 = 'topic:' || assigned_topic_id) LIMIT 1",
                [key],
                |r| Ok(BoardOwner { task_id: r.get(0)?, project_id: r.get(1)?, is_child }),
            )
            .optional()
            .map_err(|e| eprintln!("[tasks] board task of a session: {e}"))
            .ok()
            .flatten()
        };
        if session_key.starts_with("topic:") {
            return by_key(session_key, false);
        }
        let parent: String = db
            .query_row("SELECT parent_session_key FROM terminal_sessions WHERE id = ?", [session_key], |r| r.get::<_, Option<String>>(0))
            .optional()
            .ok()
            .flatten()
            .flatten()?;
        parent.starts_with("topic:").then(|| by_key(&parent, true)).flatten()
    }

    fn has_pending_ask(&self, session_key: &str) -> bool {
        let Some(asks) = self.find::<AskUserBridge>() else {
            not_wired("server-shared::AskUserBridge::has_pending_ask");
            return false;
        };
        asks.has_pending_ask(session_key)
    }

    fn cancel_ask(&self, session_key: &str, reason: &str) {
        let Some(asks) = self.find::<AskUserBridge>() else {
            not_wired("server-shared::AskUserBridge::cancel_ask");
            return;
        };
        asks.cancel_ask(session_key, Some(reason));
    }

    fn ask_comment(&self, comment: Value) -> Option<String> {
        if Board::writing() {
            // The id has to come back now, and the writer is this thread's.
            eprintln!("[tasks] ask_comment called inside a write: the question was not written");
            return None;
        }
        let text = |key: &str| comment[key].as_str().map(str::to_string);
        let media: Vec<String> = comment["media"].as_array().into_iter().flatten().filter_map(Value::as_str)
            .filter(|path| self.allows_media(path))
            .map(str::to_string)
            .collect();
        let message_id = text("sessionKey").and_then(|key| {
            let prompt = self.find::<PromptService>()?;
            let streaming = prompt.streams().is_streaming(&key).map(|s| s.message_id.clone());
            streaming
        });
        let args = AddCommentArgs {
            task_id: text("taskId")?,
            author: "agent".into(),
            content: text("content")?,
            project_id: text("projectId"),
            question_options: comment["options"].as_array().map(|o| o.iter().filter_map(Value::as_str).map(str::to_string).collect()),
            media: (!media.is_empty()).then_some(media),
            message_id,
            ..Default::default()
        };
        let (task_id, project_id) = (args.task_id.clone(), args.project_id.clone());
        let board = std::sync::Arc::new(self.detached());
        let again = comment["again"].as_bool() == Some(true);
        let write = move |svc: &topics_server_tasks::TaskService| if again { svc.add_comment_again(&args) } else { svc.add_comment(&args) };
        let written = board.write(write).map_err(|e| eprintln!("[tasks] ask comment: {e}")).ok()?;
        if let Ok(Some(detail)) = self.read(|svc| svc.get(&task_id, project_id.as_deref())) {
            self.app.ctx.events.publish(serde_json::json!({ "type": "task:updated", "projectId": project_id, "task": detail.task }));
        }
        Some(written.id)
    }

    fn ask_deliver(&self, session_key: &str, answers: Value) -> Result<bool, String> {
        let Some(asks) = self.find::<AskUserBridge>() else { return Err(not_wired("server-shared::AskUserBridge::deliver_answer")) };
        Ok(asks.deliver_answer(session_key, answers, Default::default()))
    }

    fn holds_answer(&self, session_key: &str) -> bool {
        self.find::<AskUserBridge>().is_some_and(|asks| asks.holds_answer(session_key))
    }

    fn take_reply(&self, comment_id: &str) -> ReplyTaken {
        let now = topics_server_core::js::iso_time(topics_server_core::js::now_ms());
        let taken = self.app.ctx.db.write_blocking(|db| ask_routing::take_for_asker(db, comment_id, &now));
        // Not written: treated as given away, and the question is asked again.
        taken.map_err(|e| eprintln!("[tasks] reply taken: {e}")).unwrap_or(ReplyTaken::Before)
    }

    fn broadcast(&self, frame: Value) {
        self.app.ctx.events.publish(frame);
    }

    fn destroy_browser_context(&self, context_id: &str) {
        let engine = self.find::<ChromiumEngine>();
        let (Some(engine), Some(runtime)) = (engine, self.runtime()) else {
            not_wired(&format!("server-browser::BrowserEngine::destroy_context ({context_id})"));
            return;
        };
        let id = context_id.to_string();
        runtime.spawn(async move {
            if engine.destroy_context(&id).await.is_err() {
                eprintln!("[tasks] browser context {id} was not destroyed");
            }
        });
    }

    fn log(&self, message: &str) {
        eprintln!("{message}");
    }
}

impl Board {
    /// Only paths the media route serves are attached.
    pub(crate) fn allows_media(&self, path: &str) -> bool {
        !path.is_empty() && is_path_allowed(path, &self.media_roots())
    }

    /// The folders `createAppContext` allows media from.
    fn media_roots(&self) -> Roots {
        use topics_server_core::dirs;
        let state = dirs::state_dir(&self.app.root);
        let context = state.join("context-files");
        Roots::new(&state, context, dirs::app_data_dir(), dirs::topics_home(), dirs::home(), None)
    }
}
