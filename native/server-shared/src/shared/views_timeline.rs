//! `shared/views-timeline.ts`: the `timeline` view.

use serde_json::{Map, Value};

use crate::shared::tool_call_detail::Schema;
use crate::shared::views_util::{as_record, coalesce, get, js_string, link_of, price_of, str, MAX_TEXT, MAX_TITLE};

pub const TIMELINE_MAX_STEPS: usize = 24;
pub const TIMELINE_MAX_ALTERNATIVES: usize = 3;
pub const STEP_MODES: [&str; 11] = ["walk", "bus", "train", "metro", "plane", "taxi", "car", "boat", "wait", "stay", "other"];

const PRICE: Schema = Schema::Obj(&[("amount", Schema::Num), ("currency", Schema::Str), ("note", Schema::Opt(&Schema::Str))]);

/// `timelineViewSchema`.
pub(crate) const TIMELINE_VIEW_SCHEMA: Schema = {
    use Schema::*;
    Obj(&[
        ("view", Lit("timeline")),
        ("title", Str),
        ("subtitle", Opt(&Str)),
        ("verdict", Opt(&Str)),
        (
            "steps",
            Arr(&Obj(&[
                ("title", Str),
                ("day", Opt(&Str)),
                ("time", Opt(&Str)),
                ("mode", Opt(&Enum(&STEP_MODES))),
                ("detail", Opt(&Str)),
                ("duration", Opt(&Str)),
                ("price", Opt(&PRICE)),
                ("deadline", Opt(&Bool)),
                (
                    "alternatives",
                    Opt(&Arr(&Obj(&[
                        ("title", Str),
                        ("mode", Opt(&Enum(&STEP_MODES))),
                        ("detail", Opt(&Str)),
                        ("duration", Opt(&Str)),
                        ("price", Opt(&PRICE)),
                    ]))),
                ),
                ("link", Opt(&Obj(&[("url", Str), ("label", Opt(&Str))]))),
            ])),
        ),
    ])
};

/// "8:05", "08.05" -> "08:05". `Ok(None)`: no time; `Err`: not a time.
fn time_of(v: Option<&Value>) -> Result<Option<String>, ()> {
    let Some(s) = str(v, 12) else { return Ok(None) };
    let digits = |t: &str, lengths: &[usize]| lengths.contains(&t.len()) && t.bytes().all(|b| b.is_ascii_digit());
    let (h, m) = s.split_once([':', '.']).ok_or(())?;
    if !digits(h, &[1, 2]) || !digits(m, &[2]) {
        return Err(());
    }
    let (hour, min): (u32, u32) = (h.parse().map_err(|_| ())?, m.parse().map_err(|_| ())?);
    if hour > 23 || min > 59 {
        return Err(());
    }
    Ok(Some(format!("{hour:02}:{m}")))
}

fn text(map: &mut Map<String, Value>, from: &Value, key: &str, max: usize) {
    if let Some(v) = str(get(from, key), max) {
        map.insert(key.into(), v.into());
    }
}

fn mode(map: &mut Map<String, Value>, from: &Value) {
    if let Some(mode) = get(from, "mode").and_then(Value::as_str).filter(|m| STEP_MODES.contains(m)) {
        map.insert("mode".into(), mode.into());
    }
}

/// `detail`, `duration` and `price`, in the order Bun writes them.
fn leg(map: &mut Map<String, Value>, from: &Value, detail_max: usize) {
    text(map, from, "detail", detail_max);
    text(map, from, "duration", 24);
    if let Some(price) = price_of(get(from, "price"), coalesce(get(from, "price_note"), get(from, "priceNote"))) {
        map.insert("price".into(), price);
    }
}

fn alternative(a: &Value) -> Option<Value> {
    let ar = as_record(Some(a));
    let mut alt = Map::new();
    alt.insert("title".into(), str(get(&ar, "title"), 80)?.into());
    mode(&mut alt, &ar);
    leg(&mut alt, &ar, 160);
    Some(Value::Object(alt))
}

pub fn normalize_timeline(raw: &Value, errors: &mut Vec<String>) -> Option<Value> {
    let title = str(get(raw, "title"), MAX_TITLE);
    if title.is_none() {
        errors.push("'title' (string) is required".into());
    }
    let empty = Vec::new();
    let raw_steps = get(raw, "steps").and_then(Value::as_array).unwrap_or(&empty);
    if raw_steps.is_empty() || raw_steps.len() > TIMELINE_MAX_STEPS {
        errors.push(format!("'steps' must have 1-{TIMELINE_MAX_STEPS} items (got {})", raw_steps.len()));
    }
    let mut steps = Vec::new();
    for (i, st) in raw_steps.iter().take(TIMELINE_MAX_STEPS).enumerate() {
        let r = as_record(Some(st));
        let Some(step_title) = str(get(&r, "title"), MAX_TITLE) else {
            errors.push(format!("steps[{i}].title (string) is required"));
            continue;
        };
        let mut step = Map::new();
        step.insert("title".into(), step_title.into());
        text(&mut step, &r, "day", 40);
        match time_of(get(&r, "time")) {
            Err(()) => {
                let got = get(&r, "time").map(js_string).unwrap_or_default();
                errors.push(format!("steps[{i}].time must be HH:MM (got '{got}')"));
            }
            Ok(Some(time)) => {
                step.insert("time".into(), time.into());
            }
            Ok(None) => {}
        }
        mode(&mut step, &r);
        leg(&mut step, &r, 200);
        if get(&r, "deadline") == Some(&Value::Bool(true)) {
            step.insert("deadline".into(), true.into());
        }
        if let Some(link) = link_of(coalesce(get(&r, "link"), get(&r, "url"))) {
            step.insert("link".into(), link);
        }
        if let Some(alternatives) = get(&r, "alternatives").and_then(Value::as_array) {
            if alternatives.len() > TIMELINE_MAX_ALTERNATIVES {
                errors.push(format!("steps[{i}].alternatives: at most {TIMELINE_MAX_ALTERNATIVES} (got {})", alternatives.len()));
            }
            let alts: Vec<Value> = alternatives.iter().take(TIMELINE_MAX_ALTERNATIVES).filter_map(alternative).collect();
            if !alts.is_empty() {
                step.insert("alternatives".into(), alts.into());
            }
        }
        steps.push(Value::Object(step));
    }
    let title = title.filter(|_| errors.is_empty())?;
    let mut spec = Map::new();
    spec.insert("view".into(), "timeline".into());
    spec.insert("title".into(), title.into());
    spec.insert("steps".into(), steps.into());
    text(&mut spec, raw, "subtitle", MAX_TEXT);
    text(&mut spec, raw, "verdict", MAX_TEXT);
    Some(Value::Object(spec))
}

/// Consecutive steps with the same `day`, in order. A step without a day joins the group before it.
pub fn group_steps_by_day(steps: &[Value]) -> Vec<Value> {
    let mut groups: Vec<(Option<Value>, Vec<Value>)> = Vec::new();
    for s in steps {
        let day = get(s, "day").cloned();
        match groups.last_mut() {
            Some(last) if !crate::shared::views_util::truthy(day.as_ref()) || day == last.0 => last.1.push(s.clone()),
            _ => groups.push((day, vec![s.clone()])),
        }
    }
    groups
        .into_iter()
        .map(|(day, steps)| {
            let mut group = Map::new();
            if let Some(day) = day {
                group.insert("day".into(), day);
            }
            group.insert("steps".into(), steps.into());
            Value::Object(group)
        })
        .collect()
}
