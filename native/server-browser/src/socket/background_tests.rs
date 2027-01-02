//! The page no window shows (NATDEL-06), on the real hub: the fake desktop app
//! reads its orders off the link and registers over a socket. Time is paused.

use futures_util::StreamExt as _;

use super::tests::{open_with, pass, say, setup, Peer};
use super::*;

const CARD: &str = "task-1234abcd-a9999";
const OTHER: &str = "task-5678abcd-a9999";
const CHAT: &str = "chat-1";

#[derive(Default)]
struct World {
    working: AtomicBool,
}

impl BackgroundWorld for World {
    fn url_for(&self, _: &str) -> String {
        "https://example.com/".into()
    }
    fn agent_of(&self, context: &str) -> Option<AgentOf> {
        Some(AgentOf { topic_id: format!("topic-{context}"), session_key: format!("session-{context}") })
    }
    fn chat_of(&self, context: &str) -> Option<ChatOf> {
        (context == CHAT).then(|| ChatOf { window_topic_id: "parent-chat".into(), session_key: format!("session-{context}") })
    }
    fn is_working(&self, _: &str) -> bool {
        self.working.load(Ordering::SeqCst)
    }
}

struct Mac {
    hub: Arc<PaneHub>,
    link: Arc<ShellLink>,
    pages: Arc<BackgroundPages>,
    world: Arc<World>,
    orders: Option<ShellOrders>,
}

fn mac(working: bool) -> Mac {
    let (hub, _) = setup();
    let link = Arc::new(ShellLink::default());
    let world = Arc::new(World { working: AtomicBool::new(working) });
    let pages = BackgroundPages::new(&hub, link.clone(), world.clone());
    let orders = link.open();
    Mac { hub, link, pages, world, orders }
}

impl Mac {
    /// The orders since the last call.
    fn orders(&mut self) -> Vec<Value> {
        let orders = self.orders.as_mut().expect("the app is connected");
        std::iter::from_fn(|| futures_util::FutureExt::now_or_never(orders.next()).flatten())
            .filter_map(|line| serde_json::from_str(line.expect("infallible").trim()).ok())
            .collect()
    }

    fn ops(&mut self) -> Vec<String> {
        self.orders().iter().map(|o| format!("{} {}", o["op"].as_str().unwrap_or_default(), o["contextId"].as_str().unwrap_or_default())).collect()
    }

    fn join(&self, context: &str, background: Option<BackgroundKind>, app: &str) -> Peer {
        let info = Upgrade { context: context.into(), client_id: Some(app.into()), expects_executor: true, background, ..Default::default() };
        let pane = open_with(&self.hub, info);
        say(&self.hub, &pane, json!({ "type": "register_native_executor" }));
        pane
    }

    /// A call that waits for the page, answered by the app a moment later.
    async fn hosted(&self, context: &str, background: Option<BackgroundKind>) -> Peer {
        let waiting = tokio::spawn(self.pages.ensure(context).expect("the app is asked"));
        pass(50).await;
        assert!(!waiting.is_finished(), "the call waits for the page");
        let pane = self.join(context, background, "app-1");
        waiting.await.unwrap();
        pane
    }
}

#[tokio::test(start_paused = true)]
async fn a_card_tab_is_asked_for_once_and_waited_for() {
    let mut mac = mac(true);
    let twice = (mac.pages.ensure(CARD).unwrap(), mac.pages.ensure(CARD).unwrap());
    let waiting = tokio::spawn(async move { tokio::join!(twice.0, twice.1) });
    pass(50).await;
    let _pane = mac.join(CARD, Some(BackgroundKind::Card), "app-1");
    waiting.await.unwrap();
    assert_eq!(mac.orders(), [json!({ "op": "host", "contextId": CARD, "url": "https://example.com/", "agentTopicId": format!("topic-{CARD}") })]);
    assert!(mac.hub.delegates().is_delegated(CARD));
    assert!(!mac.hub.pane_attached(CARD), "a card's page off screen is no attached pane");
    assert!(mac.pages.ensure(CARD).is_none(), "it is there: the next call goes on at once");
}

#[tokio::test(start_paused = true)]
async fn a_chats_page_is_asked_for_with_the_chat_whose_window_takes_it() {
    let mut mac = mac(true);
    let _page = mac.hosted(CHAT, Some(BackgroundKind::Filed)).await;
    assert_eq!(mac.orders(), [json!({ "op": "host", "contextId": CHAT, "url": "https://example.com/", "chatTopicId": "parent-chat" })]);
    assert!(mac.hub.pane_attached(CHAT), "a filed page is already where the open wanted it");
    mac.pages.rest_session(&format!("session-{CHAT}"));
    assert_eq!(mac.ops(), [format!("rest {CHAT}")]);
}

#[tokio::test(start_paused = true)]
async fn nothing_is_asked_without_an_app_a_chat_or_when_a_pane_is_there() {
    let mut mac = mac(true);
    assert!(mac.pages.ensure("term-1").is_none(), "no chat's and no card's");
    let _viewer = open_with(&mac.hub, Upgrade { context: CHAT.into(), ..Default::default() });
    assert!(mac.pages.ensure(CHAT).is_none(), "a web pane is on it");
    assert_eq!(mac.orders(), Vec::<Value>::new());
    mac.orders = None;
    assert!(mac.pages.ensure(CARD).is_none());
}

#[tokio::test(start_paused = true)]
async fn a_real_pane_keeps_the_app_awake_until_the_turn_ends() {
    for context in [CHAT, CARD] {
        let mut mac = mac(true);
        let _pane = mac.hosted(context, None).await;
        assert_eq!(mac.ops(), [format!("host {context}"), format!("hold {context}")]);
        // The app lets its hold go when a pane takes a background page: said again.
        assert!(mac.pages.ensure(context).is_none());
        assert_eq!(mac.ops(), [format!("hold {context}")]);
        mac.pages.rest_session(&format!("session-{context}"));
        assert_eq!(mac.orders(), [json!({ "op": "release", "contextId": context, "keepPage": true })]);
        assert!(mac.hub.delegates().is_delegated(context), "the pane stays");
        mac.pages.rest_session(&format!("session-{context}"));
        assert_eq!(mac.orders(), Vec::<Value>::new());
    }
}

#[tokio::test(start_paused = true)]
async fn a_pane_closed_before_the_turn_ends_does_not_leave_the_app_awake() {
    let mut mac = mac(true);
    let pane = mac.hosted(CHAT, None).await;
    mac.orders();
    mac.hub.close(&pane.socket, 1000);
    mac.pages.rest_session(&format!("session-{CHAT}"));
    assert_eq!(mac.orders(), [json!({ "op": "release", "contextId": CHAT, "keepPage": true })]);
}

#[tokio::test(start_paused = true)]
async fn with_no_turn_running_no_hold_of_a_pane_is_kept() {
    let mut mac = mac(false);
    let _pane = mac.hosted(CHAT, None).await;
    assert_eq!(mac.orders()[1..], [json!({ "op": "release", "contextId": CHAT, "keepPage": true })]);
    assert!(mac.pages.ensure(CHAT).is_none());
    assert_eq!(mac.orders(), Vec::<Value>::new());
}

#[tokio::test(start_paused = true)]
async fn only_the_page_that_did_not_come_is_not_asked_again_for_a_minute() {
    let mut mac = mac(true);
    let asked = tokio::time::Instant::now();
    mac.pages.ensure(CARD).unwrap().await;
    assert!(asked.elapsed() >= Duration::from_secs(8));
    assert_eq!(mac.ops(), [format!("host {CARD}"), format!("release {CARD}")]);
    assert!(mac.pages.ensure(CARD).is_none());
    let _page = mac.hosted(OTHER, Some(BackgroundKind::Card)).await;
    assert_eq!(mac.ops(), [format!("host {OTHER}")]);
    pass(61_000).await;
    assert!(mac.pages.ensure(CARD).is_some());
}

#[tokio::test(start_paused = true)]
async fn a_rested_page_is_asked_for_again_and_its_wait_has_an_end() {
    let mut mac = mac(false);
    let session = format!("session-{CARD}");
    let page = mac.hosted(CARD, Some(BackgroundKind::Card)).await;
    mac.pages.rest_session(&session);
    assert!(!mac.hub.delegates().is_delegated(CARD), "a turn that starts now asks for it again");
    mac.hub.close(&page.socket, 1000);
    let _again = mac.hosted(CARD, Some(BackgroundKind::Card)).await;
    assert_eq!(mac.ops(), [format!("host {CARD}"), format!("rest {CARD}"), format!("host {CARD}")]);
    pass(11 * 60_000).await;
    assert_eq!(mac.orders(), Vec::<Value>::new(), "its wait ended with the new turn");
    mac.pages.rest_session(&session);
    // Back at work when the wait ends: the end of that turn starts another.
    mac.world.working.store(true, Ordering::SeqCst);
    pass(11 * 60_000).await;
    assert_eq!(mac.ops(), [format!("rest {CARD}")]);
    mac.world.working.store(false, Ordering::SeqCst);
    mac.pages.rest_session(&session);
    pass(11 * 60_000).await;
    assert_eq!(mac.orders(), [json!({ "op": "rest", "contextId": CARD }), json!({ "op": "rest", "contextId": CARD, "expired": true })]);
}

#[tokio::test(start_paused = true)]
async fn a_waiting_page_the_app_is_slow_to_give_back_waits_again() {
    let mut mac = mac(true);
    let _page = mac.hosted(CARD, Some(BackgroundKind::Card)).await;
    mac.pages.rest_session(&format!("session-{CARD}"));
    mac.pages.ensure(CARD).unwrap().await;
    assert_eq!(mac.ops(), [format!("host {CARD}"), format!("rest {CARD}"), format!("host {CARD}"), format!("rest {CARD}")]);
    // Archived while it waits: closed at once all the same.
    mac.pages.release(CARD);
    assert_eq!(mac.orders(), [json!({ "op": "release", "contextId": CARD })]);
    mac.pages.release(CARD);
    assert_eq!(mac.orders(), Vec::<Value>::new());
}

#[tokio::test(start_paused = true)]
async fn one_app_at_a_time_and_its_end_ends_every_hold() {
    let mut mac = mac(true);
    let _page = mac.hosted(CARD, Some(BackgroundKind::Card)).await;
    assert!(mac.link.open().is_none(), "the second app is refused");
    mac.orders = None;
    assert!(!mac.link.connected());
    mac.orders = mac.link.open();
    assert!(mac.pages.ensure(CARD).is_none());
    assert_eq!(mac.ops(), [format!("hold {CARD}")], "the page outlived the connection: awake again");
}

#[tokio::test(start_paused = true)]
async fn a_background_page_gives_way_to_a_pane_and_not_to_a_second_app() {
    let mac = mac(true);
    let card = Some(BackgroundKind::Card);
    let first = mac.join(CARD, card, "app-1");
    let mut second = mac.join(CARD, card, "app-2");
    assert!(second.take().iter().any(|f| f["type"] == "register_native_executor_rejected"));
    let again = mac.join(CARD, card, "app-1");
    let pane = mac.join(CARD, None, "app-2");
    assert!(first.socket.is_open() && again.socket.is_open() && pane.socket.is_open());
    let mut late = mac.join(CARD, card, "app-1");
    assert!(late.take().iter().any(|f| f["type"] == "register_native_executor_rejected"), "a real pane keeps its place");
}

#[tokio::test(start_paused = true)]
async fn an_executor_that_lets_go_is_not_waited_for() {
    let mac = mac(true);
    let page = mac.join(CARD, Some(BackgroundKind::Card), "app-1");
    say(&mac.hub, &page, json!({ "type": "release_native_executor" }));
    assert!(!mac.hub.delegates().is_delegated(CARD));
    assert_eq!(mac.hub.delegates().pane_state(CARD), None);
}

/// @covers NATDEL-05
#[tokio::test(start_paused = true)]
async fn a_call_waits_for_a_dropped_pane_and_never_acts_twice() {
    let mac = mac(true);
    let panes = mac.hub.delegates().clone();
    let first = mac.join(CARD, None, "app-1");
    mac.hub.close(&first.socket, 1006);
    let runs = Arc::new(AtomicUsize::new(0));
    let call = |tool: &'static str| {
        let (panes, runs) = (panes.clone(), runs.clone());
        tokio::spawn(async move {
            panes
                .with_recovery(tool, CARD, || async {
                    runs.fetch_add(1, Ordering::SeqCst);
                    Ok(json!({ "ok": true }))
                })
                .await
                .unwrap()
        })
    };
    let waiting = call("browser_act");
    pass(500).await;
    assert_eq!(runs.load(Ordering::SeqCst), 0, "not on the headless page meanwhile");
    let back = mac.join(CARD, None, "app-1");
    let answer = waiting.await.unwrap();
    assert!(answer["pane_note"].as_str().unwrap().contains("reconnected"), "{answer}");
    mac.hub.close(&back.socket, 1006);
    let lost = call("browser_act").await.unwrap();
    assert!(lost["error"].as_str().unwrap().contains("NOT run"), "{lost}");
    assert_eq!(runs.load(Ordering::SeqCst), 1);
    // Looking goes to the headless page, and says so.
    assert!(call("browser_observe").await.unwrap()["pane_note"].as_str().unwrap().contains("did not come back"));
}

/// A native page that exists is woken, never navigated (NATDEL-07).
#[tokio::test(start_paused = true)]
async fn a_page_at_rest_is_asked_back_and_counts_as_there_even_when_slow() {
    let mut mac = mac(false);
    let page = mac.hosted(CHAT, Some(BackgroundKind::Filed)).await;
    mac.pages.rest_session(&format!("session-{CHAT}"));
    assert!(!mac.hub.delegates().is_delegated(CHAT));
    mac.hub.close(&page.socket, 1000);
    mac.ops();
    let pages = mac.pages.clone();
    let asked = tokio::spawn(async move { pages.reclaim(CHAT).await });
    pass(50).await;
    let page = mac.join(CHAT, Some(BackgroundKind::Filed), "app-1");
    assert!(asked.await.unwrap() && mac.hub.delegates().is_delegated(CHAT));
    assert_eq!(mac.ops(), [format!("host {CHAT}")]);
    // At rest again, and this time the app does not answer.
    mac.pages.rest_session(&format!("session-{CHAT}"));
    mac.hub.close(&page.socket, 1000);
    assert!(mac.pages.reclaim(CHAT).await, "it may hold a form: resting, not gone");
}

#[tokio::test(start_paused = true)]
async fn a_dropped_pane_is_woken_while_its_agent_works_and_no_page_is_nothing_to_protect() {
    let mut mac = mac(true);
    assert!(!mac.pages.reclaim(CHAT).await, "nobody came");
    mac.ops();
    let pane = mac.join(CHAT, None, "app-1");
    mac.hub.close(&pane.socket, 1006);
    assert!(mac.pages.reclaim(CHAT).await);
    assert_eq!(mac.ops(), [format!("hold {CHAT}")]);
}
