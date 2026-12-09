// A group message naming a private-life term is refused and logged; the same text in a direct chat goes out.
use jarvis_channels::outbox::{Message, Outbox, Outcome};
use jarvis_channels::store;

const GROUP: &str = "120363000000000000@g.us";
const DM: &str = "390000000001@s.whatsapp.net";

fn send(o: &Outbox, chat: &str, text: &str) -> Outcome {
    o.enqueue_checked(Message { channel: "whatsapp", chat, thread: None, text, origin: "invio:1", media: None }, None)
}

#[test]
fn private_term_is_stopped_in_a_group_and_passes_in_a_direct_chat() {
    let dir = std::env::temp_dir().join(format!("private-terms-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("terms.txt");
    std::fs::write(&file, "# comment\nmoonflower\n").unwrap();
    unsafe { std::env::set_var("JARVIS_PRIVATE_TERMS_FILE", &file) };
    let db = store::open(":memory:").unwrap();
    let outbox = Outbox::writer(db.clone());

    assert!(matches!(send(&outbox, GROUP, "Ho letto la tua Moonflower ieri"), Outcome::Refused(_)));
    assert!(matches!(send(&outbox, GROUP, "Testo neutro per il gruppo"), Outcome::Queued(_)));
    assert!(matches!(send(&outbox, DM, "Ho letto la tua Moonflower ieri"), Outcome::Queued(_)));
    let stopped: i64 = db.lock().unwrap().query_row("SELECT COUNT(*) FROM log WHERE what = 'termine_privato'", [], |r| r.get(0)).unwrap();
    assert_eq!(stopped, 1);
    std::fs::remove_dir_all(&dir).ok();
}
