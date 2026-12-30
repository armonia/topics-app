//! Held messages of one chat: none is posted while its turn runs, nor beside
//! the send that has the chat.
//!
//! @covers TURN-CEILING-01

use super::*;

/// Counts the posts, on the busy chat and turn ends of the real route. A
/// post runs a turn of the chat to its end, as the route does.
#[derive(Clone)]
struct Counted {
    app: Arc<App>,
    posts: Arc<AtomicUsize>,
    during_a_turn: Arc<AtomicUsize>,
}

impl Counted {
    fn turn(&self, open: bool) {
        let ledger = self.app.services.find::<Mutex<TurnLedger>>().expect("ledger");
        ledger.lock().unwrap().set("s", TurnSource::Route, open);
        if !open {
            self.app.services.find::<TurnEnded>().expect("turn ends").announce("s");
        }
    }
}

impl Route for Counted {
    fn busy(&self, session_key: &str) -> bool {
        Again(self.app.clone()).busy(session_key)
    }

    async fn turn_ended(&self, session_key: &str) {
        Again(self.app.clone()).turn_ended(session_key).await
    }

    async fn post(&self, _request: ChatRequest) -> Result<Answer, String> {
        if self.busy("s") {
            self.during_a_turn.fetch_add(1, Ordering::SeqCst);
        }
        self.posts.fetch_add(1, Ordering::SeqCst);
        self.turn(true);
        tokio::time::sleep(Duration::from_millis(5)).await;
        self.turn(false);
        Ok(Answer::Json { status: 202, body: Value::Null })
    }
}

/// Each held message asked by itself every five seconds: thirty thousand
/// refused requests in two and a half hours on 29/12.
///
/// @covers TURN-CEILING-01
#[tokio::test(flavor = "multi_thread")]
async fn held_messages_post_nothing_while_a_turn_is_open() {
    let app = crate::wire::nodes::test_app("held-no-storm");
    let route = Counted { app, posts: Arc::default(), during_a_turn: Arc::default() };
    route.turn(true);
    let sends: Vec<_> = (0..22).map(|_| tokio::spawn(send_held(route.clone(), Duration::from_millis(2), "s".into(), message(), None))).collect();
    // Hundreds of looks of the timer.
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(route.posts.load(Ordering::SeqCst), 0);
    route.turn(false);
    for send in sends {
        assert_eq!(send.await.expect("task"), Ok(HeldSend::Done));
    }
    assert_eq!(route.posts.load(Ordering::SeqCst), 22);
    assert_eq!(route.during_a_turn.load(Ordering::SeqCst), 0);
}

/// A chat whose turn closes right after the first looks at it.
#[derive(Clone)]
struct JustClosed {
    looks: Arc<AtomicUsize>,
    posts: Arc<AtomicUsize>,
}

impl Route for JustClosed {
    fn busy(&self, _session_key: &str) -> bool {
        self.looks.fetch_add(1, Ordering::SeqCst) < 2
    }

    async fn turn_ended(&self, _session_key: &str) {}

    async fn post(&self, _request: ChatRequest) -> Result<Answer, String> {
        self.posts.fetch_add(1, Ordering::SeqCst);
        Ok(Answer::Json { status: 202, body: Value::Null })
    }
}

/// Seen busy and then free before the send: it went beside the one whose
/// turn it was, two posts at once on one chat.
///
/// @covers TURN-CEILING-01
#[tokio::test(flavor = "multi_thread")]
async fn a_held_message_never_posts_while_another_send_has_the_chat() {
    let route = JustClosed { looks: Arc::default(), posts: Arc::default() };
    let other = chat_lane("closing").lock_owned().await;
    let send = tokio::spawn(send_held(route.clone(), Duration::from_millis(2), "closing".into(), message(), None));
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(route.posts.load(Ordering::SeqCst), 0);
    drop(other);
    assert_eq!(send.await.expect("task"), Ok(HeldSend::Done));
    assert_eq!(route.posts.load(Ordering::SeqCst), 1);
}
