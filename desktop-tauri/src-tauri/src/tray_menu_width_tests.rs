//! The menu is as wide as its cards: no native row widens it, so nothing is empty on their right.
//! Measured on a real NSMenu that is never shown.
//! @covers TRAY-MENU-01
//! TRAY_MENU_WIDTH_SNAPSHOT=<dir> cargo test --lib tray_menu_native also saves a picture of each case.

use super::tests::{menu_width, render};
use super::*;
use crate::tray_menu::{Node, Prefs, Snapshot};
use crate::tray_menu_pic::MENU_W;
use serde_json::{json, Value};

const NOW: i64 = 1_800_000_000;
const MIN: i64 = 60_000;
const DAY: i64 = 1_440 * MIN;
const NAMES: [&str; 11] = ["Topics", "Bottega online", "Studio · sito", "Giardino nel browser", "Orto di casa", "Camera oscura", "Archivio", "Allenamenti", "Il ricettario della nonna", "Stanze da ballo", "Arco"];

/// Eleven projects in one state, still for `still_ms`, the first with a priority arrow.
fn projects(state: &str, still_ms: i64) -> Vec<Value> {
    NAMES.iter().enumerate().map(|(i, name)| json!({
        "name": name, "title": name, "state": state, "claude": 53.1 - 4.0 * i as f64, "codex": 11.5, "muse": 0.4,
        "priority": if i == 0 { "alta" } else { "normale" },
        "lastSeen": { "at": NOW * 1000 - still_ms, "provider": "claude" }, "agents": { "count": 0, "list": [] },
    })).collect()
}

/// The first `n` projects at work, with a rate and a dozen agents each.
fn put_to_work(mut list: Vec<Value>, n: usize) -> Vec<Value> {
    for p in list.iter_mut().take(n) {
        let agents: Vec<Value> = (0..12).map(|k| json!({
            "kind": "sessione", "model": "Opus", "title": format!("Lavoro numero {k} con un titolo piuttosto lungo da leggere"),
            "startedAt": NOW * 1000 - 82 * MIN, "lastActivity": NOW * 1000 - 5_000,
            "use": { "tokens": 1_400_000, "hourTokens": 1_400_000, "pct": 1.2 }, "res": { "cpu": 12.5, "memMB": 11_300, "shared": 2 },
        })).collect();
        p["state"] = json!("attivo");
        p["agents"] = json!({ "count": 12, "list": agents });
    }
    list
}

fn menu_of(projects: Vec<Value>, event: &str) -> Vec<Node> {
    let account = |provider: &str, used: i64| json!({ "provider": provider, "email": format!("{provider}@example.org"), "used": used, "state": { "text": "in ritmo", "tone": "ok" },
        "windows": [{ "key": "week", "label": "7 g", "used": used, "reset": "dom 10:00", "tone": "ok" }] });
    let board = json!({
        "machines": [{ "id": "local", "name": "MacBook Pro", "state": "al lavoro", "level": 0, "lines": [], "metrics": [{ "key": "cpu", "pct": 55, "level": 0, "note": "12 core" }, { "key": "mem", "pct": 71, "level": 0, "note": "48 GB" }] }],
        "accounts": [account("claude", 40), account("codex", 22), account("muse", 9)],
    });
    let snap = Snapshot {
        board: Some(board.to_string()),
        live: Some(json!({ "projects": projects }).to_string()),
        automations: Some(json!({ "needsYou": 5, "broken": 2, "calendar": { "count": 72, "next": { "title": event, "at": (NOW + 7_200) * 1000 } } }).to_string()),
        ..Default::default()
    };
    let machines = crate::tray_menu_rich::machines_for(&[], &snap);
    crate::tray_menu_rich::build_menu_rich(&snap, Prefs::default(), NOW, &machines, true)
}

fn cases() -> Vec<(&'static str, Vec<Node>)> {
    let event = "Riunione di lavoro";
    let long_event = "Leggere la carta delle API, confrontarla con la nostra e scriverne le differenze".to_string();
    assert_eq!(long_event.chars().count(), 80);
    let mut one_braked = projects("fermo", 17 * 60 * MIN);
    one_braked[1]["state"] = json!("frenato");
    let mut long_name = projects("fermo", 3 * DAY);
    long_name[0]["title"] = json!("Un progetto con un nome lunghissimo che da solo attraverserebbe tutte le colonne della tabella");
    vec![
        ("still", menu_of(projects("fermo", 17 * 60 * MIN), event)),
        ("still-23-days", menu_of(projects("fermo", 23 * DAY), event)),
        ("still-82-minutes", menu_of(projects("fermo", 82 * MIN), event)),
        ("still-under-a-minute", menu_of(projects("fermo", 20_000), event)),
        ("at-work", menu_of(put_to_work(projects("fermo", 3 * DAY), 3), event)),
        ("one-braked", menu_of(one_braked, event)),
        ("eleven-braked", menu_of(projects("frenato", 3 * DAY), event)),
        ("at-work-and-braked", menu_of(put_to_work(projects("frenato", 3 * DAY), 2), event)),
        ("event-of-80-characters", menu_of(projects("fermo", 3 * DAY), &long_event)),
        ("long-project-name", menu_of(long_name, event)),
    ]
}

/// The submenus of `nodes`, at any depth.
fn submenus<'a>(nodes: &'a [Node], out: &mut Vec<&'a [Node]>) {
    for n in nodes {
        match n {
            Node::Icon { node, .. } => submenus(std::slice::from_ref(&**node), out),
            Node::Sub { children, .. } | Node::Card { children, .. } | Node::Row { children, .. } if !children.is_empty() => {
                out.push(children);
                submenus(children, out);
            }
            _ => {}
        }
    }
}

#[test]
fn the_menu_is_as_wide_as_its_cards_whatever_its_rows_say() {
    let mut wrong = Vec::new();
    for (name, menu) in cases() {
        if let Ok(dir) = std::env::var("TRAY_MENU_WIDTH_SNAPSHOT") {
            // dark only: the cards of `menu_of` are drawn with the dark palette
            std::fs::write(format!("{dir}/{name}.png"), unsafe { render(&menu, true, true) }).unwrap();
        }
        let width = unsafe { menu_width(&menu, true) };
        println!("{name}: {width} pt");
        if width != MENU_W as f64 {
            wrong.push(format!("{name}: {width}"));
        }
    }
    assert!(wrong.is_empty(), "the menu must be {MENU_W} pt wide: {wrong:?}");
}

#[test]
fn no_submenu_is_wider_than_the_menu() {
    let mut wrong = Vec::new();
    for (name, menu) in cases() {
        let mut subs = Vec::new();
        submenus(&menu, &mut subs);
        for (i, s) in subs.iter().enumerate() {
            let width = unsafe { menu_width(s, false) };
            if width > MENU_W as f64 {
                wrong.push(format!("{name}, submenu {i}: {width}"));
            }
        }
    }
    assert!(wrong.is_empty(), "wider than {MENU_W} pt: {wrong:?}");
}

fn project_row(name: &str, state: &str) -> TableRow {
    TableRow { cells: [name, "12,3", "–", "–", "44k", state].map(String::from).to_vec(), header: false, tabs: crate::tray_menu::Table::Projects.tabs(), look: Look { bold: true, arrow_slot: true, ..Look::default() } }
}

/// The last column ends on its stop whatever it holds: centred on it, as it was on Apple Silicon, each value
/// ended elsewhere and the longest one set the width of the menu.
#[test]
fn values_end_on_the_same_x_whatever_their_length() {
    let end = *crate::tray_menu::Table::Projects.tabs().last().unwrap();
    for state in ["▸ 2", "▸ 12", "☾ 3 g", "☾ 23 g", "☾ 17 h", "⏸ frenato", "⏱ coda", "–"] {
        let size: NSSize = unsafe { msg_send![row_title(&project_row("Topics", state)), size] };
        assert!((size.width - end).abs() < 1.0, "«{state}» ends at {}, not at {end}", size.width);
    }
}

/// A paragraph takes the style of its first character, and a row starts with an icon: one without the stops left
/// the columns to AppKit's own 28 point steps, in some processes and not in others.
#[test]
fn every_character_of_a_row_carries_its_columns_icons_included() {
    for state in ["▸ 2", "☾ 23 g", "–"] {
        unsafe {
            let row = project_row("Topics", state);
            let title = row_title(&row);
            let len: usize = msg_send![title, length];
            let without: Vec<usize> = (0..len)
                .filter(|&at| {
                    let para: id = msg_send![title, attribute: ns("NSParagraphStyle"), atIndex: at, effectiveRange: std::ptr::null_mut::<objc2_foundation::NSRange>()];
                    let stops: id = if para == nil { nil } else { msg_send![para, tabStops] };
                    let count: usize = if stops == nil { 0 } else { msg_send![stops, count] };
                    count != row.tabs.len()
                })
                .collect();
            assert!(without.is_empty(), "«{state}»: no columns on characters {without:?} of {len}");
        }
    }
}

#[test]
fn a_real_project_name_is_whole_and_an_endless_one_gives_way_to_the_numbers() {
    let text = |name: &str| unsafe { string_of(msg_send![row_title(&project_row(name, "☾ 23 g")), string]).unwrap() };
    for name in NAMES {
        assert!(text(name).contains(name), "cut: {}", text(name));
    }
    let long = "Un progetto con un nome lunghissimo che attraversa le colonne";
    assert!(text(long).contains('…'), "{}", text(long));
    let size: NSSize = unsafe { msg_send![row_title(&project_row(long, "☾ 23 g")), size] };
    assert!(size.width <= crate::tray_menu::TAB_MAX + 1.0, "{}", size.width);
}

#[test]
fn a_long_summary_takes_one_more_line_and_loses_nothing() {
    let under = "4 lavori in corso in 3 progetti su 14 · 11 frenati dal limite del piano · token della settimana: % dell'abbonamento";
    let head = TableRow { cells: vec!["PROGETTI".into(), crate::tray_menu::second_line(under)], header: true, tabs: crate::tray_menu::Table::Projects.tabs(), look: Look::default() };
    let text = unsafe { string_of(msg_send![row_title(&head), string]).unwrap() };
    assert_eq!(text.lines().count(), 3, "{text}");
    assert_eq!(text.lines().skip(1).collect::<Vec<_>>().join(" · "), under);
}
