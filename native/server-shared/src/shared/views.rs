//! `shared/views.ts`: generative views, the contract of `show_view`.

use serde_json::{Map, Value};

use crate::shared::tool_call_detail::Schema;
use crate::shared::views_table::{normalize_table, TABLE_VIEW_SCHEMA};
use crate::shared::views_timeline::{normalize_timeline, TIMELINE_VIEW_SCHEMA};
use crate::shared::views_util::*;

/// The views the catalogue knows.
pub const VIEW_KINDS: [&str; 3] = ["compare", "table", "timeline"];
pub const COMPARE_MIN_OPTIONS: usize = 2;
pub const COMPARE_MAX_OPTIONS: usize = 4;
const MAX_IMAGES: usize = 12;
const MAX_METRICS: usize = 8;

const COMPARE_VIEW_SCHEMA: Schema = {
    use Schema::*;
    Obj(&[
        ("view", Lit("compare")),
        ("title", Str),
        ("subtitle", Opt(&Str)),
        ("verdict", Opt(&Str)),
        (
            "options",
            Arr(&Obj(&[
                ("title", Str),
                ("subtitle", Opt(&Str)),
                ("price", Opt(&Obj(&[("amount", Num), ("currency", Str), ("note", Opt(&Str))]))),
                ("images", Opt(&Arr(&Obj(&[("src", Str), ("caption", Opt(&Str))])))),
                ("pros", Opt(&Arr(&Str))),
                ("cons", Opt(&Arr(&Str))),
                (
                    "metrics",
                    Opt(&Arr(&Obj(&[
                        ("label", Str),
                        ("value", Union(&[Num, Str])),
                        ("unit", Opt(&Str)),
                        ("better", Opt(&Enum(&["lower", "higher"]))),
                    ]))),
                ),
                ("link", Opt(&Obj(&[("url", Str), ("label", Opt(&Str))]))),
                ("recommended", Opt(&Bool)),
            ])),
        ),
    ])
};

/// `viewSpecSchema`: the normalized shape.
pub(crate) const VIEW_SPEC_SCHEMA: Schema =
    Schema::Tagged("view", &[("compare", &COMPARE_VIEW_SCHEMA), ("table", &TABLE_VIEW_SCHEMA), ("timeline", &TIMELINE_VIEW_SCHEMA)]);

/// `Ok(spec)` or the errors written for the agent.
pub type NormalizeResult = Result<Value, Vec<String>>;

fn record_of(v: &Value) -> Value {
    if v.is_object() || v.is_array() { v.clone() } else { Value::Object(Map::new()) }
}

fn text(map: &mut Map<String, Value>, from: &Value, key: &str, max: usize) {
    if let Some(v) = str(get(from, key), max) {
        map.insert(key.into(), v.into());
    }
}

fn image(im: &Value) -> Result<Option<Value>, String> {
    let io = (im.is_object() || im.is_array()).then_some(im);
    let source = match io {
        Some(io) => coalesce(get(io, "src"), get(io, "url")),
        None => Some(im),
    };
    let Some(src) = image_src(source)? else { return Ok(None) };
    let mut out = Map::new();
    out.insert("src".into(), src.into());
    if let Some(caption) = str(coalesce(io.and_then(|io| get(io, "caption")), io.and_then(|io| get(io, "alt"))), 80) {
        out.insert("caption".into(), caption.into());
    }
    Ok(Some(Value::Object(out)))
}

fn metric(m: &Value) -> Option<Value> {
    let mo = record_of(m);
    let label = str(get(&mo, "label"), 40)?;
    let value = match get(&mo, "value") {
        Some(Value::Number(n)) => Value::Number(n.clone()),
        other => str(other, 40)?.into(),
    };
    let mut out = Map::new();
    out.insert("label".into(), label.into());
    out.insert("value".into(), value);
    text(&mut out, &mo, "unit", 12);
    if let Some(better) = get(&mo, "better").and_then(Value::as_str).filter(|b| *b == "lower" || *b == "higher") {
        out.insert("better".into(), better.into());
    }
    Some(Value::Object(out))
}

fn normalize_compare(raw: &Value, errors: &mut Vec<String>) -> Result<Option<Value>, String> {
    let title = str(get(raw, "title"), MAX_TITLE);
    if title.is_none() {
        errors.push("'title' (string) is required".into());
    }
    let empty = Vec::new();
    let raw_options = get(raw, "options").and_then(Value::as_array).unwrap_or(&empty);
    if raw_options.len() < COMPARE_MIN_OPTIONS || raw_options.len() > COMPARE_MAX_OPTIONS {
        errors.push(format!("'options' must have {COMPARE_MIN_OPTIONS}-{COMPARE_MAX_OPTIONS} items (got {})", raw_options.len()));
    }
    let mut options: Vec<Map<String, Value>> = Vec::new();
    for (i, o) in raw_options.iter().take(COMPARE_MAX_OPTIONS).enumerate() {
        let r = record_of(o);
        let Some(option_title) = str(get(&r, "title"), MAX_TITLE) else {
            errors.push(format!("options[{i}].title (string) is required"));
            continue;
        };
        let mut opt = Map::new();
        opt.insert("title".into(), option_title.into());
        text(&mut opt, &r, "subtitle", MAX_TEXT);
        // A price comes in three shapes: number, text ("184 EUR"), object.
        let paired = match (get(&r, "price"), get(&r, "currency")) {
            (Some(price @ Value::Number(_)), Some(currency @ Value::String(_))) => {
                Some(serde_json::json!({ "amount": price, "currency": currency }))
            }
            _ => None,
        };
        if let Some(price) = price_of(paired.as_ref().or(get(&r, "price")), coalesce(get(&r, "price_note"), get(&r, "priceNote"))) {
            opt.insert("price".into(), price);
        }
        if let Some(list) = get(&r, "images").and_then(Value::as_array) {
            let mut images = Vec::new();
            for im in list {
                if let Some(out) = image(im)? {
                    images.push(out);
                }
            }
            images.truncate(MAX_IMAGES);
            if !images.is_empty() {
                opt.insert("images".into(), images.into());
            }
        }
        for key in ["pros", "cons"] {
            if let Some(list) = str_list(get(&r, key)) {
                opt.insert(key.into(), list.into());
            }
        }
        if let Some(list) = get(&r, "metrics").and_then(Value::as_array) {
            let metrics: Vec<Value> = list.iter().filter_map(metric).take(MAX_METRICS).collect();
            if !metrics.is_empty() {
                opt.insert("metrics".into(), metrics.into());
            }
        }
        if let Some(link) = link_of(coalesce(get(&r, "link"), get(&r, "url"))) {
            opt.insert("link".into(), link);
        }
        if get(&r, "recommended") == Some(&Value::Bool(true)) {
            opt.insert("recommended".into(), true.into());
        }
        options.push(opt);
    }
    // One recommendation at most: a second one recommends nothing.
    let recommended = options.iter().filter(|o| o.contains_key("recommended")).count();
    if recommended > 1 {
        errors.push(format!("at most one option may be 'recommended' (got {recommended})"));
    }
    let Some(title) = title.filter(|_| errors.is_empty()) else { return Ok(None) };
    let mut spec = Map::new();
    spec.insert("view".into(), "compare".into());
    spec.insert("title".into(), title.into());
    spec.insert("options".into(), options.into_iter().map(Value::Object).collect::<Vec<_>>().into());
    text(&mut spec, raw, "subtitle", MAX_TEXT);
    text(&mut spec, raw, "verdict", MAX_TEXT);
    Ok(Some(Value::Object(spec)))
}

/// Validate and normalize what an agent sent. The outer `Err` is what Bun
/// would have thrown.
pub fn normalize_view_spec(input: &Value) -> Result<NormalizeResult, String> {
    let raw = record_of(input);
    let compare = Value::from("compare");
    let kind = coalesce(get(&raw, "view"), Some(&compare)).unwrap_or(&compare);
    let mut errors = Vec::new();
    let spec = match kind.as_str() {
        Some("compare") => normalize_compare(&raw, &mut errors)?,
        Some("table") => normalize_table(&raw, &mut errors),
        Some("timeline") => normalize_timeline(&raw, &mut errors),
        _ => None,
    };
    if spec.is_none() && errors.is_empty() {
        errors.push(format!("unknown view '{}' (known: {})", js_string(kind), VIEW_KINDS.join(", ")));
    }
    Ok(spec.ok_or(errors))
}

/// Parse an already-normalized spec (from a stored row or a WS frame).
pub fn parse_view_spec(value: &Value) -> Option<Value> {
    VIEW_SPEC_SCHEMA.parse(value).ok()
}

fn metrics_of(option: &Value) -> &[Value] {
    get(option, "metrics").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default()
}

fn label_of(metric: &Value) -> &str {
    get(metric, "label").and_then(Value::as_str).unwrap_or_default()
}

/// Metric labels in order of first appearance across options.
pub fn metric_labels_in_order(options: &[Value]) -> Vec<String> {
    let mut seen: Vec<String> = Vec::new();
    for m in options.iter().flat_map(metrics_of) {
        if !seen.iter().any(|s| s == label_of(m)) {
            seen.push(label_of(m).to_string());
        }
    }
    seen
}

/// For each option and metric label: `"best"`, `"worst"` or absent.
pub fn rank_metrics(options: &[Value]) -> Vec<Map<String, Value>> {
    let mut ranks: Vec<Map<String, Value>> = vec![Map::new(); options.len()];
    let better_of = |m: &Value| get(m, "better").and_then(Value::as_str).filter(|b| !b.is_empty()).map(str::to_string);
    let mut labels: Vec<&str> = Vec::new();
    for m in options.iter().flat_map(metrics_of) {
        if better_of(m).is_some() && !labels.contains(&label_of(m)) {
            labels.push(label_of(m));
        }
    }
    for label in labels {
        let values: Vec<Option<(f64, Option<String>)>> = options
            .iter()
            .map(|o| {
                let m = metrics_of(o).iter().find(|m| label_of(m) == label)?;
                Some((get(m, "value").and_then(Value::as_f64)?, better_of(m)))
            })
            .collect();
        let nums: Vec<&(f64, Option<String>)> = values.iter().flatten().collect();
        if nums.len() < 2 {
            continue;
        }
        let lower = nums.iter().find_map(|x| x.1.as_deref()).unwrap_or("lower") == "lower";
        let min = nums.iter().map(|x| x.0).fold(f64::INFINITY, f64::min);
        let max = nums.iter().map(|x| x.0).fold(f64::NEG_INFINITY, f64::max);
        if min == max {
            continue;
        }
        let (best, worst) = if lower { (min, max) } else { (max, min) };
        for (rank, value) in ranks.iter_mut().zip(&values) {
            let Some((v, _)) = value else { continue };
            if *v == best {
                rank.insert(label.to_string(), "best".into());
            } else if *v == worst {
                rank.insert(label.to_string(), "worst".into());
            }
        }
    }
    ranks
}

fn is_hex_id(s: &[u8]) -> bool {
    s.len() == 16 && s.iter().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// `VIEW_ID_RE.test(id)`: 16 lowercase hex chars.
pub fn is_view_id(id: &str) -> bool {
    is_hex_id(id.as_bytes())
}

pub fn view_path(id: &str) -> String {
    format!("/v/{id}")
}

/// "compare · 3 options": kind, count and unit.
pub fn view_summary(spec: &Value) -> Value {
    let (kind, list, unit) = match get(spec, "view").and_then(Value::as_str) {
        Some("compare") => ("compare", "options", "options"),
        Some("table") => ("table", "rows", "rows"),
        _ => ("timeline", "steps", "steps"),
    };
    let count = get(spec, list).and_then(Value::as_array).map_or(0, Vec::len);
    serde_json::json!({ "kind": kind, "count": count, "unit": unit })
}

/// The view id inside a `show_view` tool result, if any.
pub fn view_id_from_result(text: Option<&str>) -> Option<String> {
    let text = text?;
    text.match_indices("/v/").find_map(|(at, _)| {
        let rest = &text.as_bytes()[at + 3..];
        let id = rest.get(..16).filter(|id| is_hex_id(id))?;
        // `\b` after the id: the next byte is not a word character.
        let boundary = rest.get(16).is_none_or(|b| !(b.is_ascii_alphanumeric() || *b == b'_'));
        boundary.then(|| String::from_utf8_lossy(id).into_owned())
    })
}
