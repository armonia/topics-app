//! `startDiscordPresence` of `server/boot/tasks-router.ts`: the service reads
//! the switch of Settings (off by default) at every round and opens no socket
//! until it is told to.
//!
//! Sessions outside Topics are not counted: nothing installs
//! `server-chat::api::ExternalSessionsService` in this server.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError, Weak};
use std::time::Duration;

use serde_json::Value;
use topics_server_core::js;
use topics_server_shared::ports::{BoardIds, TaskTimerReads};
use topics_server_shared::services::app_settings::{get_app_settings, resolve_discord_detail_level, resolve_discord_presence_enabled, resolve_output_language};
use topics_server_shared::services::profile_stats::{compute_presence_counts, PresenceCounts};
use topics_server_system_around::integrations::discord_activity::PresenceSnapshot;
use topics_server_system_around::integrations::discord_ipc::net_connector;
use topics_server_system_around::integrations::discord_presence::{Presence, PresenceConfig, PresenceSettings, PresenceSource};
use topics_server_system_around::integrations::jsx;
use topics_server_tasks::side::misc::timer_reads;
use topics_server_terminals::api::TerminalsHandle;

use super::quiet_skip;
use crate::wire::system_around::DiscordPresence;
use crate::App;

/// The application the card shows up under: public by construction, it sits in
/// the client of anyone who sees the status. `DISCORD_CLIENT_ID` overrides it.
const DEFAULT_CLIENT_ID: &str = "1467514747988611174";
/// `DISCORD_PRESENCE_IMAGE` overrides it.
const DEFAULT_LARGE_IMAGE: &str = "https://raw.githubusercontent.com/armonia/topics-app/main/desktop-tauri/src-tauri/icons/128x128.png";

struct Reads;

impl BoardIds for Reads {
    fn project_id_for_path(&self, path: &str) -> String {
        topics_server_tasks::pure::board_base::project_id_for_path(path)
    }
}

impl TaskTimerReads for Reads {
    fn working_tasks_count_sql(&self) -> &str {
        timer_reads::WORKING_TASKS_COUNT_SQL
    }
    fn oldest_working_board_sql(&self) -> &str {
        timer_reads::OLDEST_WORKING_BOARD_SQL
    }
}

/// `computePresenceCounts` for every surface that shows it, with the live turns
/// of this process. Sessions outside Topics are not counted: nobody reads them
/// here yet. Blocking.
pub(in crate::wire::system_around) fn presence_counts(app: &App) -> Option<PresenceCounts> {
    let live = Source::live_turns(app) as f64;
    app.ctx.db.read_blocking(|db| Ok(compute_presence_counts(db, &Reads, &Reads, live, 0.0, 0.0))).ok()
}

struct Source {
    app: Weak<App>,
    since: i64,
    said: AtomicBool,
}

impl Source {
    /// The route's streams plus the agent terminals producing output now.
    fn live_turns(app: &App) -> usize {
        let streams = super::follow::route_sessions(app).len();
        streams + app.services.find::<TerminalsHandle>().map_or(0, |t| t.0.busy_agent_count())
    }
}

impl PresenceSource for Source {
    fn snapshot(&self) -> PresenceSnapshot {
        let empty = PresenceSnapshot { since: self.since, ..Default::default() };
        let Some(app) = self.app.upgrade() else { return empty };
        if !self.said.swap(true, Ordering::Relaxed) {
            println!("[discord] sessions outside Topics are not counted: not wired: server-chat::api::ExternalSessionsService");
        }
        let Some(counts) = presence_counts(&app) else { return empty };
        PresenceSnapshot {
            open_sessions: counts.open_sessions as i64,
            working_sessions: counts.working_sessions as i64,
            active_tasks: counts.active_tasks as i64,
            focus_project: match counts.focus_project {
                Value::String(name) => Some(name),
                _ => None,
            },
            external_sessions: 0,
            external_working: 0,
            since: self.since,
        }
    }

    fn settings(&self) -> PresenceSettings {
        let off = PresenceSettings { enabled: false, level: "activity".into(), language: String::new() };
        let Some(app) = self.app.upgrade() else { return off };
        app.ctx
            .db
            .read_blocking(|db| Ok(get_app_settings(db)))
            .map(|s| PresenceSettings { enabled: resolve_discord_presence_enabled(&s), level: resolve_discord_detail_level(&s), language: resolve_output_language(&s) })
            .unwrap_or(off)
    }

    fn now_ms(&self) -> i64 {
        js::now_ms()
    }
}

pub(super) fn start(app: &Arc<App>) {
    if quiet_skip("Discord presence") {
        return;
    }
    let env: jsx::Env = std::env::vars().collect();
    let config = PresenceConfig::from_env(&env, DEFAULT_CLIENT_ID, DEFAULT_LARGE_IMAGE);
    let source = Source { app: Arc::downgrade(app), since: js::now_ms(), said: AtomicBool::new(false) };
    let presence = Presence::new(source, config, net_connector());
    let period: Duration = presence.refresh();
    let presence = Arc::new(Mutex::new(presence));
    let ticked = presence.clone();
    let tick = move || ticked.lock().unwrap_or_else(PoisonError::into_inner).tick();
    app.services.put(Arc::new(DiscordPresence {
        reconcile: Box::new(tick.clone()),
        report: Box::new(move || {
            let presence = presence.lock().unwrap_or_else(PoisonError::into_inner);
            (presence.status(), ["minimal", "activity", "detailed"].map(|level| presence.preview(Some(level)).unwrap_or_default()))
        }),
    }));
    super::timers::every(Duration::ZERO, period, tick);
}
