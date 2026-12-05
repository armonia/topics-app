//! The quota panel of the tray menu: one card per subscription account (provider, state, the 5 hour and week
//! meters, the minor rows). A pure function from the service's board JSON to an image, tested without a display.

use crate::tray_menu_pic::{tone, Palette, Pic, MENU_W};
use crate::tray_menu_views::{level_of_tone, num, provider_mark, s, system_symbol, text_of, PAD};
use crate::tray_quota::Face;
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Default)]
pub struct Meter {
    pub label: String,
    pub used: f32,
    pub reset: String,
    pub mark: Option<f32>,
    pub level: u32,
    /// The window is not live (the hub's `mut` tone: a switched-off subscription, a stale reading): a grey bar.
    pub muted: bool,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct Minor {
    /// System symbol of the row (the service names lucide icons; see `quota_symbol`).
    pub icon: String,
    /// The right-hand text is a reset time: it wears the refresh arrow.
    pub reset: bool,
    pub label: String,
    pub value: String,
    pub right: String,
    pub level: u32,
    /// A row that is one sentence across the card (the pace), in place of label, value and note.
    pub whole: String,
    /// The note is a warning (an API credit about to expire): it takes the row's colour instead of grey.
    pub alert: bool,
    /// The note is the date a credit renews on: it says «si rinnova» when there is room, the refresh arrow when not. allow-italian: quoted card wording
    pub renews: bool,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct QuotaCard {
    pub provider: String,
    /// The provider's name for people («Claude», «Codex», «Muse»), as the hub says it.
    pub provider_name: String,
    pub who: String,
    pub used: f32,
    pub state: String,
    pub state_level: u32,
    /// System symbol of a state that has no pace dial (shield, cross...).
    pub state_icon: String,
    /// The subscription is off or expired: the state is said in grey, not in a traffic-light colour.
    pub state_muted: bool,
    /// Needle of the pace dial (0..2), when the pace is measured.
    pub needle: Option<f32>,
    pub five_hour: Option<Meter>,
    /// What the hub says in place of the 5 hour percentage when the account has none (no such limit on the plan,
    /// not read yet); empty when the window is read.
    pub five_say: String,
    pub week: Option<Meter>,
    pub minors: Vec<Minor>,
}

/// How many times the sustainable pace: one decimal below ten, whole from there.
pub(crate) fn ratio_text(r: f64) -> String {
    if r >= 10.0 { format!("{r:.0}") } else { format!("{r:.1}").replace('.', ",") }
}

fn meter_of(w: &Value, label: &str) -> Meter {
    Meter {
        label: label.into(),
        used: num(w, "used").unwrap_or(0.0) as f32,
        reset: s(w, "reset").into(),
        mark: num(w, "mark").map(|m| m as f32),
        level: level_of_tone(s(w, "tone")),
        muted: s(w, "tone") == "mut",
    }
}

/// The service's lucide icon names, as the system symbols the original tray maps them to.
fn quota_symbol(name: &str) -> &'static str {
    match name {
        "clock" => "clock",
        "circle-x" => "xmark.circle",
        "circle-check" => "checkmark.circle",
        "circle-pause" => "pause.circle",
        "timer" => "timer",
        "loader-circle" => "hourglass",
        "triangle-alert" => "exclamationmark.triangle",
        "coins" => "square.stack.3d.up",
        "activity" => "waveform.path.ecg",
        "gift" => "gift",
        "refresh-cw" => "arrow.clockwise",
        "sparkles" => "sparkles",
        "shield-check" => "checkmark.shield",
        "badge-check" => "checkmark.seal",
        "key-round" => "key",
        _ => "circle.dashed",
    }
}

fn minor_of(label: &str, v: &Value) -> Option<Minor> {
    if v.is_null() {
        return None;
    }
    Some(Minor { icon: quota_symbol(s(v, "icon")).into(), reset: v.get("reset").and_then(Value::as_bool).unwrap_or(false), label: label.into(), value: text_of(v, "value"), right: text_of(v, "right"), level: level_of_tone(s(v, "tone")), ..Default::default() })
}

/// Dollars to the cent, Italian style: «$199,85», «$200» when there are no cents. Never rounded to the dollar: a
/// credit with 15 cents spent is not «$200».
pub(crate) fn money(v: f64) -> String {
    let cents = (v * 100.0).round() as i64;
    if cents % 100 == 0 { format!("${}", cents / 100) } else { format!("${},{:02}", cents / 100, (cents % 100).abs()) }
}

/// The API credit row. The figure is always what is left («$199,85»): the hub's value is what was spent out of
/// the grant, and one card next to another must not read one as the other. A credit that renews (`reset`) is a
/// renewal date whatever `expiring` says; one that ends without renewing and is near its end (`expiring`, within
/// 7 days) reads as a warning: warn level, the note «scade gio 17/12» in the warning colour, no refresh arrow. allow-italian: quoted card wording
fn api_minor(v: &Value) -> Option<Minor> {
    let mut m = minor_of(s(v, "label"), v)?;
    if let Some(left) = num(v, "left") {
        m.value = money(left);
    }
    let day = num(v, "expiresAt").map(|at| crate::tray_menu_clock::day_date(at as i64, crate::tray_menu_clock::local_offset_secs()));
    if m.reset {
        m.renews = true;
        if let Some(day) = day {
            m.right = day;
        }
        return Some(m);
    }
    if v.get("expiring").and_then(Value::as_bool) == Some(true) {
        m.level = m.level.max(1);
        m.alert = true;
        // the day of the end from `expiresAt`, with its day word; without it the hub's «scade DD/MM» as it is allow-italian: quoted hub wording
        if let Some(day) = day {
            m.right = format!("scade {day}");
        } else if !m.right.starts_with("scade") && !m.right.is_empty() {
            m.right = format!("scade {}", m.right);
        }
    }
    Some(m)
}

/// The room of a sentence across a card (a row with no label), at the panel's card width.
pub(crate) fn card_inner_w() -> f32 {
    (MENU_W - 2.0 * PAD - Q_GAP * (Q_COLS as f32 - 1.0)) / Q_COLS as f32 - 2.0 * Q_INSET
}

/// A sentence row across the card, at the size it fits: half points down to 9, then cut at its end.
pub(crate) fn whole_fit(text: &str, room: f32) -> (String, f32) {
    for size in [10.5_f32, 10.0, 9.5, 9.0] {
        if Pic::text_w(Face::SansRegular, text, size) <= room {
            return (text.into(), size);
        }
    }
    (Pic::fit(Face::SansRegular, text, 9.0, room.max(0.0)), 9.0)
}

/// The sentence of a subscription as rows under the card: one row when it fits at 9.5 pt, else one row per clause
/// («Abbonamento attivo» and «Scadenza non nota»), each starting with a capital. allow-italian: quoted hub wording
fn say_rows(say: &str, icon: &str) -> Vec<Minor> {
    let room = card_inner_w() - 15.0;
    let parts: Vec<String> = if Pic::text_w(Face::SansRegular, say, 9.5) <= room {
        vec![say.to_string()]
    } else {
        say.split(", ").map(capitalized).filter(|p| !p.is_empty()).collect()
    };
    parts.into_iter().map(|whole| Minor { icon: icon.into(), whole, ..Default::default() }).collect()
}

fn capitalized(text: &str) -> String {
    let mut chars = text.trim().chars();
    chars.next().map(|c| c.to_uppercase().chain(chars).collect()).unwrap_or_default()
}

/// An account whose subscription is off or expired: what the card says in place of its state, split on «: » so the
/// state line keeps the short head (since when it is off) and the reason gets a row of its own.
fn subscription_say(a: &Value) -> Option<(String, String, &'static str)> {
    let sub = a.get("subscription").filter(|x| !x.is_null())?;
    let state = s(sub, "state");
    let icon = match state {
        "expired" => "xmark.circle",
        "off" => "pause.circle",
        _ => return None,
    };
    let say = s(sub, "say").trim();
    let say = if !say.is_empty() { say } else if state == "expired" { "Abbonamento scaduto" } else { "Spento" };
    let (head, tail) = say.split_once(": ").unwrap_or((say, ""));
    Some((head.trim().to_string(), capitalized(tail), icon))
}

/// One card per account of `/api/board`: usable first, spent ones last.
pub fn quota_cards(body: &str) -> Vec<QuotaCard> {
    let v: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    let mut out: Vec<QuotaCard> = v.get("accounts").and_then(Value::as_array).cloned().unwrap_or_default().iter().filter(|a| !s(a, "email").is_empty() || !s(a, "name").is_empty()).map(|a| {
        let wins = a.get("windows").and_then(Value::as_array).cloned().unwrap_or_default();
        let win = |k: &str| wins.iter().find(|w| s(w, "key") == k);
        let st = a.get("state").cloned().unwrap_or(Value::Null);
        let off = subscription_say(a);
        let mut minors: Vec<Minor> = Vec::new();
        minors.extend(a.get("plan").and_then(|x| minor_of(s(x, "label").trim().is_empty().then_some("Piano").unwrap_or(s(x, "label")), x)));
        // a switched-off subscription has no pace: no forecast of its end, no «Ritmo» row allow-italian: quoted card wording
        if let Some(e) = a.get("end").filter(|e| !e.is_null() && off.is_none()) {
            minors.push(Minor { icon: "clock".into(), reset: false, label: "Finisce".into(), value: s(e, "text").into(), right: String::new(), level: level_of_tone(s(e, "tone")), ..Default::default() });
        }
        if let Some(t) = a.get("tokens").filter(|t| !t.is_null()) {
            minors.push(Minor { icon: "square.stack.3d.up".into(), reset: false, label: "Token".into(), value: text_of(t, "left"), right: "rimasti".into(), level: 0, ..Default::default() });
        }
        for w in wins.iter().filter(|w| s(w, "key") != "5h" && s(w, "key") != "week") {
            // the 24 hour window is a pace, not a share: how many times the sustainable one the account runs at
            if s(w, "key") == "day" {
                if let Some(ratio) = a.get("gauge").and_then(|g| num(g, "day")).filter(|_| off.is_none()) {
                    minors.push(Minor { icon: "waveform.path.ecg".into(), whole: format!("Ritmo: {}× il sostenibile", ratio_text(ratio)), level: level_of_tone(s(w, "tone")), ..Default::default() });
                }
                continue;
            }
            let reset = s(w, "reset");
            minors.push(Minor {
                icon: if s(w, "key") == "day" { "waveform.path.ecg" } else { "sparkles" }.into(),
                reset: !reset.is_empty(),
                label: s(w, "label").into(),
                value: format!("{}%", num(w, "used").unwrap_or(0.0).round() as i64),
                right: if reset.is_empty() { s(w, "note").into() } else { reset.into() },
                level: level_of_tone(s(w, "tone")),
                ..Default::default()
            });
        }
        if let Some(b) = a.get("bonus").filter(|b| !b.is_null()) {
            minors.push(Minor { icon: "gift".into(), reset: false, label: "Bonus".into(), value: format!("${}", num(b, "left").unwrap_or(0.0).round() as i64), right: s(b, "renews").into(), level: 0, ..Default::default() });
        }
        minors.extend(a.get("api").and_then(api_minor));
        if let Some((_, reason, icon)) = off.as_ref().filter(|o| !o.1.is_empty()) {
            minors.insert(0, Minor { icon: (*icon).into(), whole: reason.clone(), ..Default::default() });
        }
        // a live subscription that says something about itself («Abbonamento attivo, scadenza non nota») says it under allow-italian: quoted hub wording
        // the meters too, as a switched-off one does
        let live_say = a.get("subscription").filter(|x| s(x, "state") == "active").map(|x| s(x, "say").trim()).filter(|x| !x.is_empty());
        if let Some(say) = live_say {
            for (i, row) in say_rows(say, "checkmark.circle").into_iter().enumerate() {
                minors.insert(i, row);
            }
        }
        let dial = off.is_none() && st.get("dial").and_then(Value::as_bool).unwrap_or(false);
        QuotaCard {
            provider: s(a, "provider").into(),
            provider_name: s(a, "providerName").into(),
            who: Some(s(a, "email")).filter(|e| !e.is_empty()).unwrap_or(s(a, "name")).into(),
            used: num(a, "used").unwrap_or(0.0) as f32,
            state: off.as_ref().map_or_else(|| s(&st, "text").to_string(), |o| o.0.clone()),
            state_level: if off.is_some() { 0 } else { level_of_tone(s(&st, "tone")) },
            state_icon: match &off {
                Some((_, _, icon)) => (*icon).to_string(),
                None => Some(s(&st, "icon")).filter(|i| !i.is_empty()).map(|i| quota_symbol(i).to_string()).unwrap_or_default(),
            },
            state_muted: off.is_some(),
            needle: if dial { a.get("gauge").and_then(|g| num(g, "needle")).map(|n| n as f32) } else { None },
            // a switched-off subscription has no live window, whatever tone the hub gave it, and no mark of the time
            // gone by: the week it marks is not running
            five_hour: win("5h").map(|w| meter_of(w, "5 ore")).map(|m| if off.is_some() { Meter { muted: true, mark: None, ..m } } else { m }),
            five_say: a.get("fiveHour").filter(|f| s(f, "state") != "ok").map(|f| s(f, "say").trim().to_string()).unwrap_or_default(),
            week: win("week").map(|w| meter_of(w, "7 giorni")).map(|m| if off.is_some() { Meter { muted: true, mark: None, ..m } } else { m }),
            minors,
        }
    }).collect();
    out.sort_by_key(|c| c.used >= 100.0);
    out
}

const Q_COLS: usize = 3;
const Q_GAP: f32 = 8.0;
const Q_INSET: f32 = 9.0;
const METER_H: f32 = 27.0;
/// A meter with no reading is its line alone: a grey bar under «nessun limite» or a dash would only be height. allow-italian: quoted hub wording
const METER_LINE_H: f32 = 17.0;
const MINOR_H: f32 = 16.0;
/// Where a card's values begin, from the card's inner left edge: the minor rows' values and the meters' percentages.
const VALUE_COL: f32 = 56.0;

/// The height a meter takes: the line and its bar when it is read, the line alone when it is not.
fn meter_h(m: &Option<Meter>) -> f32 {
    if m.is_some() { METER_H } else { METER_LINE_H }
}

fn quota_card_h(c: &QuotaCard) -> f32 {
    let n = c.minors.len() as f32;
    Q_INSET + 16.0 + 4.0 + 20.0 + 6.0 + meter_h(&c.five_hour) + 5.0 + meter_h(&c.week) + if n > 0.0 { 8.0 + n * MINOR_H } else { 0.0 } + Q_INSET - 2.0
}

/// The account's line: the email at `size` and, after it, the provider in a smaller regular face. The provider is
/// left out when it is the name already (a Muse account is called «Muse»). Two cards with the same email tell
/// each other apart by it, so it is the email that gives way: the size goes down first, the email is cut last.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct WhoLine {
    pub who: String,
    pub size: f32,
    pub suffix: String,
    pub suffix_size: f32,
}

pub(crate) fn who_line(who: &str, provider_name: &str, room: f32) -> WhoLine {
    who_line_capped(who, provider_name, room, 11.5)
}

/// The same, never larger than `cap`: the cards of a panel share the smallest size any of them needs, so the
/// emails read at one size across the three columns.
pub(crate) fn who_line_capped(who: &str, provider_name: &str, room: f32, cap: f32) -> WhoLine {
    let name = provider_name.trim();
    let tail = if name.is_empty() || name.eq_ignore_ascii_case(who.trim()) { String::new() } else { format!(" · {name}") };
    for size in [11.5_f32, 11.0, 10.5, 10.0, 9.5, 9.0].into_iter().filter(|s| *s <= cap) {
        let sz = (size - 1.5).max(8.0);
        if Pic::text_w(Face::Sans, who, size) + if tail.is_empty() { 0.0 } else { Pic::text_w(Face::SansRegular, &tail, sz) } <= room {
            return WhoLine { who: who.into(), size, suffix: tail, suffix_size: sz };
        }
    }
    let (size, sz) = (9.0, 8.0);
    let tail_w = if tail.is_empty() { 0.0 } else { Pic::text_w(Face::SansRegular, &tail, sz) };
    WhoLine { who: Pic::fit(Face::Sans, who, size, (room - tail_w).max(0.0)), size, suffix: tail, suffix_size: sz }
}

/// The hub's sentence for a missing 5 hour reading, set at the right edge like the notes of the minor rows, in the
/// regular face (a sentence, not a figure): the size goes down before the sentence is cut.
pub(crate) fn say_fit(text: &str, room: f32) -> (String, f32) {
    for size in [10.0_f32, 9.5, 9.0] {
        if Pic::text_w(Face::SansRegular, text, size) <= room {
            return (text.into(), size);
        }
    }
    (Pic::fit(Face::SansRegular, text, 9.0, room.max(0.0)), 9.0)
}

/// The bar of a window that is not live: the system grey, neither green nor red.
const MUTED_BAR: [u8; 3] = [142, 142, 147];

/// How a meter's line is set in `w`: the label, the size of the percentage, the reset with its size and arrow.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct MeterFit {
    pub label: String,
    pub pct_pt: f32,
    pub reset: String,
    pub reset_pt: f32,
    pub arrow: bool,
}

/// The short form of a meter's label, used only when the reset would not fit whole beside the long one.
fn short_label(label: &str) -> &str {
    match label {
        "7 giorni" => "7 g",
        "5 ore" => "5 h",
        other => other,
    }
}

/// The reset is never cut: day and time are read whole. In order it gives up the refresh arrow and half points of
/// its size, then the percentage shrinks («100%» is the widest), then the label takes its short form («7 g», the
/// hub's own), and only then the day word goes when the rest is still a date («mer 09/12 05:00» to «09/12 05:00», allow-italian: quoted card wording
/// never «dom 10:00» to «10:00»). Only past all of that, which a card of the panel never reaches, is the text cut.
pub(crate) fn meter_fit(label: &str, pct: &str, reset: &str, w: f32) -> MeterFit {
    if reset.is_empty() {
        return MeterFit { label: label.into(), pct_pt: 14.0, reset: String::new(), reset_pt: 10.5, arrow: false };
    }
    let no_day = reset.split_once(' ').map(|(_, rest)| rest).filter(|rest| rest.contains('/'));
    let texts: Vec<&str> = std::iter::once(reset).chain(no_day).collect();
    let head = |lab: &str, pct_pt: f32| Pic::text_w(Face::SansRegular, lab, 11.0) + 6.0 + Pic::text_w(Face::MonoBold, pct, pct_pt) + 8.0;
    for text in &texts {
        for lab in [label, short_label(label)] {
            for pct_pt in [14.0_f32, 12.0] {
                for (size, arrow) in [(10.5_f32, true), (10.5, false), (10.0, false), (9.5, false), (9.0, false)] {
                    if head(lab, pct_pt) + Pic::text_w(Face::Mono, text, size) + if arrow { 12.0 } else { 0.0 } <= w {
                        return MeterFit { label: lab.into(), pct_pt, reset: text.to_string(), reset_pt: size, arrow };
                    }
                }
            }
        }
    }
    let lab = short_label(label);
    let last = texts.last().copied().unwrap_or(reset);
    MeterFit { label: lab.into(), pct_pt: 12.0, reset: Pic::fit(Face::Mono, last, 9.0, (w - head(lab, 12.0)).max(0.0)), reset_pt: 9.0, arrow: false }
}

fn draw_meter(pic: &mut Pic, m: &Option<Meter>, say: &str, label: &str, x: f32, y: f32, w: f32, p: Palette) {
    let a = if m.is_some() { 1.0 } else { 0.45 };
    let used = m.as_ref().map_or(0.0, |m| m.used);
    let l1 = y + 11.0;
    // no reading and a sentence from the hub: the sentence says why, in place of the dash
    let said = m.is_none() && !say.is_empty();
    let pct = m.as_ref().map_or(if said { String::new() } else { "—".to_string() }, |m| format!("{}%", m.used.round() as i64));
    let fit = meter_fit(label, &pct, m.as_ref().map_or("", |m| m.reset.as_str()), w);
    // the label says what the share is of; the percentage follows it, the time of the reset ends the line
    let lw = pic.text(Face::SansRegular, &fit.label, x, l1, 11.0, p.fg, p.dim * a);
    let px = x + lw + 6.0;
    pic.text(Face::MonoBold, &pct, px, l1 + 1.0, fit.pct_pt, p.fg, a);
    if said {
        let (text, size) = say_fit(say, x + w - px);
        let sw = Pic::text_w(Face::SansRegular, &text, size);
        pic.text(Face::SansRegular, &text, x + w - sw, l1, size, p.fg, p.dim);
    }
    if !fit.reset.is_empty() {
        let rw = Pic::text_w(Face::Mono, &fit.reset, fit.reset_pt);
        pic.text(Face::Mono, &fit.reset, x + w - rw, l1, fit.reset_pt, p.fg, p.dim);
        if let (true, Some(mask)) = (fit.arrow, system_symbol("arrow.clockwise")) {
            pic.mask(x + w - rw - 12.0, l1 - 9.0, 9.0, &mask, p.fg, p.dim);
        }
    }
    if let Some(m) = m {
        pic.bar(x, y + 22.0, w, used, m.mark, if m.muted { MUTED_BAR } else { tone(m.level) }, p);
    }
}

/// How a note at the right edge of a card row is set in `room`: the whole text at `base` with its refresh arrow
/// when it wants one, then without it, then half a point and a point smaller, and only then without its first word
/// (the day, «ieri»). The last resort cuts the text. Returns the text, the size and whether the arrow is drawn.
pub(crate) fn fit_note(text: &str, room: f32, arrow: bool, base: f32) -> (String, f32, bool) {
    let shorter = text.split_once(' ').map(|(_, rest)| rest);
    let steps = [(base, arrow), (base, false), (base - 0.5, false), (base - 1.0, false)];
    for candidate in std::iter::once(text).chain(shorter) {
        for (size, with_arrow) in steps {
            if with_arrow && !arrow {
                continue;
            }
            if Pic::text_w(Face::Mono, candidate, size) + if with_arrow { 12.0 } else { 0.0 } <= room {
                return (candidate.to_string(), size, with_arrow);
            }
        }
    }
    let last = shorter.unwrap_or(text);
    (Pic::fit(Face::Mono, last, base - 1.0, room.max(0.0)), base - 1.0, false)
}

/// How the state of an account is set in the room of its line.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum StatePlan {
    Whole,
    /// The state and, smaller and at the right edge, the time it holds until: the two sizes.
    Split(f32, f32),
    Cut,
}

/// «solo riserva → dom 10:00» is the state and the time it holds until: when they do not fit as one line they
/// go on the same line at two sizes, so neither is cut. Only a state with no such time is ever shortened.
pub(crate) fn state_plan(state: &str, room: f32) -> StatePlan {
    if Pic::text_w(Face::Sans, state, 11.5) <= room {
        return StatePlan::Whole;
    }
    if let Some((head, tail)) = state.split_once(" → ") {
        let tail = format!("→ {tail}");
        for (hs, ts) in [(11.5_f32, 10.0_f32), (10.5, 9.5), (10.0, 9.0)] {
            if Pic::text_w(Face::Sans, head, hs) + 6.0 + Pic::text_w(Face::SansRegular, &tail, ts) <= room {
                return StatePlan::Split(hs, ts);
            }
        }
    }
    StatePlan::Cut
}

fn draw_state(pic: &mut Pic, state: &str, x: f32, right: f32, base: f32, color: [u8; 3], alpha: f32) {
    let room = right - x;
    match (state_plan(state, room), state.split_once(" → ")) {
        (StatePlan::Whole, _) => {
            pic.text(Face::Sans, state, x, base, 11.5, color, alpha);
        }
        (StatePlan::Split(hs, ts), Some((head, tail))) => {
            let tail = format!("→ {tail}");
            pic.text(Face::Sans, head, x, base, hs, color, alpha);
            pic.text(Face::SansRegular, &tail, right - Pic::text_w(Face::SansRegular, &tail, ts), base, ts, color, alpha);
        }
        _ => {
            pic.text(Face::Sans, &Pic::fit(Face::Sans, state, 10.5, room), x, base, 10.5, color, alpha);
        }
    }
}

fn draw_quota_card(pic: &mut Pic, c: &QuotaCard, who_cap: f32, short: bool, x: f32, y: f32, w: f32, h: f32, p: Palette) {
    pic.frame(x, y, w, h, p);
    let (ix, iw) = (x + Q_INSET, w - 2.0 * Q_INSET);
    // provider mark: its initial in a capsule, then the account
    let ty = y + Q_INSET + 11.0;
    match provider_mark(&c.provider, p) {
        Some((mark, ink)) => pic.mask(ix, ty - 11.0, 14.0, &mark, ink, 1.0),
        None => {
            pic.fill_rrect(ix, ty - 10.0, 13.0, 13.0, 4.0, p.fg, 0.14);
            let init: String = c.provider.chars().next().map(|ch| ch.to_uppercase().to_string()).unwrap_or_default();
            pic.text(Face::Sans, &init, ix + 6.5 - Pic::text_w(Face::Sans, &init, 9.0) / 2.0, ty - 0.5, 9.0, p.fg, 1.0);
        }
    }
    let line = who_line_capped(&c.who, &c.provider_name, iw - 18.0, who_cap);
    let ww = pic.text(Face::Sans, &line.who, ix + 18.0, ty, line.size, p.fg, 1.0);
    if !line.suffix.is_empty() {
        pic.text(Face::SansRegular, &line.suffix, ix + 18.0 + ww, ty, line.suffix_size, p.fg, p.dim);
    }
    let sy = y + Q_INSET + 16.0 + 4.0;
    // an account that is off says so in grey: a green dot would read as «ready»
    let (st, sa) = if c.state_muted { (p.fg, p.dim) } else { (tone(c.state_level), 1.0) };
    let tx;
    if let Some(n) = c.needle {
        let (gcx, gcy, r) = (ix + 13.0, sy + 17.0, 12.5);
        pic.ring(gcx, gcy, r - 1.5, 2.5, 0.0, 0.5, tone(0), 0.55);
        pic.ring(gcx, gcy, r - 1.5, 2.5, 0.5, 1.0, tone(2), 0.55);
        let a = std::f32::consts::PI * (1.0 - (n / 2.0).clamp(0.0, 1.0));
        pic.seg((gcx, gcy), (gcx + (r - 2.5) * a.cos(), gcy - (r - 2.5) * a.sin()), 1.8, st, 1.0);
        pic.dot(gcx, gcy, 2.0, st, 1.0);
        tx = ix + 33.0;
    } else if let Some(mask) = Some(&c.state_icon).filter(|i| !i.is_empty()).and_then(|i| system_symbol(i)) {
        pic.mask(ix, sy + 3.0, 14.0, &mask, st, sa);
        tx = ix + 19.0;
    } else {
        pic.dot(ix + 6.0, sy + 11.0, 3.5, st, sa);
        tx = ix + 19.0;
    }
    draw_state(pic, &c.state, tx, ix + iw, sy + 15.0, st, sa);
    let my = sy + 20.0 + 6.0;
    let (five, week) = if short { ("5 h", "7 g") } else { ("5 ore", "7 giorni") };
    draw_meter(pic, &c.five_hour, &c.five_say, five, ix, my, iw, p);
    draw_meter(pic, &c.week, "", week, ix, my + meter_h(&c.five_hour) + 5.0, iw, p);
    if c.minors.is_empty() {
        return;
    }
    let mut yy = my + meter_h(&c.five_hour) + 5.0 + meter_h(&c.week) + 8.0;
    pic.hline(ix, yy - 4.0, iw, p.fg, 0.14);
    for m in &c.minors {
        let base = yy + 11.0;
        if let Some(mask) = system_symbol(&m.icon) {
            pic.mask(ix, base - 10.0, 11.0, &mask, p.fg, p.dim);
        }
        if !m.whole.is_empty() {
            let c = if m.level > 0 { tone(m.level) } else { p.fg };
            let (text, size) = whole_fit(&m.whole, iw - 15.0);
            pic.text(Face::SansRegular, &text, ix + 15.0, base, size, c, if m.level > 0 { 1.0 } else { p.dim });
            yy += MINOR_H;
            continue;
        }
        pic.text(Face::SansRegular, &m.label, ix + 15.0, base, 11.0, p.fg, p.dim);
        let f = minor_fit(m, iw);
        pic.text(Face::Sans, &f.value, ix + f.value_x, base, f.value_pt, if m.level > 0 { tone(m.level) } else { p.fg }, 1.0);
        if !f.note.is_empty() {
            let (text, size, arrow) = (f.note, f.note_pt, f.arrow);
            let rw = Pic::text_w(f.note_face, &text, size);
            let (ink, a) = if m.alert && m.level > 0 { (tone(m.level), 1.0) } else { (p.fg, p.dim) };
            pic.text(f.note_face, &text, ix + iw - rw, base, size, ink, a);
            if let (true, Some(mask)) = (arrow, system_symbol("arrow.clockwise")) {
                pic.mask(ix + iw - rw - 12.0, base - 9.0, 9.0, &mask, p.fg, p.dim);
            }
        }
        yy += MINOR_H;
    }
}

/// How a minor row is set in a card `iw` wide: the value and its size, the note, its size and its arrow.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct MinorFit {
    pub value: String,
    pub value_pt: f32,
    /// Where the value starts, from the card's inner left edge: the values' column, or just after a short label
    /// when that is what keeps a date and a time whole.
    pub value_x: f32,
    /// Mono for a figure or a time; a warning is words, set in the regular face, which is narrower.
    pub note_face: Face,
    pub note: String,
    pub note_pt: f32,
    pub arrow: bool,
}

pub(crate) fn minor_fit(m: &Minor, iw: f32) -> MinorFit {
    // the value goes down half a point (twice) before the note beside it has to be cut: the date of the API credit
    // is worth more than the third decimal of a size. A warning note counts whole: its first word is the warning.
    let (wanted, note_face) = if m.alert { (m.right.as_str(), Face::SansRegular) } else { (m.right.rsplit(' ').next().unwrap_or(""), Face::Mono) };
    let room = |vs: f32| iw - (VALUE_COL + Pic::text_w(Face::Sans, &m.value, vs) + 6.0);
    let value_pt = [(11.0_f32, 10.0_f32), (10.5, 9.5), (10.0, 9.0)].into_iter()
        .find(|(vs, ns)| room(*vs) >= Pic::text_w(note_face, wanted, *ns)).map_or(10.0, |(vs, _)| vs);
    let value = Pic::fit(Face::Sans, &m.value, value_pt, iw - VALUE_COL);
    let full = iw - (VALUE_COL + Pic::text_w(Face::Sans, &value, value_pt) + 6.0);
    if m.right.is_empty() {
        return MinorFit { value, value_pt, value_x: VALUE_COL, note_face, note: String::new(), note_pt: 10.0, arrow: false };
    }
    if m.alert {
        // a warning shrinks, its value leaves the column for the end of a short label («API»), then the day word goes
        // («scade gio 17/12» to «scade 17/12»); as the last resort it is cut at its end, never losing its first word allow-italian: quoted card wording
        let texts: Vec<String> = std::iter::once(m.right.clone()).chain(crate::tray_menu_clock::without_day(&m.right)).collect();
        if let Some(f) = words_fit(m, iw, &texts, &value_columns(m)) {
            return f;
        }
        let (note, note_pt) = say_fit(&m.right, full);
        return MinorFit { value, value_pt, value_x: VALUE_COL, note_face, note, note_pt, arrow: false };
    }
    if m.renews {
        // a renewal says so in words when they fit beside the value in its column; else the date with its refresh
        // arrow, which on these cards means the same, as the plan's row shows
        let date = crate::tray_menu_clock::without_day(&m.right).unwrap_or_else(|| m.right.clone());
        let texts: Vec<String> = if date != m.right { vec![format!("si rinnova {}", m.right), format!("si rinnova il {date}")] } else { vec![format!("si rinnova il {date}")] };
        if let Some(f) = words_fit(m, iw, &texts, &[VALUE_COL]) {
            return f;
        }
        // the arrow is what tells a renewal from an end: it stays, the day word goes first
        if let Some(f) = date_fit(m, iw, true) {
            return f;
        }
    }
    // words with no figure («nessun credito») never lose their first word, which may be the one that says no: allow-italian: quoted hub wording
    // mono, then the narrower regular face, then the short form of a «no» («nessuno»), and only then a cut at the end allow-italian: quoted card wording
    if !m.right.chars().any(|c| c.is_ascii_digit()) {
        for (face, size) in [(Face::Mono, 10.0_f32), (Face::Mono, 9.5), (Face::Mono, 9.0), (Face::SansRegular, 10.0), (Face::SansRegular, 9.5), (Face::SansRegular, 9.0)] {
            if Pic::text_w(face, &m.right, size) <= full {
                return MinorFit { value, value_pt, value_x: VALUE_COL, note_face: face, note: m.right.clone(), note_pt: size, arrow: false };
            }
        }
        if let Some(short) = negation_short(&m.right) {
            let size = [10.0_f32, 9.5, 9.0].into_iter().find(|s| Pic::text_w(Face::Mono, short, *s) <= full).unwrap_or(9.0);
            return MinorFit { value, value_pt, value_x: VALUE_COL, note_face: Face::Mono, note: short.into(), note_pt: size, arrow: false };
        }
        return MinorFit { value, value_pt, value_x: VALUE_COL, note_face: Face::SansRegular, note: Pic::fit(Face::SansRegular, &m.right, 9.0, full.max(0.0)), note_pt: 9.0, arrow: false };
    }
    // the note ends on the right margin and is whole: it shrinks, loses its refresh arrow (the date beside it
    // says it is a time of renewal), then its first word («sost.», «ieri») before it is ever cut allow-italian: quoted card wording
    if m.right.contains('/') {
        if let Some(f) = date_fit(m, iw, false) {
            return f;
        }
    }
    let (note, note_pt, arrow) = fit_note(&m.right, full, m.reset, 10.0);
    MinorFit { value, value_pt, value_x: VALUE_COL, note_face, note, note_pt, arrow }
}

/// A note that carries a date («gio 10/12 00:00», the reset of a model's week) is read with its day and time whole,
/// as the meters' resets are. In order it gives up the refresh arrow and half points of its size, then the value
/// shrinks, then the day word goes when the rest is still a date, then the value leaves its column for the end of a
/// short label («Fable»). `None` when none of that fits: the caller cuts as before. With `arrow_only` the refresh allow-italian: quoted card wording
/// arrow is never given up (a renewal reads as one only by it).
fn date_fit(m: &Minor, iw: f32, arrow_only: bool) -> Option<MinorFit> {
    let no_day = m.right.split_once(' ').map(|(_, rest)| rest).filter(|rest| rest.contains('/'));
    let texts: Vec<&str> = std::iter::once(m.right.as_str()).chain(no_day).collect();
    // the day word is the last thing to go: the value leaves its column first
    for text in &texts {
        for value_x in value_columns(m) {
            for value_pt in [11.0_f32, 10.5, 10.0, 9.5] {
                let room = iw - (value_x + Pic::text_w(Face::Sans, &m.value, value_pt) + 6.0);
                for (note_pt, arrow) in [(10.0_f32, true), (10.0, false), (9.5, false), (9.0, false)] {
                    if (arrow && !m.reset) || (arrow_only && !arrow) {
                        continue;
                    }
                    if Pic::text_w(Face::Mono, text, note_pt) + if arrow { 12.0 } else { 0.0 } <= room {
                        return Some(MinorFit { value: m.value.clone(), value_pt, value_x, note_face: Face::Mono, note: text.to_string(), note_pt, arrow });
                    }
                }
            }
        }
    }
    None
}

/// Where a row's value may start: its column, and just after a short label when that is left of the column.
fn value_columns(m: &Minor) -> Vec<f32> {
    let pulled = (15.0 + Pic::text_w(Face::SansRegular, &m.label, 11.0) + 6.0).min(VALUE_COL);
    if pulled < VALUE_COL { vec![VALUE_COL, pulled] } else { vec![VALUE_COL] }
}

/// A note in words (a warning, a renewal) set whole in the regular face: the first of `texts` that fits, in the
/// first of `columns` that makes room, the note going down half points before the value does.
fn words_fit(m: &Minor, iw: f32, texts: &[String], columns: &[f32]) -> Option<MinorFit> {
    for text in texts {
        for &value_x in columns {
            for value_pt in [11.0_f32, 10.5, 10.0, 9.5] {
                let room = iw - (value_x + Pic::text_w(Face::Sans, &m.value, value_pt) + 6.0);
                for note_pt in [10.0_f32, 9.5, 9.0] {
                    if Pic::text_w(Face::SansRegular, text, note_pt) <= room {
                        return Some(MinorFit { value: m.value.clone(), value_pt, value_x, note_face: Face::SansRegular, note: text.clone(), note_pt, arrow: false });
                    }
                }
            }
        }
    }
    None
}

/// The one word that keeps the sense of a «no» note: «nessun credito» reads «nessuno», not «credito». allow-italian: quoted hub wording
fn negation_short(text: &str) -> Option<&'static str> {
    match text.split_whitespace().next()?.to_lowercase().as_str() {
        "nessun" | "nessuno" => Some("nessuno"),
        "nessuna" => Some("nessuna"),
        _ => None,
    }
}

/// The meters of the panel are named one way: when one of them needs the short label («7 g») to keep its reset allow-italian: quoted card wording
/// whole with its day, all of them take it, so the cards read alike.
pub(crate) fn short_meter_labels(cards: &[QuotaCard], iw: f32) -> bool {
    cards.iter().flat_map(|c| [(&c.five_hour, "5 ore"), (&c.week, "7 giorni")]).any(|(m, label)| {
        m.as_ref().is_some_and(|m| meter_fit(label, &format!("{}%", m.used.round() as i64), &m.reset, iw).label != label)
    })
}

/// Three cards per row, one per account. None when there is no account to show.
pub fn draw_quota_panel(cards: &[QuotaCard], p: Palette) -> Option<Pic> {
    if cards.is_empty() {
        return None;
    }
    let cw = (MENU_W - 2.0 * PAD - Q_GAP * (Q_COLS as f32 - 1.0)) / Q_COLS as f32;
    let rows: Vec<&[QuotaCard]> = cards.chunks(Q_COLS).collect();
    let heights: Vec<f32> = rows.iter().map(|r| r.iter().map(quota_card_h).fold(0.0, f32::max)).collect();
    let total: f32 = 4.0 + heights.iter().map(|h| h + Q_GAP).sum::<f32>();
    let mut pic = Pic::new(MENU_W, total);
    let who_cap = cards.iter().map(|c| who_line(&c.who, &c.provider_name, cw - 2.0 * Q_INSET - 18.0).size).fold(11.5, f32::min);
    let short = short_meter_labels(cards, cw - 2.0 * Q_INSET);
    let mut y = 4.0;
    for (r, row) in rows.iter().enumerate() {
        for (i, c) in row.iter().enumerate() {
            draw_quota_card(&mut pic, c, who_cap, short, PAD + i as f32 * (cw + Q_GAP), y, cw, heights[r], p);
        }
        y += heights[r] + Q_GAP;
    }
    Some(pic)
}

#[cfg(test)]
#[path = "tray_menu_quota_card_tests.rs"]
mod tests;
