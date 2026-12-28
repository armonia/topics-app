//! `boardAutonomy` (`card-autonomy-reading.ts`): the count is kept in memory, and
//! a reading older than its life is served at once while a new one is computed.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{LazyLock, Mutex, MutexGuard, PoisonError};

use serde_json::json;
use topics_server_core::js::{iso_time, now_ms};
use topics_server_core::Db;
use topics_server_tasks::side::card_autonomy::{board_totals, Tally};
use topics_server_tasks_api::{Answer, PortError};

use super::Env;

const TTL_MS: i64 = 5 * 60_000;
const WINDOW_MS: i64 = 7 * 86_400_000;

struct Slot {
    at: i64,
    totals: Tally,
    computing: bool,
}

/// By database and board: one server has one database, the tests have many.
static SLOTS: LazyLock<Mutex<HashMap<(PathBuf, String), Slot>>> = LazyLock::new(Mutex::default);

fn slots() -> MutexGuard<'static, HashMap<(PathBuf, String), Slot>> {
    SLOTS.lock().unwrap_or_else(PoisonError::into_inner)
}

fn compute(db: &Db, key: (PathBuf, String)) -> Result<Tally, String> {
    let now = now_ms();
    let (from, to) = (iso_time(now - WINDOW_MS), iso_time(now + 1));
    let found = db.read_blocking(|c| board_totals(c, &key.1, &from, &to)).map_err(|e| e.to_string());
    let mut slots = slots();
    match &found {
        Ok(totals) => {
            slots.insert(key, Slot { at: now, totals: *totals, computing: false });
        }
        // The next request tries again.
        Err(_) => {
            if let Some(slot) = slots.get_mut(&key) {
                slot.computing = false;
            }
        }
    }
    found
}

pub(super) fn board_autonomy(env: &Env, project_id: &str) -> Answer {
    let key = (env.app.ctx.data_dir.clone(), project_id.to_string());
    let kept = slots().get_mut(&key).map(|slot| {
        let refresh = now_ms() - slot.at >= TTL_MS && !slot.computing;
        slot.computing |= refresh;
        (slot.totals, refresh)
    });
    let totals = match kept {
        Some((totals, refresh)) => {
            if refresh {
                let db = env.app.ctx.db.clone();
                std::thread::spawn(move || {
                    if let Err(error) = compute(&db, key) {
                        eprintln!("[card-autonomy] recompute failed: {error}");
                    }
                });
            }
            totals
        }
        // Only the first call for a board waits.
        None => compute(&env.app.ctx.db, key).map_err(PortError::new)?,
    };
    Ok(json!(totals))
}
