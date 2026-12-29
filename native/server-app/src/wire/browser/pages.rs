//! A browser tool call from the server itself: the native page nobody shows is
//! asked for first (`server/browser-background-host.ts`), a pane that dropped is
//! waited for, then the call runs where the context lives.

use std::sync::{Arc, Weak};

use serde_json::{json, Value};
use tokio::task::block_in_place;
use topics_server_browser::socket::{AgentOf, BackgroundPages, BackgroundWorld, ChatOf, PaneHub, ShellLink};
use topics_server_browser::{BrowserEngine as _, ChromiumEngine};
use topics_server_chat::api::TurnEnded;
use topics_server_chat::external::topic_browser_teardown::topic_sheet_url;
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};
use topics_server_prompt::service::PromptService;
use topics_server_shared::server::subagent_store::root_session_key_of;
use topics_server_tasks::side::runs::tab_persist::find_task_tab_owner;

use super::context_topic;
use crate::wire::tasks::Board;
use crate::App;

struct Chat {
    id: String,
    session_key: String,
    archived: bool,
    url: Option<String>,
}

fn chat(db: &Connection, column: &str, value: &str) -> rusqlite::Result<Option<Chat>> {
    let sql = format!("SELECT id, session_key, archived, browser_state FROM topics WHERE {column} = ?");
    db.query_row(&sql, [value], |r| {
        let state = r.get::<_, Option<String>>(3)?.and_then(|s| serde_json::from_str::<Value>(&s).ok()).unwrap_or(Value::Null);
        Ok(Chat {
            id: r.get(0)?,
            session_key: r.get(1)?,
            archived: r.get::<_, Option<bool>>(2)?.unwrap_or(false),
            url: state["url"].as_str().filter(|u| !u.is_empty()).map(str::to_owned),
        })
    })
    .optional()
}

/// The chat at the top of a sub-agent's chain, when it is another one.
pub fn host_chat_of(db: &Connection, session_key: &str) -> Option<String> {
    let root = root_session_key_of(db, session_key);
    if root == session_key {
        return None;
    }
    chat(db, "session_key", &root).ok().flatten().map(|c| c.id)
}

/// Weak: the pages live in the registry the app owns.
struct World(Weak<App>);

impl World {
    fn read<T: Default>(&self, query: impl FnOnce(&App, &Connection) -> rusqlite::Result<T>) -> T {
        let Some(app) = self.0.upgrade() else { return T::default() };
        // Asked in the middle of a call: off the threads that move bytes.
        block_in_place(|| app.ctx.db.read_blocking(|db| query(&app, db))).unwrap_or_else(|error| {
            eprintln!("[browser] who a page belongs to: {error}");
            T::default()
        })
    }
}

fn chat_of_context(db: &Connection, context: &str) -> rusqlite::Result<Option<Chat>> {
    context_topic(db, context)?.map_or(Ok(None), |id| chat(db, "id", &id))
}

fn tab_of(app: &App, db: &Connection, context: &str) -> Option<(String, Value)> {
    find_task_tab_owner(db, &*app.services.find::<Board>()?, context)
}

impl BackgroundWorld for World {
    fn url_for(&self, context: &str) -> String {
        let open = self.0.upgrade().and_then(|app| app.services.find::<ChromiumEngine>());
        let open = open.and_then(|engine| engine.url_of(context)).map(|info| info.url).filter(|url| !url.is_empty());
        open.or_else(|| {
            self.read(|app, db| {
                let tab = tab_of(app, db, context).and_then(|(_, tab)| tab["url"].as_str().filter(|u| !u.is_empty()).map(str::to_owned));
                let Some(owner) = chat_of_context(db, context)? else { return Ok(tab) };
                // The card's tab, then what the window of the chat saved, then the chat's own.
                let window = host_chat_of(db, &owner.session_key).unwrap_or(owner.id);
                Ok(tab.or_else(|| topic_sheet_url(db, &window, context)).or(owner.url))
            })
        })
        .unwrap_or_else(|| "about:blank".into())
    }

    fn agent_of(&self, context: &str) -> Option<AgentOf> {
        self.read(|app, db| {
            let Some((task, _)) = tab_of(app, db, context) else { return Ok(None) };
            let assigned = db.query_row("SELECT assigned_topic_id FROM tasks WHERE id = ?", [task], |r| r.get::<_, Option<String>>(0)).optional()?.flatten();
            let agent = assigned.filter(|id| !id.is_empty()).map_or(Ok(None), |id| chat(db, "id", &id))?;
            Ok(agent.map(|c| AgentOf { topic_id: c.id, session_key: c.session_key }))
        })
    }

    fn chat_of(&self, context: &str) -> Option<ChatOf> {
        self.read(|_, db| {
            let Some(owner) = chat_of_context(db, context)?.filter(|c| !c.archived) else { return Ok(None) };
            // A sub-agent's page goes to its parent's window.
            let window_topic_id = host_chat_of(db, &owner.session_key).unwrap_or(owner.id);
            Ok(Some(ChatOf { window_topic_id, session_key: owner.session_key }))
        })
    }

    fn is_working(&self, session_key: &str) -> bool {
        let prompt = self.0.upgrade().and_then(|app| app.services.find::<PromptService>());
        prompt.is_some_and(|prompt| prompt.streams().is_streaming(session_key).is_some())
    }
}

pub fn install(app: &Arc<App>, hub: &Arc<PaneHub>) {
    let link = Arc::new(ShellLink::default());
    app.services.put(BackgroundPages::new(hub, link.clone(), Arc::new(World(Arc::downgrade(app)))));
    // `GET /__daemon/background-browser` opens it (`server-rs`).
    app.services.put(link);
}

/// The end of an agent's turn puts its pages to rest.
pub fn start(app: &Arc<App>) {
    let (Some(ended), Some(pages)) = (app.services.find::<TurnEnded>(), app.services.find::<BackgroundPages>()) else {
        return eprintln!("[browser] not wired: server-chat::TurnEnded, no page is let go at the end of a turn");
    };
    let runtime = tokio::runtime::Handle::current();
    ended.on_turn_ended(move |session| {
        // The wait of a page is a timer, and whoever ends a turn may be outside the runtime.
        let _inside = runtime.enter();
        pages.rest_session(session);
    });
}

/// The tab is gone: closed, or its card archived.
pub fn release(app: &App, context: &str) {
    if let Some(pages) = app.services.find::<BackgroundPages>() {
        pages.release(context);
    }
}

/// Wakes the page of a context; true when there is one to protect.
pub async fn reclaim(app: &App, context: &str) -> bool {
    match app.services.find::<BackgroundPages>() {
        Some(pages) => pages.reclaim(context).await,
        None => false,
    }
}

/// Waits for the page the desktop app mounts, when there is one to wait for.
pub async fn mounted(app: &App, context: &str) -> bool {
    let asked = app.services.find::<BackgroundPages>().and_then(|pages| pages.ensure(context));
    match asked {
        Some(answered) => {
            answered.await;
            true
        }
        None => false,
    }
}

/// `dispatchBrowserToolCallByContext`. `Err` is an input nobody could run.
pub async fn dispatch(app: &Arc<App>, tool: &str, args: Value, context: &str) -> Result<Value, String> {
    let hub = app.services.find::<PaneHub>().ok_or("not wired: server-browser::socket::PaneHub")?;
    mounted(app, context).await;
    hub.delegates().with_recovery(tool, context, || crate::wire::browser_api::run_tool(app, tool, args.clone(), context)).await
}

/// The address the page of a context is on now.
pub fn live_url(app: &App, context: &str) -> Option<String> {
    let engine = app.services.find::<ChromiumEngine>()?;
    let info = json!(engine.url_of(context)?);
    info["url"].as_str().filter(|u| !u.is_empty()).map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use futures_util::{FutureExt as _, StreamExt as _};
    use topics_server_browser::socket::ShellOrders;

    use super::*;

    fn orders(link: &mut ShellOrders) -> Vec<Value> {
        std::iter::from_fn(|| link.next().now_or_never().flatten()).filter_map(|line| serde_json::from_str(line.ok()?.trim()).ok()).collect()
    }

    /// Whose window takes the page, which address it opens on, and the turn that
    /// lets it go, read from the real tables.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_page_is_asked_for_its_chat_or_card_and_let_go_when_the_turn_ends() {
        let app = crate::wire::nodes::test_app("background-pages");
        app.ctx
            .db
            .write(|db| {
                db.execute_batch(
                    r#"INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('parent','p','p','topic:parent','x','x');
                    INSERT INTO topics (id, name, slug, session_key, browser_state, created_at, updated_at) VALUES ('child','c','c','topic:child','{"url":"https://child/"}','x','x');
                    INSERT INTO topics (id, name, slug, session_key, archived, created_at, updated_at) VALUES ('gone','g','g','topic:gone',1,'x','x');
                    INSERT INTO subagents (id, session_key, parent_session_key, name, cwd, created_at) VALUES ('s','topic:child','topic:parent','c','/','x');
                    INSERT INTO tasks (id, project_id, text, status, assigned_topic_id, created_at, updated_at) VALUES ('card','p','t','in_progress','parent','x','x');
                    INSERT INTO ui_state (key, value, updated_at) VALUES ('task-browser-tabs:card','{"tabs":[{"contextId":"task-card-a1","url":"https://card/","title":"","seq":0}]}','x');"#,
                )
            })
            .await
            .expect("rows");
        let prompt = app.services.get::<PromptService>();
        let turn = prompt.clone();
        app.ctx
            .db
            .write(move |db| {
                turn.streams().start_stream(&turn.thread(db), "topic:child", "m", None, false, false);
                Ok(())
            })
            .await
            .expect("a turn");
        start(&app);
        let pages = app.services.get::<BackgroundPages>();
        let link = app.services.get::<ShellLink>();
        let mut shell = link.open().expect("the first app");
        assert!(pages.ensure("gone").is_none(), "an archived chat has no window");
        let _asked = (pages.ensure("child").expect("asked"), pages.ensure("task-card-a1").expect("asked"));
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        let mut asked = orders(&mut shell);
        asked.sort_by_key(|o| o["contextId"].to_string());
        assert_eq!(
            asked,
            [
                json!({ "op": "host", "contextId": "child", "url": "https://child/", "chatTopicId": "parent" }),
                json!({ "op": "host", "contextId": "task-card-a1", "url": "https://card/", "agentTopicId": "parent" }),
            ]
        );
        let world = World(Arc::downgrade(&app));
        assert!(world.is_working("topic:child") && !world.is_working("topic:parent"));
        // NATDEL-07: what the window saved for the page wins over the chat's own address.
        app.ctx
            .db
            .write(|db| db.execute_batch(r#"INSERT INTO ui_state (key, value, updated_at) VALUES ('topic-browser:parent','{"tabs":[{"contextId":"child","url":"https://sheet/"}]}','x');"#))
            .await
            .expect("a sheet");
        assert_eq!(world.url_for("child"), "https://sheet/");
        app.services.get::<TurnEnded>().announce("topic:child");
        assert_eq!(orders(&mut shell), [json!({ "op": "rest", "contextId": "child" })]);
        release(&app, "task-card-a1");
        assert_eq!(orders(&mut shell), [json!({ "op": "release", "contextId": "task-card-a1" })]);
    }
}
