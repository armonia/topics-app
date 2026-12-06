// The service keeps the Mac awake only while a turn runs or the outbox has rows waiting; a transition of the WhatsApp link
// is written to the log. A stand-in command plays caffeinate, so nothing here touches the real power assertions.
use jarvis_channels::awake::{Keeper, busy};
use jarvis_channels::channels::whatsapp::set_link_noted;
use jarvis_channels::store;

fn log_count(db: &store::Db, what: &str) -> i64 {
    db.lock().unwrap().query_row("SELECT COUNT(*) FROM log WHERE what = ?1", [what], |r| r.get(0)).unwrap()
}

#[test]
fn busy_means_a_turn_in_progress_or_outbox_rows_waiting() {
    let db = store::open(":memory:").unwrap();
    assert!(!busy(&db));
    db.lock().unwrap().execute("INSERT INTO turns (key, channel, chat, chat_type, text, status, created) VALUES ('k', 'whatsapp', '1', 'dm', '', 'pending', 1)", []).unwrap();
    assert!(busy(&db), "a turn in progress");
    db.lock().unwrap().execute("UPDATE turns SET status = 'done'", []).unwrap();
    assert!(!busy(&db));
    db.lock().unwrap().execute("INSERT INTO outbox (channel, chat, text, origin, status, next_at, created) VALUES ('whatsapp', '1', 'x', 'o', 'pending', 5, 1)", []).unwrap();
    assert!(busy(&db), "a row waiting, or to retry later (pending with a later next_at)");
    db.lock().unwrap().execute("UPDATE outbox SET status = 'sent'", []).unwrap();
    assert!(!busy(&db), "everything sent: the Mac may sleep");
}

#[test]
fn the_keeper_holds_while_busy_and_releases_when_idle() {
    let mut k = Keeper::with_command(vec!["/bin/sleep".into(), "300".into()]);
    assert!(!k.holding());
    k.sync(true);
    assert!(k.holding(), "assertion held while there is work");
    k.sync(true);
    assert!(k.holding(), "a second round does not start another one");
    k.sync(false);
    assert!(!k.holding(), "released as soon as idle");
    k.sync(true);
    assert!(k.holding(), "held again for the next work");
}

#[test]
fn a_keeper_with_nothing_to_run_is_a_no_op() {
    // what `Keeper::system()` is outside macOS or with JARVIS_KEEP_AWAKE=0
    let mut k = Keeper::with_command(vec![]);
    k.sync(true);
    assert!(!k.holding());
}

#[test]
fn the_whatsapp_link_writes_one_event_per_transition() {
    let db = store::open(":memory:").unwrap();
    let dir = std::env::temp_dir().join(format!("jc-awake-link-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    set_link_noted(&dir, true, Some(&db));
    assert_eq!((log_count(&db, "whatsapp_caduto"), log_count(&db, "whatsapp_ripreso")), (0, 0), "first connection: no transition");
    set_link_noted(&dir, true, Some(&db));
    set_link_noted(&dir, false, Some(&db));
    set_link_noted(&dir, false, Some(&db));
    assert_eq!((log_count(&db, "whatsapp_caduto"), log_count(&db, "whatsapp_ripreso")), (1, 0), "connected to not connected, once");
    set_link_noted(&dir, true, Some(&db));
    set_link_noted(&dir, true, Some(&db));
    assert_eq!((log_count(&db, "whatsapp_caduto"), log_count(&db, "whatsapp_ripreso")), (1, 1), "back, once");
    let _ = std::fs::remove_dir_all(&dir);
}
