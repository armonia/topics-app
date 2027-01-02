//! `native/server-browser` in the server without Bun: the engine, `/ws/browser`
//! and the native panes.

mod awake;
pub(crate) mod pages;

use std::sync::{Arc, Weak};

use axum::Router;
use serde_json::json;
use topics_server_browser::remote_pc::RemotePc;
use topics_server_browser::socket::{serve, webrtc_sidecar, ChromiumPane, PaneHub};
use topics_server_browser::state::StateStore;
use topics_server_browser::{slice, EngineHooks, Viewport};
use topics_server_browser_api::{EngineSupport, PanesHandle};
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};
use topics_server_core::Ctx;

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

fn hooks(app: &Arc<App>, hub: &Arc<PaneHub>) -> EngineHooks {
    let (viewers, before, watched, rebuilt) = (hub.clone(), hub.clone(), hub.clone(), hub.clone());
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
    awake::start(app);
}
