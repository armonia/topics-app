use super::*;
use crate::tray_menu::dump_text;

const NOW: i64 = 1_797_266_400;

fn board(items: &str) -> Option<String> {
    Some(format!("{{\"work\":[{items}]}}"))
}

#[test]
fn the_place_word_is_the_hubs_own() {
    assert_eq!(place_word("mac"), Some("sul Mac"));
    assert_eq!(place_word("pc"), Some("sul PC"));
    assert_eq!(place_word(" Cloud "), Some("sul cloud"));
    for x in ["", "wait", "hetzner", "?"] {
        assert_eq!(place_word(x), None, "{x}");
    }
}

#[test]
fn the_label_counts_running_jobs_by_place_and_each_row_says_where() {
    let q = board(
        r#"{"kind":"delega","state":"in corso","where":"cloud","project":"katana-web","title":"CONTESTO COMUNE\nbuild","startedAt":1797266028047},
           {"kind":"delega","state":"in corso","where":"mac","title":"riordina le note","startedAt":1797266100000},
           {"kind":"delega","state":"in corso","where":"cloud","title":"secondo"},
           {"kind":"delega","state":"in corso","title":"senza posto"},
           {"kind":"delega","state":"finito","where":"pc","title":"finito"},
           {"kind":"sessione","state":"in corso","title":"una chat"}"#,
    );
    let text = dump_text(&delegated_nodes(&q, NOW));
    let mut lines = text.lines();
    assert_eq!(lines.next(), Some("Deleghe in corso: 4 · 2 sul cloud, 1 sul Mac"));
    assert!(text.contains("  katana-web · CONTESTO COMUNE · sul cloud · da "), "{text}");
    assert!(text.contains("  riordina le note · sul Mac · da "), "{text}");
    // no place from the hub, no place word
    assert!(text.lines().any(|l| l.trim() == "senza posto"), "{text}");
    assert!(!text.contains("finito") && !text.contains("una chat"), "{text}");
}

#[test]
fn place_counts_follow_the_data() {
    let v = parse(&board(r#"{"kind":"delega","state":"in corso","where":"pc"},{"kind":"delega","state":"in corso","where":"pc"},{"kind":"delega","state":"in coda","where":"cloud"}"#));
    assert_eq!(place_counts(&v), vec![("sul PC", 2)]);
}

#[test]
fn nothing_running_or_no_answer_is_no_menu() {
    assert!(delegated_nodes(&None, NOW).is_empty());
    assert!(delegated_nodes(&board(r#"{"kind":"delega","state":"finito","where":"cloud"}"#), NOW).is_empty());
    let unknown = dump_text(&delegated_nodes(&board(r#"{"kind":"delega","state":"in corso","where":"wait","title":"x"}"#), NOW));
    assert_eq!(unknown.lines().next(), Some("Deleghe in corso: 1"));
}
