//! The quota cards from a realistic board (`tray_board_accounts.json`, names made up): the API credit about to
//! expire reads as a warning, a switched-off subscription says so in grey, the per-model window stays on a spent
//! card. The panel is drawn and saved as a PNG for the eye.

use super::*;
use std::path::PathBuf;

const BOARD: &str = include_str!("tray_board_accounts.json");

fn card<'a>(cards: &'a [QuotaCard], who: &str) -> &'a QuotaCard {
    cards.iter().find(|c| c.who == who).unwrap_or_else(|| panic!("no card for {who}"))
}

fn out_dir() -> PathBuf {
    if cfg!(unix) { PathBuf::from("/tmp") } else { std::env::temp_dir() }
}

/// The panel on the menu's own background, as the menu shows it (the card alone is transparent).
fn png_on_menu(pic: &Pic, dark: bool) -> Vec<u8> {
    let bg = if dark { 40u8 } else { 236 };
    let mut px = Vec::with_capacity(pic.cv.px.len());
    for c in pic.cv.px.chunks(4) {
        let a = c[3] as f32 / 255.0;
        for k in 0..3 {
            px.push((c[k] as f32 * a + bg as f32 * (1.0 - a)) as u8);
        }
        px.push(255);
    }
    let mut out = Vec::new();
    let mut enc = png::Encoder::new(&mut out, pic.cv.w, pic.cv.h);
    enc.set_color(png::ColorType::Rgba);
    enc.set_depth(png::BitDepth::Eight);
    enc.write_header().unwrap().write_image_data(&px).unwrap();
    out
}

fn api_row(c: &QuotaCard) -> &Minor {
    c.minors.iter().find(|m| m.label == "API").expect("an API row")
}

#[test]
fn tray_an_api_credit_about_to_expire_reads_as_a_warning() {
    let cards = quota_cards(BOARD);
    // tests pin the zone to +1 h: midnight of Wednesday the 9th, local, with its day word
    let m = api_row(card(&cards, "lavoro@example.com"));
    assert_eq!((m.level, m.alert, m.reset, m.right.as_str()), (1, true, false, "scade mer 09/12"));
    // what runs out is what is left, to the cent
    assert_eq!(m.value, "$187,60");
    // one that renews stays a quiet renewal date, with its day, and its figure is what is left too
    let m = api_row(card(&cards, "studio@example.com"));
    assert_eq!((m.level, m.alert, m.reset, m.renews, m.right.as_str(), m.value.as_str()), (0, false, true, true, "ven 18/12", "$199,66"));
}

#[test]
fn tray_a_credit_that_renews_never_reads_as_an_end() {
    // the hub's `reset` wins over `expiring`: a credit that renews on the 9th is not «scade» allow-italian: quoted card wording
    let body = r#"{"accounts":[{"provider":"claude","email":"a@b.c","api":{"label":"API","value":"$0,15/200","right":"09/12","reset":true,"tone":"ok","left":199.85,"expiresAt":1796770800000,"expiring":true}}]}"#;
    let m = api_row(&quota_cards(body)[0]).clone();
    assert_eq!((m.level, m.alert, m.reset, m.renews, m.right.as_str()), (0, false, true, true, "mer 09/12"));
    // from a card a little narrower than the panel's up: never «scade», always the renewal or its date whole allow-italian: quoted card wording
    for iw in (140..=400).step_by(10) {
        let f = minor_fit(&m, iw as f32);
        assert!(!f.note.contains("scade"), "width {iw}: {f:?}");
        // in words, or the date with the refresh arrow: a bare date would read as an end
        assert!(f.note.starts_with("si rinnova") || (f.note.ends_with("09/12") && f.arrow), "width {iw}: {f:?}");
    }
    // with room it says so in words, day word included
    assert_eq!(minor_fit(&m, 400.0).note, "si rinnova mer 09/12");
    // without `reset`, near its end and without the hub's words: «scade» and the day from `expiresAt` allow-italian: quoted card wording
    let body = r#"{"accounts":[{"provider":"claude","email":"a@b.c","api":{"label":"API","value":"$5","right":"09/12","reset":false,"tone":"ok","expiresAt":1796770800000,"expiring":true}}]}"#;
    let m = api_row(&quota_cards(body)[0]).clone();
    assert_eq!((m.level, m.alert, m.reset, m.renews, m.right.as_str()), (1, true, false, false, "scade mer 09/12"));
}

#[test]
fn tray_the_api_column_shows_what_is_left_to_the_cent() {
    assert_eq!(money(199.85), "$199,85");
    assert_eq!(money(187.6), "$187,60");
    assert_eq!(money(200.0), "$200");
    assert_eq!(money(0.0), "$0");
    // the live shape: spent $0,15 of 200 reads «$199,85», never the rounded «$200» or the spent figure
    let body = r#"{"accounts":[{"provider":"claude","email":"a@b.c","api":{"label":"API","value":"$0,15/200","right":"scade 12/12","reset":false,"tone":"warn","left":199.85,"spent":0.15,"granted":200,"expiresAt":1797033600000,"expiring":true}}]}"#;
    assert_eq!(api_row(&quota_cards(body)[0]).value, "$199,85");
    // no `left` (no credit): the hub's figure stays
    assert_eq!(api_row(card(&quota_cards(BOARD), "riserva@example.com")).value, "$0");
}

#[test]
fn tray_a_switched_off_subscription_says_so_in_grey_instead_of_its_pace() {
    let cards = quota_cards(BOARD);
    let muse = card(&cards, "Muse");
    assert_eq!(muse.state, "Spento dal 05/12");
    assert!(muse.state_muted && muse.needle.is_none() && muse.state_level == 0, "{muse:?}");
    assert_eq!(muse.state_icon, "xmark.circle");
    assert_eq!(muse.minors[0].whole, "Abbonamento scaduto", "the reason gets a row of its own: {:?}", muse.minors);
    // a subscription that is off has no pace: no forecast of its end, no pace row, no mark of the time gone by
    assert!(!muse.minors.iter().any(|m| m.label == "Finisce" || m.whole.starts_with("Ritmo")), "{:?}", muse.minors);
    assert!(muse.week.as_ref().unwrap().mark.is_none() && muse.five_hour.as_ref().unwrap().mark.is_none(), "{muse:?}");
    // a live card keeps them
    let work = card(&cards, "lavoro@example.com");
    assert!(work.minors.iter().any(|m| m.label == "Finisce") && work.week.as_ref().unwrap().mark.is_some(), "{work:?}");
    // an active subscription changes nothing
    let work = card(&cards, "lavoro@example.com");
    assert!(!work.state_muted && work.state == "sopra ritmo" && work.needle.is_some(), "{work:?}");
    let off = quota_cards(r#"{"accounts":[{"provider":"muse","name":"Muse","subscription":{"state":"off","say":""}}]}"#);
    assert_eq!((off[0].state.as_str(), off[0].state_icon.as_str(), off[0].state_muted), ("Spento", "pause.circle", true));
}

#[test]
fn tray_a_live_subscription_says_its_state_under_the_card() {
    let cards = quota_cards(BOARD);
    let codex = card(&cards, "codex");
    let said: Vec<&str> = codex.minors.iter().filter(|m| m.icon == "checkmark.circle" && !m.whole.is_empty()).map(|m| m.whole.as_str()).collect();
    // one row when it fits, one per clause when it does not: every word is there, nothing is cut
    assert!(said == ["Abbonamento attivo, scadenza non nota"] || said == ["Abbonamento attivo", "Scadenza non nota"], "{:?}", codex.minors);
    for row in &said {
        assert!(Pic::text_w(Face::SansRegular, row, 9.0) <= card_inner_w() - 15.0 || said.len() == 1, "«{row}» is cut");
    }
    // the state of the card is the hub's, not the subscription's: a live subscription is not «off»
    assert!(!codex.state_muted, "{codex:?}");
    // an active subscription with nothing to say adds no row
    assert!(!card(&cards, "lavoro@example.com").minors.iter().any(|m| !m.whole.is_empty() && m.whole.starts_with("Abbonamento")));
}

#[test]
fn tray_a_spent_card_keeps_its_model_window() {
    let cards = quota_cards(BOARD);
    let spent = card(&cards, "studio@example.com");
    assert!(spent.used >= 100.0);
    let fable = spent.minors.iter().find(|m| m.label == "Fable").expect("the model window on a spent card");
    assert_eq!((fable.icon.as_str(), fable.value.as_str(), fable.level), ("sparkles", "100%", 2));
    assert!(cards.iter().position(|c| c.who == "studio@example.com") > cards.iter().position(|c| c.who == "lavoro@example.com"), "spent cards go last");
}

#[test]
fn tray_the_warning_colour_and_the_grey_state_change_the_picture() {
    let cards = quota_cards(BOARD);
    let p = Palette::new(true);
    let px = |c: &QuotaCard| draw_quota_panel(std::slice::from_ref(c), p).unwrap().cv.px;
    let work = card(&cards, "lavoro@example.com").clone();
    let mut quiet = work.clone();
    for m in quiet.minors.iter_mut() {
        m.alert = false;
    }
    assert_ne!(px(&work), px(&quiet), "the expiring note is drawn in the warning colour");
    let muse = card(&cards, "Muse").clone();
    assert_ne!(px(&muse), px(&QuotaCard { state_muted: false, ..muse.clone() }), "the switched-off state is grey");
}

/// The panel from the realistic board, dark and light, in `/tmp/tray-quota-card.png` and `-light.png`.
#[test]
fn tray_quota_panel_is_drawn_from_the_realistic_board() {
    let cards = quota_cards(BOARD);
    assert_eq!(cards.len(), 5);
    for (suffix, dark) in [("", true), ("-light", false)] {
        let pic = draw_quota_panel(&cards, Palette::new(dark)).unwrap();
        std::fs::write(out_dir().join(format!("tray-quota-card{suffix}.png")), png_on_menu(&pic, dark)).unwrap();
    }
}

/// The same from the live hub: `curl -s http://127.0.0.1:3360/api/board > /tmp/board.json`, then
/// `TRAY_BOARD_JSON=/tmp/board.json cargo test --lib tray_quota_panel_from_the_live_board -- --ignored`.
/// Writes `/tmp/tray-quota-card-live.png` (and `-light.png`) and the menu's text in `/tmp/tray-menu-dump-live.txt`; with
/// `TRAY_PROFILES_JSON` (the proxy's `curl -s http://127.0.0.1:3335/api/profiles`) the archive rows too.
#[test]
#[ignore = "needs the live board on disk: set TRAY_BOARD_JSON"]
fn tray_quota_panel_from_the_live_board() {
    let body = std::fs::read_to_string(std::env::var("TRAY_BOARD_JSON").expect("TRAY_BOARD_JSON")).unwrap();
    for (suffix, dark) in [("", true), ("-light", false)] {
        let pic = draw_quota_panel(&quota_cards(&body), Palette::new(dark)).expect("accounts in the board");
        std::fs::write(out_dir().join(format!("tray-quota-card-live{suffix}.png")), png_on_menu(&pic, dark)).unwrap();
    }
    // the proxy's logins for the archive rows: `TRAY_PROFILES_JSON`, or none (the rows are left out)
    let profiles = std::env::var("TRAY_PROFILES_JSON").ok().and_then(|f| std::fs::read_to_string(f).ok());
    let sn = crate::tray_menu::Snapshot { board: Some(body), profiles, ..Default::default() };
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() as i64;
    let menu = crate::tray_menu_rich::build_menu_rich(&sn, crate::tray_menu::Prefs::default(), now, &[], true);
    std::fs::write(out_dir().join("tray-menu-dump-live.txt"), crate::tray_menu::dump_text(&menu)).unwrap();
}

// ---- the widths of the real faces: CoreText on macOS; elsewhere the estimate is wider, so these measure only there

/// At the card's width the expiring credit is drawn whole, never cut to its date, and the short state of a
/// switched-off subscription fits its line.
#[cfg(target_os = "macos")]
#[test]
fn tray_warnings_and_states_are_whole_at_the_cards_width() {
    let cards = quota_cards(BOARD);
    let f = minor_fit(api_row(card(&cards, "lavoro@example.com")), card_inner_w());
    assert!(f.value == "$187,60" && (f.note == "scade mer 09/12" || f.note == "scade 09/12") && !f.arrow, "{f:?}");
    // a renewal is never cut and never «scade»: in words, or its date whole with the refresh arrow allow-italian: quoted card wording
    let f = minor_fit(api_row(card(&cards, "studio@example.com")), card_inner_w());
    assert!(f.value == "$199,66" && !f.note.contains('…') && (f.note.starts_with("si rinnova") || (f.note.ends_with("18/12") && f.arrow)), "{f:?}");
    assert_eq!(state_plan(&card(&cards, "Muse").state, card_inner_w() - 19.0), StatePlan::Whole);
}

/// A spent week next to a long email: the reset keeps its day and its time whole («09/12 05:00» at least,
/// «mer 09/12 05:00» when it fits), on every card of the realistic board and of a long-address one.
#[cfg(target_os = "macos")]
#[test]
fn tray_a_spent_week_keeps_its_reset_whole() {
    let long = r#"{"accounts":[{"provider":"claude","providerName":"Claude","email":"amministrazione.studio@associati.example.com","used":100,
      "state":{"icon":"circle-x","tone":"bad","text":"esaurito → mer 05:00"},"fiveHour":{"state":"none","say":"nessun limite a 5 ore"},
      "windows":[{"key":"week","label":"7 g","used":100,"reset":"mer 09/12 05:00","tone":"bad"},{"key":"5h","label":"5 h","used":100,"reset":"dom 10/12 23:59","tone":"bad"}]}]}"#;
    let mut cards = quota_cards(BOARD);
    cards.extend(quota_cards(long));
    let w = card_inner_w();
    // the labels the panel draws: when the short one keeps a day word, every card takes it
    let short = short_meter_labels(&cards, w);
    let mut checked = 0;
    for c in &cards {
        for (m, label) in [(&c.week, if short { "7 g" } else { "7 giorni" }), (&c.five_hour, if short { "5 h" } else { "5 ore" })] {
            let Some(m) = m.as_ref().filter(|m| !m.reset.is_empty()) else { continue };
            // the day word stays where it fits: with the panel's labels it fits on every card of these boards
            let f = meter_fit(label, &format!("{}%", m.used.round() as i64), &m.reset, w);
            assert_eq!(f.reset, m.reset, "{} {label}: {f:?}", c.who);
        }
        for (m, label) in [(&c.week, "7 giorni"), (&c.five_hour, "5 ore")] {
            let Some(m) = m.as_ref().filter(|m| !m.reset.is_empty()) else { continue };
            let pct = format!("{}%", m.used.round() as i64);
            let f = meter_fit(label, &pct, &m.reset, w);
            // day and time: the last two words when the reset has a date, the whole text when it has only a day
            let words: Vec<&str> = m.reset.split(' ').collect();
            let must = if m.reset.contains('/') { words[words.len().saturating_sub(2)..].join(" ") } else { m.reset.clone() };
            assert!(!f.reset.contains('…') && f.reset.ends_with(&must), "{} {label}: «{}» drawn as {f:?}", c.who, m.reset);
            let used = Pic::text_w(Face::SansRegular, &f.label, 11.0) + 6.0 + Pic::text_w(Face::MonoBold, &pct, f.pct_pt) + 8.0
                + Pic::text_w(Face::Mono, &f.reset, f.reset_pt) + if f.arrow { 12.0 } else { 0.0 };
            assert!(used <= w + 0.01, "{} {label}: {used} > {w}", c.who);
            checked += 1;
        }
    }
    assert!(checked >= 6, "{checked}");
    let spent = card(&cards, "amministrazione.studio@associati.example.com");
    let f = meter_fit("7 giorni", "100%", &spent.week.as_ref().unwrap().reset, w);
    assert!(f.reset == "mer 09/12 05:00" || f.reset == "09/12 05:00", "{f:?}");
}

/// «nessun credito» at the card's width: whole, or «nessuno», never «credito». allow-italian: quoted hub wording
#[cfg(target_os = "macos")]
#[test]
fn tray_no_credit_reads_as_no_credit_at_the_cards_width() {
    let cards = quota_cards(BOARD);
    let f = minor_fit(api_row(card(&cards, "riserva@example.com")), card_inner_w());
    assert!(f.note == "nessun credito" || f.note == "nessuno", "{f:?}");
}

// ---- the same rules at any width, with the widths of whichever faces this platform has

#[test]
fn tray_a_reset_gives_up_its_arrow_size_and_day_word_before_it_is_cut() {
    let head = |lab: &str, pt: f32| Pic::text_w(Face::SansRegular, lab, 11.0) + 6.0 + Pic::text_w(Face::MonoBold, "100%", pt) + 8.0;
    // room for the whole text: day word kept
    let w = head("7 giorni", 14.0) + Pic::text_w(Face::Mono, "mer 09/12 05:00", 10.5) + 12.0;
    assert_eq!(meter_fit("7 giorni", "100%", "mer 09/12 05:00", w).reset, "mer 09/12 05:00");
    // no room for the day beside the long label: the label takes its short form before the day word goes
    let w = head("7 g", 12.0) + Pic::text_w(Face::Mono, "mer 09/12 05:00", 9.0) + 0.5;
    if w < head("7 giorni", 12.0) + Pic::text_w(Face::Mono, "mer 09/12 05:00", 9.0) {
        let f = meter_fit("7 giorni", "100%", "mer 09/12 05:00", w);
        assert_eq!((f.reset.as_str(), f.label.as_str()), ("mer 09/12 05:00", "7 g"), "{f:?}");
    }
    // only room for the date and the time: the day word goes, date and time stay whole
    let w = head("7 g", 12.0) + Pic::text_w(Face::Mono, "09/12 05:00", 9.0) + 0.5;
    let f = meter_fit("7 giorni", "100%", "mer 09/12 05:00", w);
    assert_eq!(f.reset, "09/12 05:00", "{f:?}");
    // a reset with no date keeps its day: «dom 10:00» never becomes «10:00»
    let w = head("7 giorni", 12.0) + Pic::text_w(Face::Mono, "10:00", 10.5) + 0.5;
    assert_ne!(meter_fit("7 giorni", "100%", "dom 10:00", w).reset, "10:00");
    // a meter without a reset keeps its label and its percentage size
    assert_eq!(meter_fit("7 giorni", "48%", "", 10.0), MeterFit { label: "7 giorni".into(), pct_pt: 14.0, reset: String::new(), reset_pt: 10.5, arrow: false });
}

#[test]
fn tray_a_note_that_says_no_never_loses_its_no() {
    let m = Minor { icon: "key".into(), label: "API".into(), value: "$0".into(), right: "nessun credito".into(), ..Default::default() };
    for iw in (60..=300).step_by(5) {
        let f = minor_fit(&m, iw as f32);
        assert!(f.note.starts_with("nessun"), "width {iw}: {f:?}");
    }
    assert_eq!(minor_fit(&m, 400.0).note, "nessun credito", "whole when it fits");
    assert_eq!(negation_short("Nessuna chiave"), Some("nessuna"));
    assert_eq!(negation_short("rimasti"), None);
}

#[test]
fn tray_a_switched_off_subscription_draws_grey_bars() {
    let cards = quota_cards(BOARD);
    let muse = card(&cards, "Muse").clone();
    assert!(muse.week.as_ref().unwrap().muted && muse.five_hour.as_ref().unwrap().muted, "{muse:?}");
    // a live card keeps its colours
    assert!(!card(&cards, "lavoro@example.com").week.as_ref().unwrap().muted);
    // the hub's `mut` tone alone makes the bar grey too (a stale reading)
    let stale = quota_cards(r#"{"accounts":[{"provider":"muse","name":"Muse","windows":[{"key":"week","used":48,"tone":"mut"}]}]}"#);
    assert!(stale[0].week.as_ref().unwrap().muted);
    let p = Palette::new(true);
    let px = |c: &QuotaCard| draw_quota_panel(std::slice::from_ref(c), p).unwrap().cv.px;
    let mut green = muse.clone();
    green.week.as_mut().unwrap().muted = false;
    assert_ne!(px(&muse), px(&green), "the bar is drawn grey, not in the level's colour");
}

/// The reset of a model's week («Fable 0% · gio 10/12 00:00») is read with its day and time whole at the card's
/// width: on every dated row of the realistic board, on a spent one and on the example of the request.
#[cfg(target_os = "macos")]
#[test]
fn tray_a_models_reset_keeps_its_day_and_time_whole() {
    let mut rows: Vec<Minor> = quota_cards(BOARD).iter().flat_map(|c| c.minors.clone()).filter(|m| m.right.contains('/') && !m.alert).collect();
    for (value, right) in [("0%", "gio 10/12 00:00"), ("100%", "mer 09/12 05:00"), ("100%", "sab 12/12 16:00")] {
        rows.push(Minor { icon: "sparkles".into(), reset: true, label: "Fable".into(), value: value.into(), right: right.into(), level: 2, ..Default::default() });
    }
    assert!(rows.iter().filter(|m| m.label == "Fable").count() >= 5, "{rows:?}");
    let iw = card_inner_w();
    for m in &rows {
        let f = minor_fit(m, iw);
        // the date and the time, whatever happens to the day word (a renewal gives it up for its arrow)
        let must = m.right.split(' ').filter(|w| w.contains('/') || w.contains(':')).collect::<Vec<_>>().join(" ");
        assert!(!f.note.contains('…') && f.note.ends_with(&must), "{} {}: «{}» drawn as {f:?}", m.label, m.value, m.right);
        // the value never runs into the label, the note never past the right edge
        assert!(f.value_x >= 15.0 + Pic::text_w(Face::SansRegular, &m.label, 11.0) + 6.0 - 0.01, "{f:?}");
        let end = f.value_x + Pic::text_w(Face::Sans, &f.value, f.value_pt) + 6.0 + Pic::text_w(f.note_face, &f.note, f.note_pt) + if f.arrow { 12.0 } else { 0.0 };
        assert!(end <= iw + 0.01, "{}: {end} > {iw}", m.right);
    }
    let f = minor_fit(&rows[rows.len() - 3], iw);
    assert!(f.note == "gio 10/12 00:00" || f.note == "10/12 00:00", "{f:?}");
}

#[test]
fn tray_a_dated_note_gives_up_arrow_size_value_and_day_word_before_it_is_cut() {
    let m = Minor { icon: "sparkles".into(), reset: true, label: "Fable".into(), value: "100%".into(), right: "gio 10/12 00:00".into(), level: 2, ..Default::default() };
    // room for everything: whole, with its arrow, value in its column
    let f = minor_fit(&m, VALUE_COL + Pic::text_w(Face::Sans, "100%", 11.0) + 6.0 + Pic::text_w(Face::Mono, "gio 10/12 00:00", 10.0) + 12.0 + 0.5);
    assert_eq!((f.note.as_str(), f.arrow, f.value_x), ("gio 10/12 00:00", true, VALUE_COL), "{f:?}");
    // room for the day only with the value after the label: the value moves, the day word stays
    let pulled = 15.0 + Pic::text_w(Face::SansRegular, "Fable", 11.0) + 6.0;
    let w = pulled + Pic::text_w(Face::Sans, "100%", 9.5) + 6.0 + Pic::text_w(Face::Mono, "gio 10/12 00:00", 9.0) + 0.5;
    if w < VALUE_COL + Pic::text_w(Face::Sans, "100%", 9.5) + 6.0 + Pic::text_w(Face::Mono, "gio 10/12 00:00", 9.0) {
        let f = minor_fit(&m, w);
        assert_eq!((f.note.as_str(), f.value_x), ("gio 10/12 00:00", pulled), "{f:?}");
    }
    // room only for the date and the time with the smallest value: the day word goes, date and time stay whole
    let f = minor_fit(&m, VALUE_COL + Pic::text_w(Face::Sans, "100%", 9.5) + 6.0 + Pic::text_w(Face::Mono, "10/12 00:00", 9.0) + 0.5);
    assert_eq!((f.note.as_str(), f.value_x), ("10/12 00:00", VALUE_COL), "{f:?}");
    // less still: the value leaves its column for the end of the short label rather than the time being cut
    let pulled = 15.0 + Pic::text_w(Face::SansRegular, "Fable", 11.0) + 6.0;
    if pulled < VALUE_COL - 1.0 {
        let f = minor_fit(&m, pulled + Pic::text_w(Face::Sans, "100%", 9.5) + 6.0 + Pic::text_w(Face::Mono, "10/12 00:00", 9.0) + 0.5);
        assert_eq!((f.note.as_str(), f.value_x), ("10/12 00:00", pulled), "{f:?}");
    }
}
