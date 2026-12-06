//! The accounts submenu from a realistic board (`tray_board_accounts.json`, names made up) and every click of it
//! against a fake service: the request that leaves is the one the hub or the proxy expects.

use super::*;
use crate::tray_menu::{action_for, dump_text, Action, Prefs, Snapshot};
use serde_json::json;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::mpsc;
use std::time::Duration;

const BOARD: &str = include_str!("tray_board_accounts.json");
/// The proxy's `/api/profiles` for the same accounts (the shape of the live answer, trimmed to what is read).
const PROFILES: &str = r#"{"profiles":[
 {"name":"auto-11","label":"lavoro@example.com","isActive":true,"disabled":false,"priority":1},
 {"name":"auto-12","label":"studio@example.com","isActive":false,"disabled":false,"priority":0},
 {"name":"auto-13","label":"riserva@example.com","isActive":false,"disabled":false,"priority":0}]}"#;

fn board() -> Value {
    serde_json::from_str(BOARD).unwrap()
}

fn profiles() -> Value {
    serde_json::from_str(PROFILES).unwrap()
}

/// One connection answered with `status`; the raw request comes back on the channel.
fn fake(status: &str) -> (String, mpsc::Receiver<String>) {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", l.local_addr().unwrap());
    let (tx, rx) = mpsc::channel();
    let status = status.to_string();
    std::thread::spawn(move || {
        if let Ok((mut c, _)) = l.accept() {
            let mut buf = [0u8; 4096];
            let k = c.read(&mut buf).unwrap_or(0);
            let _ = tx.send(String::from_utf8_lossy(&buf[..k]).to_string());
            let _ = c.write_all(format!("HTTP/1.0 {status}\r\n\r\n{{}}").as_bytes());
        }
    });
    (base, rx)
}

/// The id of the clickable row whose label is `label`, anywhere under `nodes`.
fn id_of(nodes: &[Node], label: &str) -> Option<String> {
    nodes.iter().find_map(|n| match n {
        Node::Item { id, label: l, enabled: true } if l == label => Some(id.clone()),
        Node::Sub { children, .. } | Node::Card { children, .. } | Node::Row { children, .. } => id_of(children, label),
        Node::Icon { node, .. } => id_of(std::slice::from_ref(&**node), label),
        _ => None,
    })
}

/// The children of the submenu called `label`.
fn sub_of(nodes: &[Node], label: &str) -> Option<Vec<Node>> {
    nodes.iter().find_map(|n| match n {
        Node::Sub { label: l, children } if l == label => Some(children.clone()),
        Node::Sub { children, .. } | Node::Card { children, .. } | Node::Row { children, .. } => sub_of(children, label),
        Node::Icon { node, .. } => sub_of(std::slice::from_ref(&**node), label),
        _ => None,
    })
}

/// Runs the action of a row against a fake service and returns whether it succeeded and the request it sent.
fn send(action: Action, status: &str) -> (bool, String) {
    let (base, rx) = fake(status);
    let ok = match action {
        Action::Http { method, path, body } | Action::Switchboard { method, path, body } => crate::tray_menu::http_send(&base, method, &path, body.as_ref()),
        Action::ArchiveAccount { name, .. } => crate::tray_menu::archive_account(&base, &name),
        other => panic!("not a request: {other:?}"),
    };
    (ok, rx.recv_timeout(Duration::from_secs(3)).unwrap())
}

fn accounts() -> Vec<Node> {
    vec![accounts_node(&board(), &profiles()).expect("the board has keys, accounts and archived ones")]
}

#[test]
fn tray_accounts_menu_lists_keys_in_order_accounts_to_archive_and_archived_ones() {
    let t = dump_text(&accounts());
    let want = "Account e chiavi
  Chiavi di riserva
    Quando tutti gli abbonamenti sono finiti il proxy passa alle chiavi API, in quest'ordine.
    1. Chiave Console Studio ✓
      Disattiva
      Sposta giù
    2. Chiave progetto Clienti
      Attiva
      Sposta su
      Sposta giù
    3. Chiave di prova ✓
      Disattiva
      Sposta su
  Archivia studio@example.com…
  Archivia riserva@example.com…
  Archiviati
    Ripristina vecchio@example.com · archiviato il 18/11
    Ripristina prove@example.com · archiviato il 24/11
    Il token risponde da studio@example.com
";
    assert_eq!(t, want);
    // the account in use is not offered (the hub would refuse it); no proxy id is ever on screen
    assert!(!t.contains("lavoro@"), "{t}");
    assert!(!t.contains("auto-") && !t.contains("arch-"), "ids are not labels: {t}");
}

#[test]
fn tray_an_archived_accounts_note_is_a_short_grey_row_under_it() {
    // the live shape: two archived logins with the same email, one with the hub's note
    let b = json!({"archived": [
        {"id": "x/auto-1", "name": "auto-1", "label": "claude@example.com", "archivedAt": 1796494330988_i64},
        {"id": "y/auto-4", "name": "auto-4", "label": "claude@example.com", "archivedAt": 1795119241972_i64,
         "note": "auto-4 era etichettato claude@example.com ma il token risponde dall organizzazione di hi@example.com (befac284, come auto-5). Tolto il 19/11 21:20; cap spostato su auto-1, il claude@example.com vero (org 309bd37c)."}]});
    let menu = [accounts_node(&b, &Value::Null).unwrap()];
    let t = dump_text(&menu);
    let lines: Vec<&str> = t.lines().map(str::trim).collect();
    let row = lines.iter().position(|l| l.starts_with("Ripristina claude@example.com · archiviato il 19/11")).expect("the restore row with the note");
    let under = lines[row + 1];
    // right under its row: the note names another email, so the row says whose the token is, no proxy id
    assert_eq!(under, "Il token risponde da hi@example.com");
    // a row that says something, not a click: disabled, no action
    assert!(id_of(&menu, under).is_none(), "the note is not clickable");
    // the row without a note has none under it
    let other = lines.iter().position(|l| l.starts_with("Ripristina claude@example.com · archiviato il 05/12")).unwrap();
    assert!(lines.get(other + 1).map_or(true, |l| l.starts_with("Ripristina")), "{t}");
    // the rule is about any note: another email, at any place and with any punctuation around it
    assert_eq!(archived_note_line("Login rifatto, ora è di Altro.Nome@example.org.", "claude@example.com").as_deref(), Some("Il token risponde da Altro.Nome@example.org"));
    // only its own email: no other account to name, the note is cut at a word near 50 characters, ids left out
    let own = "auto-4 era etichettato claude@example.com e il token del 19/11 non risponde più (befac284), tolto a mano";
    let line = archived_note_line(own, "CLAUDE@example.com").unwrap();
    assert!(line.starts_with("Era etichettato claude@example.com") && line.ends_with('…') && line.chars().count() <= 50, "{line}");
    assert!(!line.contains("auto-") && !line.contains("befac284"), "{line}");
    // a short note stays whole; a note made only of ids leaves no row
    assert_eq!(archived_note_line("token scaduto", "a@b.c").as_deref(), Some("Token scaduto"));
    assert_eq!(archived_note_line("auto-4 (befac284)", "a@b.c"), None);
}

#[test]
fn tray_key_move_follows_the_rule_of_the_account_pane() {
    // keyMove: one above the neighbour going up, one below going down, nothing at the edges
    let keys = reserve_keys(&board());
    assert_eq!(keys.iter().map(|k| k.priority).collect::<Vec<_>>(), [30, 20, 10]);
    assert_eq!((key_move(&keys, 1, -1), key_move(&keys, 1, 1)), (Some(31), Some(9)));
    assert_eq!((key_move(&keys, 0, -1), key_move(&keys, 2, 1), key_move(&keys, 9, 1)), (None, None, None));
}

#[test]
fn tray_keys_follow_the_hubs_position_not_the_order_of_the_answer() {
    let b = json!({"reserveKeys": {"say": "", "keys": [
        {"name": "b", "label": "Seconda", "priority": 5, "position": 2},
        {"name": "a", "label": "", "priority": 9, "position": 1}]}});
    let t = dump_text(&[accounts_node(&b, &Value::Null).unwrap()]);
    assert!(t.contains("1. Chiave 1 ✓") && t.contains("2. Seconda ✓"), "a key without a label is called by its place: {t}");
    assert!(t.find("1. Chiave 1").unwrap() < t.find("2. Seconda").unwrap(), "{t}");
}

#[test]
fn tray_switching_a_key_patches_the_proxy() {
    let menu = accounts();
    let off = id_of(&menu, "Attiva").expect("the disabled key can be switched on");
    let (ok, req) = send(action_for(&off, &None).unwrap(), "200 OK");
    assert!(ok && req.starts_with("PATCH /api/api-profiles "), "{req}");
    assert!(req.contains(r#""name":"auto-7""#) && req.contains(r#""disabled":false"#), "{req}");
    let keys = sub_of(&menu, "1. Chiave Console Studio ✓").unwrap();
    let (_, req) = send(action_for(&id_of(&keys, "Disattiva").unwrap(), &None).unwrap(), "200 OK");
    assert!(req.contains(r#""name":"auto-4""#) && req.contains(r#""disabled":true"#), "{req}");
}

#[test]
fn tray_moving_a_key_sends_the_new_priority_to_the_proxy() {
    let second = sub_of(&accounts(), "2. Chiave progetto Clienti").unwrap();
    let (ok, req) = send(action_for(&id_of(&second, "Sposta su").unwrap(), &None).unwrap(), "200 OK");
    assert!(ok && req.starts_with("PATCH /api/api-profiles ") && req.contains(r#""name":"auto-7""#) && req.contains(r#""priority":31"#), "{req}");
    let (_, req) = send(action_for(&id_of(&second, "Sposta giù").unwrap(), &None).unwrap(), "200 OK");
    assert!(req.contains(r#""priority":9"#), "{req}");
    assert_eq!(action_for("key-priority:auto-7:alta", &None), None, "a priority is a number");
    assert_eq!(action_for("key-toggle:auto-7:2", &None), None, "a switch is on or off");
}

#[test]
fn tray_archiving_asks_with_the_email_then_calls_the_hub_and_a_refusal_is_not_success() {
    let id = id_of(&accounts(), "Archivia studio@example.com…").unwrap();
    let Some(Action::ArchiveAccount { name, who, confirm }) = action_for(&id, &None) else { panic!("not an archive: {id}") };
    // the hub archives by the proxy's name, the person reads the email
    assert_eq!((name.as_str(), who.as_str()), ("auto-12", "studio@example.com"));
    assert!(confirm.starts_with("Archiviare studio@example.com?") && confirm.contains("Archiviati"), "{confirm}");
    let action = Action::ArchiveAccount { name, who, confirm };
    let (ok, req) = send(action.clone(), "200 OK");
    assert!(ok && req.starts_with("POST /api/accounts/archive ") && req.contains(r#"{"name":"auto-12"}"#), "{req}");
    let (ok, _) = send(action, "409 Conflict");
    assert!(!ok, "the hub refuses the account in use: the tray must say it did not happen");
}

#[test]
fn tray_restoring_sends_the_archived_id_as_the_hub_gave_it() {
    let id = id_of(&accounts(), "Ripristina vecchio@example.com · archiviato il 18/11").unwrap();
    let (ok, req) = send(action_for(&id, &None).unwrap(), "200 OK");
    assert!(ok && req.starts_with("POST /api/accounts/restore ") && req.contains(r#"{"id":"arch-1"}"#), "{req}");
    // a numeric id goes back as a number, not as text
    let b = json!({"archived": [{"id": 42, "label": "x@y.z"}]});
    let id = id_of(&[accounts_node(&b, &Value::Null).unwrap()], "Ripristina x@y.z").unwrap();
    let (_, req) = send(action_for(&id, &None).unwrap(), "200 OK");
    assert!(req.contains(r#"{"id":42}"#), "{req}");
    assert_eq!(action_for("account-restore:{}", &None), None);
}

#[test]
fn tray_an_older_hub_gets_no_accounts_menu() {
    // no keys, no `archived`: the hub cannot archive, so no row that would only fail, even with the proxy's logins
    let b = json!({"accounts": [{"provider": "claude", "name": "x", "email": "x@y.z"}]});
    assert!(accounts_node(&b, &profiles()).is_none());
}

/// The whole rich menu with the realistic board: the accounts sit in the options, right after the limits. The text
/// goes to `/tmp/tray-menu-dump.txt` for the eye.
#[test]
fn tray_rich_menu_has_the_accounts_next_to_the_limits() {
    let sn = Snapshot { board: Some(BOARD.into()), profiles: Some(PROFILES.into()), ..Default::default() };
    let menu = crate::tray_menu_rich::build_menu_rich(&sn, Prefs::default(), 1_796_500_000, &[], true);
    let t = dump_text(&menu);
    let at = |w: &str| t.find(w).unwrap_or_else(|| panic!("missing «{w}» in:\n{t}"));
    let order = ["[card quota]", "Altri abbonamenti e opzioni", "Limiti degli abbonamenti", "Account e chiavi", "Chiavi di riserva", "Archiviati", "Nuova chat"];
    let pos: Vec<usize> = order.iter().map(|w| at(w)).collect();
    assert!(pos.windows(2).all(|w| w[0] < w[1]), "wrong order: {pos:?}\n{t}");
    // every new row does something
    let mut ids = Vec::new();
    fn walk(nodes: &[Node], out: &mut Vec<String>) {
        for n in nodes {
            match n {
                Node::Item { id, enabled: true, .. } if id.starts_with("key-") || id.starts_with("account-") => out.push(id.clone()),
                Node::Sub { children, .. } | Node::Card { children, .. } | Node::Row { children, .. } => walk(children, out),
                Node::Icon { node, .. } => walk(std::slice::from_ref(&**node), out),
                _ => {}
            }
        }
    }
    walk(&menu, &mut ids);
    // seven rows for the three keys (switch and moves), two to archive, two to restore
    assert_eq!(ids.len(), 7 + 2 + 2, "{ids:?}");
    assert!(ids.iter().all(|i| action_for(i, &None).is_some()), "{ids:?}");
    let dir = if cfg!(unix) { std::path::PathBuf::from("/tmp") } else { std::env::temp_dir() };
    std::fs::write(dir.join("tray-menu-dump.txt"), &t).unwrap();
}
