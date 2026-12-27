//! The chat door of the `agent` action over `server-chat` and the chat routes
//! (`server/schedule/agent-chat-door.ts` and its wiring in `boot/dispatch-prep.ts`).

use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::http::Method;
use serde_json::{json, Value};
use tokio::runtime::Handle;
use topics_server_chat::api::TurnLedger;
use topics_server_chat::checks::permission_policy::legacy_autonomy_for_policy;
use topics_server_chat::resume::ripresa_boot::{MAX_RESUME_ATTEMPTS, RESUME_WINDOW_MS};
use topics_server_chat::turn::shared_message_blob::decode_col;
use topics_server_chat::turn::turn_ledger::TurnSource;
use topics_server_chat_around::utils::slugify;
use topics_server_chat_around::utils::topics::{save_single_topic, topic_by_session_key};
use topics_server_chat_around::waiting_ask::waiting_ask_started_at;
use topics_server_core::js::iso_time;
use topics_server_core::rusqlite::types::{Value as Column, ValueRef};
use topics_server_core::rusqlite::Connection;
use topics_server_metering::schedule::card_action::{build_agent_job_topic, JobTopicInput};
use topics_server_metering::schedule::ports::{ChatReply, ChatRuntime, ScheduleHost, TurnStream};
use topics_server_prompt::service::PromptService;
use topics_server_shared::server::provider_hold::ProviderHolds;
use topics_server_shared::server::resend_count::resend_chain_of;

use super::ports::{project_path, registry_home};
use super::unsigned;
use crate::wire::chat::route;
use crate::App;

const MAX_ERROR_BODY: usize = 1024 * 1024;

pub struct Chat {
    pub app: Weak<App>,
    pub host: Arc<dyn ScheduleHost>,
}

/// The server and its runtime; the calls of the port block, on a blocking thread.
fn here(app: &Weak<App>) -> Result<(Arc<App>, Handle), String> {
    let app = app.upgrade().ok_or("the server is stopping")?;
    let handle = Handle::try_current().map_err(|e| e.to_string())?;
    Ok((app, handle))
}

fn wait_on<T>(handle: &Handle, work: impl std::future::Future<Output = T>) -> T {
    tokio::task::block_in_place(|| handle.block_on(work))
}

/// The streamed answer of a turn.
struct Stream {
    handle: Handle,
    body: Option<Body>,
}

impl TurnStream for Stream {
    fn read(&mut self, wait_ms: u64) -> bool {
        let Some(body) = self.body.as_mut() else { return true };
        let wait = Duration::from_millis(wait_ms);
        let started = Instant::now();
        // A future dropped by the clock loses nothing: the frame stays in the body.
        let over = wait_on(&self.handle, async {
            tokio::time::timeout(wait, async {
                while started.elapsed() < wait {
                    match route::next_chunk(body).await {
                        Ok(Some(_)) => {}
                        Ok(None) => return true,
                        Err(error) => {
                            eprintln!("[schedule:agent] the stream of a turn broke: {error}");
                            return true;
                        }
                    }
                }
                false
            })
            .await
            .unwrap_or(false)
        });
        if over {
            self.body = None;
        }
        over
    }
}

impl Drop for Stream {
    fn drop(&mut self) {
        // An unfinished body is read out on a task of its own: cancelling it would end the turn.
        if let Some(body) = self.body.take() {
            self.handle.spawn(route::drain(body));
        }
    }
}

/// A call to the server's own routes that nobody waits for.
fn send_and_forget(app: &Weak<App>, what: &'static str, method: Method, path: String, body: Value) {
    let (app, handle) = match here(app) {
        Ok(found) => found,
        Err(error) => return eprintln!("[schedule] {what} not sent: {error}"),
    };
    let runtime = handle.clone();
    handle.spawn_blocking(move || match runtime.block_on(route::send(&app, method, &path, body.to_string())) {
        Ok(response) if !response.status().is_success() => eprintln!("[schedule] {what} refused: {}", response.status()),
        Ok(_) => {}
        Err(error) => eprintln!("[schedule] {what} failed: {error}"),
    });
}

/// `encodeURIComponent`, for an id in a path.
fn segment(id: &str) -> String {
    id.bytes()
        .map(|b| if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) { char::from(b).to_string() } else { format!("%{b:02X}") })
        .collect()
}

fn text(value: &Column) -> Option<String> {
    decode_col(ValueRef::from(value)).unwrap_or_else(|error| {
        eprintln!("[schedule] a message column does not decompress: {error}");
        None
    })
}

impl ChatRuntime for Chat {
    fn post(&self, path: &str, body: &Value) -> Result<ChatReply, String> {
        let (app, handle) = here(&self.app)?;
        let response = wait_on(&handle, route::post(&app, path, body.to_string()))?;
        let status = response.status().as_u16();
        if response.status().is_success() {
            let stream: Box<dyn TurnStream> = Box::new(Stream { handle, body: Some(response.into_body()) });
            return Ok(ChatReply { status, code: None, stream: Some(stream) });
        }
        let bytes = wait_on(&handle, axum::body::to_bytes(response.into_body(), MAX_ERROR_BODY)).unwrap_or_default();
        let code = serde_json::from_slice::<Value>(&bytes).ok().and_then(|b| b["code"].as_str().map(str::to_string));
        Ok(ChatReply { status, code, stream: None })
    }

    fn abort(&self, session_key: &str) {
        let body = json!({ "sessionKey": session_key, "cause": "wall-clock" });
        send_and_forget(&self.app, "the stop of a turn", Method::POST, "/api/chat/abort".into(), body);
    }

    fn take_place(&self, session_key: &str) -> bool {
        let Some(app) = self.app.upgrade() else { return false };
        let Ok((_, handle)) = here(&self.app) else { return false };
        let _runtime = handle.enter();
        crate::wire::turn_ceiling::take_place(&app, session_key)
    }

    fn turn_live(&self, session_key: &str) -> bool {
        let Some(app) = self.app.upgrade() else { return true };
        let (Some(prompt), Some(ledger)) = (app.services.find::<PromptService>(), app.services.find::<Mutex<TurnLedger>>()) else {
            // Unknown is not "closed": nothing is judged.
            eprintln!("[schedule] the live turns cannot be read, {session_key} is taken as busy");
            return true;
        };
        if prompt.streams().is_streaming(session_key).is_some() {
            return true;
        }
        let open = super::lock(&ledger).is_open(session_key, &[TurnSource::Boot]);
        open
    }

    fn create_chat(&self, name: &str, project_id: Option<&str>, agent_id: Option<&str>) -> Result<String, String> {
        let (app, handle) = here(&self.app)?;
        let agents = match agent_id.filter(|a| !a.is_empty()) {
            Some(_) => {
                let home = app.ctx.home.clone();
                let expand = |path: &str| match path.strip_prefix('~') {
                    Some(rest) if rest.is_empty() || rest.starts_with('/') => format!("{}{rest}", home.display()),
                    _ => path.to_string(),
                };
                let found = topics_server_prompt::agents::read_agents(&registry_home(&home), expand)?;
                found.into_iter().map(|a| (a.id, a.workspace)).collect()
            }
            None => Vec::new(),
        };
        let project = project_id.map(str::to_string);
        let path = app.ctx.db.read_blocking(move |db| Ok(project_path(db, project.as_deref()))).map_err(|e| e.to_string())?;
        let input = JobTopicInput { name, project_id, agent_id };
        let topic = build_agent_job_topic(&input, &agents, path.as_deref(), &slugify(name), &self.host.new_id(), &iso_time(self.host.now_ms()))?;
        let session = topic["sessionKey"].as_str().unwrap_or_default().to_string();
        let row = topic.clone();
        wait_on(&handle, app.ctx.db.write(move |db| save_single_topic(db, &row))).map_err(|e| e.to_string())?;
        app.ctx.events.publish(json!({ "type": "topic:created", "topic": topic }));
        Ok(session)
    }

    fn too_loose(&self, db: &Connection, job_id: &str, session_key: &str) -> bool {
        unsigned::chat_is_looser(db, job_id, session_key)
    }

    // On the engine's own connection: it may be inside the transaction of the run.
    fn pin_chat(&self, db: &Connection, job_id: &str, session_key: &str) -> Result<(), String> {
        let path: Option<String> = db.query_row("SELECT project_path FROM topics WHERE session_key = ?", [session_key], |r| r.get(0)).map_err(|e| e.to_string())?;
        let Some(policy) = unsigned::agent_chat_pin(db, job_id, path.as_deref()) else { return Ok(()) };
        let sql = "UPDATE topics SET permission_policy = ?, autonomy_level = ? WHERE session_key = ?";
        db.execute(sql, [policy, legacy_autonomy_for_policy(policy), session_key]).map(drop).map_err(|e| e.to_string())
    }

    fn archive_chat(&self, session_key: &str) {
        let Some(app) = self.app.upgrade() else { return };
        let key = session_key.to_string();
        let found = app.ctx.db.read_blocking(move |db| topic_by_session_key(db, &super::ports::Topics, &key));
        match found {
            Ok(Some(topic)) => {
                let Some(id) = topic["id"].as_str() else { return };
                let path = format!("/api/topics/{}", segment(id));
                send_and_forget(&self.app, "the archiving of a job's chat", Method::DELETE, path, json!({ "archived": true }));
            }
            Ok(None) => {}
            Err(error) => eprintln!("[schedule] the chat of {session_key} is not archived: {error}"),
        }
    }

    fn has_open_question(&self, db: &Connection, session_key: &str) -> bool {
        let rows = (|| -> topics_server_core::rusqlite::Result<Vec<(Column, Column)>> {
            db.prepare("SELECT tool_calls, blocks FROM messages WHERE session_key = ? ORDER BY rowid DESC LIMIT 6")?
                .query_map([session_key], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect()
        })();
        rows.is_ok_and(|rows| {
            rows.iter().any(|(calls, blocks)| waiting_ask_started_at(text(calls).as_deref(), text(blocks).as_deref(), Some(0.0), false).is_some())
        })
    }

    fn resend_attempts(&self, db: &Connection, session_key: &str, message_id: &str) -> Option<i64> {
        match resend_chain_of(db, session_key, message_id) {
            Ok(chain) => chain.map(|c| c.attempts as i64),
            Err(error) => {
                eprintln!("[schedule] the resends of {session_key} cannot be read: {error}");
                None
            }
        }
    }

    fn decode_column(&self, column: &Column) -> Option<String> {
        text(column)
    }

    fn brake_window(&self, provider_key: &str) -> Option<String> {
        let Some(holds) = self.app.upgrade()?.services.find::<ProviderHolds>() else {
            static SAID: std::sync::Once = std::sync::Once::new();
            SAID.call_once(|| eprintln!("[schedule] not wired: server-shared::ProviderHolds (nobody installs it), no budget holds an agent job back"));
            return None;
        };
        let brake = holds.dispatch_brakes(self.host.now_ms() as f64).into_iter().find(|b| b.provider == provider_key)?;
        serde_json::to_value(brake.window).ok()?.as_str().map(str::to_string)
    }

    fn resume_limits(&self) -> (i64, i64) {
        (RESUME_WINDOW_MS as i64, MAX_RESUME_ATTEMPTS)
    }
}
