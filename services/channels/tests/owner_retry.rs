//! Un messaggio del proprietario fermato da un guasto che passa non si perde (misura 17/11-01/12: 12 suoi turni falliti, 9 per
//! Topics irraggiungibile, riavviato o chiuso da fuori e Switchboard giù; il 26/11 «I sei?» risposto dopo 13,5 ore).
//! Prima riprovavano da soli solo i lavori programmati; ora anche lui, a 5, 15, 45 minuti. Le due ore del tetto del turno
//! non si rifanno. Gli ospiti come prima.
mod common;
use common::{device_in_rome, rome};
use jarvis_channels::channel::Inbound;
use jarvis_channels::cron::Deliver;
use jarvis_channels::outbox::Outbox;
use jarvis_channels::rules::{Group, Rules};
use jarvis_channels::store::{self, Db};
use jarvis_channels::turn::{TurnConfig, TurnQueue};
use std::collections::HashMap;
use std::sync::Arc;

const BIN: &str = env!("CARGO_BIN_EXE_jarvis-channels");
/// Il testo vero dei turni del 18/11 e del 30/11 (due turni veri).
const TOPICS_DOWN: &str = "Topics non risponde: timeout: connect ";
/// I turni del 18 e del 26/11 (994699, 994700, 996451): il motore l'ha dichiarato dopo aver aspettato la ripresa di Topics.
const RESTART_CUT: &str = "Topics: turno chiuso come cut-by-restart: ";

fn engine(why: Option<&str>) -> TurnConfig {
    let cmd = match why {
        Some(w) => vec![BIN.into(), "fake-engine".into(), w.into(), "0".into(), "1".into()],
        None => vec![BIN.into(), "fake-engine".into(), "risposta: ".into()],
    };
    TurnConfig { cmd, max_seconds: 20 }
}

fn queue(db: &Db, why: Option<&str>, now: i64) -> Arc<TurnQueue> {
    device_in_rome();
    let rules = Rules {
        owners: vec!["f:7".into()],
        dm: HashMap::from([("f".to_string(), vec!["7".to_string(), "9".to_string()])]),
        groups: vec![Group { channel: "f".into(), chat: "g".into(), active: true, ..Default::default() }],
        ..Default::default()
    };
    let q = TurnQueue::new(db.clone(), Arc::new(Outbox::new(db.clone(), HashMap::new(), None)), engine(why), rules);
    q.set_clock(Some(now));
    q.set_main_chat(Some(Deliver { channel: "f".into(), chat: "owner".into(), thread: None }));
    q.set_pace_url("http://127.0.0.1:9/api/pace");
    q
}

fn dm(user: &str, text: &str) -> Inbound {
    Inbound { channel: "f".into(), account: "default".into(), chat: format!("dm{user}"), user: user.into(), chat_type: "dm", text: text.into(), msg_id: Some(format!("dm{user}-{text}")), ..Default::default() }
}

fn statuses(db: &Db) -> Vec<String> {
    let c = db.lock().unwrap();
    let mut q = c.prepare("SELECT status FROM turns ORDER BY id").unwrap();
    q.query_map([], |r| r.get(0)).unwrap().filter_map(Result::ok).collect()
}

fn said(db: &Db, chat: &str) -> Vec<String> {
    let c = db.lock().unwrap();
    let mut q = c.prepare("SELECT text FROM outbox WHERE chat = ?1 ORDER BY id").unwrap();
    q.query_map([chat], |r| r.get(0)).unwrap().filter_map(Result::ok).collect()
}

#[tokio::test]
async fn owners_message_hit_by_topics_down_waits_and_is_answered_when_topics_is_back() {
    let db = store::open(":memory:").unwrap();
    let t = rome(30, 9, 41);
    let down = queue(&db, Some(TOPICS_DOWN), t);
    assert!(down.receive(&dm("7", "I sei?")));
    down.idle().await;
    assert_eq!(statuses(&db), ["held"], "il guasto passa: il messaggio aspetta, non si chiude con ❌");
    let first = said(&db, "dm7");
    assert_eq!(first.len(), 1, "{first:?}");
    assert!(first[0].starts_with("⏳ Mi sono fermato: Topics non rispondeva") && first[0].contains("fra 5 minuti"), "{}", first[0]);
    assert!(!first.iter().any(|s| s.starts_with('❌')), "{first:?}");
    // prima della pausa niente; dopo, Topics risponde e la risposta arriva nella stessa chat
    assert_eq!(queue(&db, None, t + 60_000).quota_tick(t + 60_000), 0);
    let back = queue(&db, None, t + 6 * 60_000);
    assert_eq!(back.quota_tick(t + 6 * 60_000), 1, "riparte dopo 5 minuti");
    back.idle().await;
    assert_eq!(statuses(&db), ["done"]);
    assert_eq!(said(&db, "dm7").last().map(String::as_str), Some("risposta: I sei?"));
}

#[tokio::test]
async fn a_turn_cut_by_a_topics_restart_is_retried_like_a_cron() {
    let db = store::open(":memory:").unwrap();
    let t = rome(26, 12, 33);
    let cut = queue(&db, Some(RESTART_CUT), t);
    assert!(cut.receive(&dm("7", "a")));
    cut.idle().await;
    assert_eq!(statuses(&db), ["held"]);
    let back = queue(&db, None, t + 6 * 60_000);
    assert_eq!(back.quota_tick(t + 6 * 60_000), 1);
    back.idle().await;
    assert_eq!(statuses(&db), ["done"]);
}

#[tokio::test]
async fn a_guest_is_not_retried_for_him() {
    let db = store::open(":memory:").unwrap();
    let t = rome(26, 12, 33);
    let guest = queue(&db, Some(TOPICS_DOWN), t);
    assert!(guest.receive(&dm("9", "b")));
    guest.idle().await;
    assert_eq!(statuses(&db), ["failed"], "l'ospite come prima");
    assert_eq!(queue(&db, None, t + 3_600_000).quota_tick(t + 3_600_000), 0, "nessuna ripresa");
}
