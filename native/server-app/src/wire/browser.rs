//! `native/server-browser` in the server without Bun: the engine, `/ws/browser`
//! and the native panes.

pub(crate) mod pages;

use std::sync::{Arc, Weak};

use axum::Router;
use serde_json::{json, Value};
use topics_server_browser::remote_pc::RemotePc;
use topics_server_browser::service::{contexts_to_warm, restore_cap, ChromiumEngine};
use topics_server_browser::socket::{serve, webrtc_sidecar, ChromiumPane, PaneHub};
use topics_server_browser::state::StateStore;
use topics_server_browser::{slice, BrowserEngine, CreateOptions, EngineHooks, Viewport};
use topics_server_browser_api::{EngineSupport, PanesHandle};
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};
use topics_server_core::{dirs, Ctx, Db};
use topics_server_shared::server::low_priority::is_agent_workspace;

use crate::App;

/// `resolveContextTopic`: session key prefix, full id, `browserState.contextId`, id prefix.
fn context_topic(db: &Connection, context: &str) -> rusqlite::Result<Option<String>> {
    let one = |sql: &str, value: &str| db.query_row(sql, [value], |r| r.get::<_, String>(0)).optional();
    let prefix = |id: &str| id.chars().take(8).collect::<String>();
    if let Some(id) = one("SELECT id FROM topics WHERE session_key = ? LIMIT 1", &format!("topic:{context}"))? {
        if prefix(&id) == context {
            return Ok(Some(id));
        }
    }
    if let Some(id) = one("SELECT id FROM topics WHERE id = ?", context)? {
        return Ok(Some(id));
    }
    if let Some(id) = topics_server_prompt::api::find_topic_id_by_browser_context_id(db, context)? {
        return Ok(Some(id));
    }
    if context.chars().count() != 8 {
        return Ok(None);
    }
    one("SELECT id FROM topics WHERE substr(id, 1, 8) = ? LIMIT 1", context)
}

/// The `onNavigate` hook: the last URL, on the topic that owns the context.
fn persist_navigation(ctx: &Ctx, context: &str, url: &str, viewport: Viewport) {
    let (db, context, url) = (ctx.db.clone(), context.to_owned(), url.to_owned());
    tokio::spawn(async move {
        let id = context.clone();
        let saved = db
            .write(move |c| {
                let Some(topic) = context_topic(c, &id)? else { return Ok(()) };
                let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
                let state = json!({ "url": url, "contextId": id, "lastActiveAt": now, "viewport": { "width": viewport.width, "height": viewport.height } });
                topics_server_chat_around::utils::topics::set_topic_browser_state(c, &topic, Some(&state));
                Ok(())
            })
            .await;
        if let Err(error) = saved {
            eprintln!("[server] onNavigate persist failed for {context}: {error}");
        }
    });
}

/// `resolveBrowserContextOwner` and `agentOwnerTest`: the chat of the context is one the board
/// dispatched, or works in a folder carved for agents. An owner nobody can read is a person's.
fn belongs_to_an_agent(db: &Db, context: &str) -> bool {
    let id = context.to_owned();
    db.read_blocking(move |c| {
        let Some(topic) = context_topic(c, &id)? else { return Ok(false) };
        let row = c
            .query_row("SELECT session_key, project_path FROM topics WHERE id = ?", [topic], |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?)))
            .optional()?;
        let Some((session_key, cwd)) = row else { return Ok(false) };
        let dispatched = match session_key.filter(|k| !k.is_empty()) {
            Some(key) => c.query_row(
                "SELECT EXISTS(SELECT 1 FROM topics t JOIN tasks k ON k.assigned_topic_id = t.id WHERE t.session_key = ?1)
                     OR EXISTS(SELECT 1 FROM topics t JOIN task_attempts a ON a.topic_id = t.id JOIN tasks k ON k.id = a.task_id WHERE t.session_key = ?1)",
                [key],
                |r| r.get::<_, bool>(0),
            )?,
            None => false,
        };
        let home = dirs::home().to_string_lossy().into_owned();
        Ok(dispatched || cwd.is_some_and(|cwd| !cwd.is_empty() && is_agent_workspace(&cwd, None, &home)))
    })
    .unwrap_or(false)
}

fn hooks(app: &Arc<App>, hub: &Arc<PaneHub>) -> EngineHooks {
    let (viewers, before, watched, rebuilt) = (hub.clone(), hub.clone(), hub.clone(), hub.clone());
    let (seen, owners) = (hub.clone(), app.ctx.db.clone());
    let ctx: Ctx = app.ctx.clone();
    // The routes' crate is installed after this one: looked up when a hook fires.
    let support = |registry: &Weak<App>| registry.upgrade().and_then(|app| app.services.find::<EngineSupport>());
    let (destroyed, resolving) = (Arc::downgrade(app), Arc::downgrade(app));
    let refuse = EngineHooks::default().resolve_url;
    EngineHooks {
        broadcast: Arc::new(move |context, message| viewers.broadcast(context, &message)),
        on_navigate: Arc::new(move |context, url, viewport| persist_navigation(&ctx, context, url, viewport)),
        // A context recreated under the same id must not act on the old refs.
        on_destroy: Arc::new(move |context| {
            if let Some(support) = support(&destroyed) {
                (support.forget_context)(context);
            }
        }),
        // Without the routes there is no media allowlist: local files are refused.
        resolve_url: Arc::new(move |url| match support(&resolving) {
            Some(support) => (support.resolve_url)(url),
            None => refuse(url),
        }),
        rewrite_dom_event: Arc::new(topics_server_agents_around::api::rewrite_dom_event_resources),
        is_watched: Arc::new(move |context| watched.is_watched(context)),
        is_agents: Arc::new(move |context| !seen.is_watched(context) && belongs_to_an_agent(&owners, context)),
        on_rebuilt: Arc::new(move |context| rebuilt.reattach_viewers(context)),
        before_open: Arc::new(move |context| {
            let hub = before.clone();
            Box::pin(async move { hub.before_context(&context).await })
        }),
    }
}

pub fn install(app: &Arc<App>) {
    let hub = PaneHub::new(StateStore::new(app.ctx.data_dir.clone()), webrtc_sidecar(&app.root));
    // A revoked device loses its browser sockets.
    hub.watch_devices(app.ctx.db.clone());
    // The one engine of the process; it sweeps the orphans of a dead server.
    let engine = slice::engine(&app.ctx, hooks(app, &hub), RemotePc::from_env(&app.root));
    hub.attach(Arc::new(ChromiumPane::new(engine.clone(), slice::engine_registry())));
    pages::install(app, &hub);
    app.services.put(engine);
    app.services.put(Arc::new(PanesHandle(hub.clone())));
    app.services.put(hub);
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    serve::router(app.services.get::<PaneHub>())
}

pub fn start(app: &Arc<App>) {
    app.services.get::<PaneHub>().start_heartbeat();
    pages::start(app);
    let cap = restore_cap(|name| std::env::var(name).ok());
    if cap > 0 {
        tokio::spawn(warm_pages(app.clone(), cap));
    }
}

/// The context and viewport of every topic, as `restoreAllContexts` reads them.
fn topic_contexts(db: &Connection) -> rusqlite::Result<Vec<(String, Option<Viewport>)>> {
    let mut rows = db.prepare("SELECT id, browser_state FROM topics")?;
    let found = rows.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)))?;
    found
        .map(|row| {
            let (id, state) = row?;
            let state: Value = state.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
            let viewport = serde_json::from_value(state["viewport"].clone()).ok();
            Ok((state["contextId"].as_str().map_or(id, str::to_owned), viewport))
        })
        .collect()
}

async fn warm_pages(app: Arc<App>, cap: usize) {
    let (db, data) = (app.ctx.db.clone(), app.ctx.data_dir.clone());
    let chosen = tokio::task::spawn_blocking(move || {
        let rows = db.read_blocking(topic_contexts)?;
        Ok::<_, topics_server_core::DbError>(contexts_to_warm(&StateStore::new(data), rows, cap, topics_server_core::js::now_ms() as i64))
    })
    .await;
    let Ok(Ok(chosen)) = chosen else { return };
    let engine = app.services.get::<ChromiumEngine>();
    for (context, viewport) in chosen {
        match engine.create_context(&context, CreateOptions { viewport, ..CreateOptions::default() }).await {
            Ok(()) => println!("[BrowserService] Restored context {context}"),
            Err(error) => eprintln!("[BrowserService] Failed to restore context {context}: {}", error.0),
        }
    }
}

#[cfg(test)]
mod owner_tests {
    use super::*;

    /// `browser-qos.test.ts`: an owner nobody can name counts as a person's.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_context_is_an_agents_only_for_a_dispatched_chat_or_an_agents_folder() {
        let app = crate::wire::nodes::test_app("browser-owner");
        app.ctx
            .db
            .write(|db| {
                db.execute_batch(
                    "INSERT INTO topics (id, name, slug, session_key, project_path, created_at, updated_at) VALUES
                       ('own','o','o','topic:own','/repo','x','x'), ('sent','s','s','topic:sent','/repo','x','x'),
                       ('tree','t','t','topic:tree','/repo/.claude/worktrees/a','x','x');
                     INSERT INTO tasks (id, project_id, text, status, assigned_topic_id, created_at, updated_at) VALUES ('k','p','t','in_progress','sent','x','x');",
                )
            })
            .await
            .expect("rows");
        let asked = |id: &str| belongs_to_an_agent(&app.ctx.db, id);
        assert!(asked("sent") && asked("tree"));
        assert!(!asked("own") && !asked("nobody"));
    }
}
