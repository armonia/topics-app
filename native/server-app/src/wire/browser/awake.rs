//! Keeps the desktop window awake while a chat is working (IDLE-09): every few
//! seconds the turns of this server are looked at, and the shell is told.

use std::sync::Arc;
use std::time::Duration;

use tokio::time::{interval_at, timeout, Instant, MissedTickBehavior};
use topics_server_browser::socket::{is_on_mains, ShellLink, WindowAwake};

use crate::wire::turn_ceiling::somebody_works;
use crate::App;

/// Shorter than the 8 s or so after which macOS suspends a page out of sight.
const LOOK_EVERY: Duration = Duration::from_secs(5);
/// The cable is read less often: every reading is a process.
const MAINS_FRESH: Duration = Duration::from_secs(30);
const PMSET_LIMIT: Duration = Duration::from_secs(3);

/// Blocking: call off the threads of the runtime.
fn read_mains(runtime: &tokio::runtime::Handle) -> bool {
    runtime.block_on(async {
        let asked = tokio::process::Command::new("/usr/bin/pmset").args(["-g", "batt"]).stdin(std::process::Stdio::null()).kill_on_drop(true).output();
        matches!(timeout(PMSET_LIMIT, asked).await, Ok(Ok(out)) if is_on_mains(&String::from_utf8_lossy(&out.stdout)))
    })
}

fn mains_reader() -> impl FnMut() -> bool + Send + 'static {
    let runtime = tokio::runtime::Handle::current();
    let mut last: Option<(Instant, bool)> = None;
    move || match last {
        Some((at, on)) if at.elapsed() < MAINS_FRESH => on,
        _ => {
            let on = read_mains(&runtime);
            last = Some((Instant::now(), on));
            on
        }
    }
}

pub fn start(app: &Arc<App>) {
    keep(app, LOOK_EVERY, mains_reader());
}

fn keep(app: &Arc<App>, every: Duration, mut on_mains: impl FnMut() -> bool + Send + 'static) {
    let Some(link) = app.services.find::<ShellLink>() else {
        return eprintln!("[browser] not wired: server-browser::socket::ShellLink, the window sleeps while chats work");
    };
    let (awake, app) = (WindowAwake::new(link), Arc::downgrade(app));
    tokio::spawn(async move {
        let mut ticks = interval_at(Instant::now() + every, every);
        ticks.set_missed_tick_behavior(MissedTickBehavior::Delay);
        loop {
            ticks.tick().await;
            let Some(app) = app.upgrade() else { return };
            if !awake.listening() {
                continue;
            }
            let desk = awake.clone();
            let round = tokio::task::spawn_blocking(move || {
                desk.look(somebody_works(&app), &mut on_mains);
                on_mains
            });
            match round.await {
                Ok(reader) => on_mains = reader,
                // The shell lets go with the connection: here only the looks end.
                Err(error) => return eprintln!("[browser] the window is no longer kept awake: {error}"),
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use futures_util::StreamExt as _;
    use serde_json::{json, Value};
    use topics_server_browser::socket::{ShellOrders, WORKING_HOLD};
    use topics_server_prompt::service::PromptService;

    use super::*;

    /// The next order within a second, if any.
    async fn next(orders: &mut ShellOrders) -> Option<Value> {
        let wanted = async {
            while let Some(line) = orders.next().await {
                if let Ok(order) = serde_json::from_str::<Value>(line.expect("infallible").trim()) {
                    return Some(order);
                }
            }
            None
        };
        timeout(Duration::from_secs(1), wanted).await.ok().flatten()
    }

    async fn turn(app: &Arc<App>, session: &'static str) {
        let prompt = app.services.get::<PromptService>();
        app.ctx
            .db
            .write(move |db| {
                prompt.streams().start_stream(&prompt.thread(db), session, &format!("m-{session}"), None, false, false);
                Ok(())
            })
            .await
            .expect("a turn");
    }

    /// The real turns of the server reach the shell, and the next server process
    /// starts with no hold of the one before.
    ///
    /// @covers IDLE-09
    #[tokio::test(flavor = "multi_thread")]
    async fn a_turn_keeps_the_window_awake_once_and_a_restart_holds_nothing() {
        let app = crate::wire::nodes::test_app("window-awake");
        keep(&app, Duration::from_millis(20), || true);
        let mut shell = app.services.get::<ShellLink>().open().expect("the app");
        assert_eq!(next(&mut shell).await, None, "nobody works");
        turn(&app, "topic:one").await;
        assert_eq!(next(&mut shell).await, Some(json!({ "op": "hold", "contextId": WORKING_HOLD })));
        turn(&app, "topic:two").await;
        assert_eq!(next(&mut shell).await, None, "one hold for all the turns");

        let again = crate::wire::nodes::test_app("window-awake-restarted");
        keep(&again, Duration::from_millis(20), || true);
        let mut shell = again.services.get::<ShellLink>().open().expect("the app came back");
        assert_eq!(next(&mut shell).await, None, "no turn survived: no hold either");
    }

    /// A chat that waits for a person has nothing to show until they answer.
    ///
    /// @covers IDLE-09
    #[tokio::test(flavor = "multi_thread")]
    async fn a_turn_parked_on_a_question_keeps_nothing_awake() {
        let app = crate::wire::nodes::test_app("window-awake-parked");
        turn(&app, "topic:asks").await;
        assert!(tokio::task::block_in_place(|| somebody_works(&app)));
        app.ctx
            .db
            .write(|db| {
                db.execute_batch(
                    r#"INSERT INTO messages (id, session_key, role, content, tool_calls, timestamp) VALUES
                    ('m-topic:asks','topic:asks','assistant','','[{"id":"t","name":"AskUserQuestion","status":"waiting_for_input","input":{"questions":[]}}]','2027-01-01T00:00:00.000Z');"#,
                )
            })
            .await
            .expect("a question");
        assert!(!tokio::task::block_in_place(|| somebody_works(&app)));
    }
}
