//! The shape of a view (`shared/views.ts`, `views-table.ts`, `views-timeline.ts`):
//! what an agent sends is normalized, what a file holds is checked. The errors
//! are written for the agent.

use serde_json::{json, Map, Value};

use super::NotOurs;
use crate::js;

const MAX_TEXT: usize = 400;
const MAX_TITLE: usize = 140;
const STEP_MODES: [&str; 11] = ["walk", "bus", "train", "metro", "plane", "taxi", "car", "boat", "wait", "stay", "other"];

// ── The schema of a stored view ─────────────────────────────────────────────

enum Kind {
    Str,
    Num,
    Bool,
    StrOrNum,
    Cell,
    OneOf(&'static [&'static str]),
    Object(&'static [Field]),
    List(&'static Kind),
}

struct Field(&'static str, Kind, bool);

const PRICE: &[Field] = &[Field("amount", Kind::Num, true), Field("currency", Kind::Str, true), Field("note", Kind::Str, false)];
const LINK: &[Field] = &[Field("url", Kind::Str, true), Field("label", Kind::Str, false)];
const IMAGE: &[Field] = &[Field("src", Kind::Str, true), Field("caption", Kind::Str, false)];
const METRIC: &[Field] = &[
    Field("label", Kind::Str, true),
    Field("value", Kind::StrOrNum, true),
    Field("unit", Kind::Str, false),
    Field("better", Kind::OneOf(&["lower", "higher"]), false),
];
const OPTION: &[Field] = &[
    Field("title", Kind::Str, true),
    Field("subtitle", Kind::Str, false),
    Field("price", Kind::Object(PRICE), false),
    Field("images", Kind::List(&Kind::Object(IMAGE)), false),
    Field("pros", Kind::List(&Kind::Str), false),
    Field("cons", Kind::List(&Kind::Str), false),
    Field("metrics", Kind::List(&Kind::Object(METRIC)), false),
    Field("link", Kind::Object(LINK), false),
    Field("recommended", Kind::Bool, false),
];
const COMPARE: &[Field] = &[
    Field("view", Kind::OneOf(&["compare"]), true),
    Field("title", Kind::Str, true),
    Field("subtitle", Kind::Str, false),
    Field("verdict", Kind::Str, false),
    Field("options", Kind::List(&Kind::Object(OPTION)), true),
];
const COLUMN: &[Field] = &[
    Field("label", Kind::Str, true),
    Field("unit", Kind::Str, false),
    Field("align", Kind::OneOf(&["start", "end"]), false),
    Field("better", Kind::OneOf(&["lower", "higher"]), false),
    Field("format", Kind::OneOf(&["duration", "price"]), false),
];
const ROW: &[Field] = &[
    Field("cells", Kind::List(&Kind::Cell), true),
    Field("note", Kind::Str, false),
    Field("recommended", Kind::Bool, false),
    Field("link", Kind::Object(LINK), false),
];
const TABLE: &[Field] = &[
    Field("view", Kind::OneOf(&["table"]), true),
    Field("title", Kind::Str, true),
    Field("subtitle", Kind::Str, false),
    Field("verdict", Kind::Str, false),
    Field("columns", Kind::List(&Kind::Object(COLUMN)), true),
    Field("rows", Kind::List(&Kind::Object(ROW)), true),
    Field("footnote", Kind::Str, false),
];
const ALTERNATIVE: &[Field] = &[
    Field("title", Kind::Str, true),
    Field("mode", Kind::OneOf(&STEP_MODES), false),
    Field("detail", Kind::Str, false),
    Field("duration", Kind::Str, false),
    Field("price", Kind::Object(PRICE), false),
];
const STEP: &[Field] = &[
    Field("title", Kind::Str, true),
    Field("day", Kind::Str, false),
    Field("time", Kind::Str, false),
    Field("mode", Kind::OneOf(&STEP_MODES), false),
    Field("detail", Kind::Str, false),
    Field("duration", Kind::Str, false),
    Field("price", Kind::Object(PRICE), false),
    Field("deadline", Kind::Bool, false),
    Field("alternatives", Kind::List(&Kind::Object(ALTERNATIVE)), false),
    Field("link", Kind::Object(LINK), false),
];
const TIMELINE: &[Field] = &[
    Field("view", Kind::OneOf(&["timeline"]), true),
    Field("title", Kind::Str, true),
    Field("subtitle", Kind::Str, false),
    Field("verdict", Kind::Str, false),
    Field("steps", Kind::List(&Kind::Object(STEP)), true),
];

fn check(value: &Value, kind: &Kind) -> Option<Value> {
    let keep = |ok: bool| ok.then(|| value.clone());
    match kind {
        Kind::Str => keep(value.is_string()),
        Kind::Num => keep(value.is_number()),
        Kind::Bool => keep(value.is_boolean()),
        Kind::StrOrNum => keep(value.is_string() || value.is_number()),
        Kind::Cell => keep(value.is_string() || value.is_number() || value.is_null()),
        Kind::OneOf(allowed) => keep(value.as_str().is_some_and(|v| allowed.contains(&v))),
        Kind::List(item) => value.as_array()?.iter().map(|v| check(v, item)).collect::<Option<Vec<_>>>().map(Value::Array),
        Kind::Object(fields) => {
            let source = value.as_object()?;
            let mut out = Map::new();
            for Field(name, kind, required) in *fields {
                match source.get(*name) {
                    Some(v) => {
                        out.insert((*name).into(), check(v, kind)?);
                    }
                    None if *required => return None,
                    None => {}
                }
            }
            Some(Value::Object(out))
        }
    }
}

/// `parseViewSpec`: a stored spec, its unknown keys dropped.
pub fn parse(value: &Value) -> Option<Value> {
    let fields = match value.get("view")?.as_str()? {
        "compare" => COMPARE,
        "table" => TABLE,
        "timeline" => TIMELINE,
        _ => return None,
    };
    check(value, &Kind::Object(fields))
}

// ── What an agent sends ─────────────────────────────────────────────────────

struct Intake {
    errors: Vec<String>,
    /// Something JavaScript would do that this does not.
    unsure: bool,
}

/// `a ?? b` over two fields.
fn either<'a>(a: Option<&'a Value>, b: Option<&'a Value>) -> Option<&'a Value> {
    a.filter(|v| !v.is_null()).or(b)
}

fn put(out: &mut Map<String, Value>, key: &str, value: Option<impl Into<Value>>) {
    if let Some(value) = value {
        out.insert(key.into(), value.into());
    }
}

fn take_at_most(list: &[Value], max: usize) -> impl Iterator<Item = &Value> {
    list.iter().take(max)
}

impl Intake {
    fn str(&mut self, value: Option<&Value>, max: usize) -> Option<String> {
        let t = js::trim(value?.as_str()?);
        if t.is_empty() {
            return None;
        }
        if t.encode_utf16().count() <= max {
            return Some(t.to_string());
        }
        let mut units = 0;
        let mut out = String::new();
        for c in t.chars() {
            if units + c.len_utf16() > max - 1 {
                // JavaScript cuts between the two halves of this one.
                self.unsure |= units < max - 1;
                break;
            }
            units += c.len_utf16();
            out.push(c);
        }
        out.push('…');
        Some(out)
    }

    fn list(&mut self, value: Option<&Value>) -> Option<Vec<String>> {
        let out: Vec<String> = value?.as_array()?.iter().filter_map(|v| self.str(Some(v), MAX_TEXT)).take(8).collect();
        (!out.is_empty()).then_some(out)
    }

    /// A price as a number, a text ("184 EUR") or an object.
    fn price(&mut self, price: Option<&Value>, fallback_note: Option<&Value>) -> Option<Value> {
        // To JavaScript a list is an object too: it has none of the fields.
        let record = price.filter(|p| p.is_object() || p.is_array());
        let amount = amount(record.map_or(price, |r| r.get("amount"))?)?;
        let dollar = Value::from("$");
        let written = price.and_then(Value::as_str).is_some_and(|s| s.contains('$')).then_some(&dollar);
        let currency = match self.str(either(record.and_then(|r| r.get("currency")), written), 8).as_deref() {
            None => "EUR".to_string(),
            Some("€") => "EUR".to_string(),
            Some("$") => "USD".to_string(),
            Some("£") => "GBP".to_string(),
            Some(other) => other.to_uppercase(),
        };
        let mut out = Map::new();
        out.insert("amount".into(), json!(amount));
        out.insert("currency".into(), Value::from(currency));
        let note = self.str(either(record.and_then(|r| r.get("note")), fallback_note), 80);
        put(&mut out, "note", note);
        Some(Value::Object(out))
    }

    fn link(&mut self, value: Option<&Value>) -> Option<Value> {
        let value = value?;
        let record = (value.is_object() || value.is_array()).then_some(value);
        let url = self.str(record.map_or(Some(value), |r| r.get("url")), 2048).filter(|u| is_web(u))?;
        let mut out = Map::new();
        out.insert("url".into(), Value::from(url));
        let label = self.str(record.and_then(|r| r.get("label")), 40);
        put(&mut out, "label", label);
        Some(Value::Object(out))
    }

    /// Only what a page may load.
    fn image_src(&mut self, value: Option<&Value>) -> Option<String> {
        let s = self.str(value, 2048)?;
        if is_web(&s) || s.starts_with('/') {
            return Some(s);
        }
        let rest = s.strip_prefix("file://")?;
        let decoded = js::decode_uri_component(rest.strip_prefix("localhost").unwrap_or(rest));
        self.unsure |= decoded.is_none();
        decoded.filter(|d| !d.is_empty())
    }

    fn title(&mut self, raw: &Value) -> Option<String> {
        let title = self.str(raw.get("title"), MAX_TITLE);
        if title.is_none() {
            self.errors.push("'title' (string) is required".into());
        }
        title
    }

    fn texts(&mut self, out: &mut Map<String, Value>, raw: &Value, keys: &[&str]) {
        for key in keys {
            let text = self.str(raw.get(*key), MAX_TEXT);
            put(out, key, text);
        }
    }

    fn compare_option(&mut self, o: &Value, i: usize) -> Option<Value> {
        let Some(title) = self.str(o.get("title"), MAX_TITLE) else {
            self.errors.push(format!("options[{i}].title (string) is required"));
            return None;
        };
        let mut opt = Map::new();
        opt.insert("title".into(), Value::from(title));
        self.texts(&mut opt, o, &["subtitle"]);
        let numeric = o.get("price").filter(|p| p.is_number()).zip(o.get("currency").filter(|c| c.is_string()));
        let spelled = numeric.map(|(amount, currency)| json!({ "amount": amount, "currency": currency }));
        let price = self.price(spelled.as_ref().or(o.get("price")), either(o.get("price_note"), o.get("priceNote")));
        put(&mut opt, "price", price);
        if let Some(images) = o.get("images").and_then(Value::as_array) {
            let images: Vec<Value> = images
                .iter()
                .filter_map(|image| {
                    let record = (image.is_object() || image.is_array()).then_some(image);
                    let src = self.image_src(record.map_or(Some(image), |r| either(r.get("src"), r.get("url"))))?;
                    let mut out = Map::new();
                    out.insert("src".into(), Value::from(src));
                    let caption = self.str(record.and_then(|r| either(r.get("caption"), r.get("alt"))), 80);
                    put(&mut out, "caption", caption);
                    Some(Value::Object(out))
                })
                .take(12)
                .collect();
            if !images.is_empty() {
                opt.insert("images".into(), Value::Array(images));
            }
        }
        for key in ["pros", "cons"] {
            let list = self.list(o.get(key));
            put(&mut opt, key, list);
        }
        if let Some(metrics) = o.get("metrics").and_then(Value::as_array) {
            let metrics: Vec<Value> = metrics.iter().filter_map(|m| self.metric(m)).take(8).collect();
            if !metrics.is_empty() {
                opt.insert("metrics".into(), Value::Array(metrics));
            }
        }
        let link = self.link(either(o.get("link"), o.get("url")));
        put(&mut opt, "link", link);
        if o.get("recommended") == Some(&Value::Bool(true)) {
            opt.insert("recommended".into(), Value::Bool(true));
        }
        Some(Value::Object(opt))
    }

    fn metric(&mut self, m: &Value) -> Option<Value> {
        let label = self.str(m.get("label"), 40);
        let value = m.get("value").filter(|v| v.is_number()).cloned().or_else(|| self.str(m.get("value"), 40).map(Value::from));
        let (label, value) = (label?, value?);
        let mut out = Map::new();
        out.insert("label".into(), Value::from(label));
        out.insert("value".into(), value);
        let unit = self.str(m.get("unit"), 12);
        put(&mut out, "unit", unit);
        put(&mut out, "better", m.get("better").and_then(Value::as_str).filter(|b| matches!(*b, "lower" | "higher")));
        Some(Value::Object(out))
    }

    /// One recommendation at most: a second one recommends nothing.
    fn at_most_one(&mut self, items: &[Value], what: &str) {
        let recommended = items.iter().filter(|o| o.get("recommended").is_some()).count();
        if recommended > 1 {
            self.errors.push(format!("at most one {what} may be 'recommended' (got {recommended})"));
        }
    }

    fn compare(&mut self, raw: &Value) -> Option<Map<String, Value>> {
        let title = self.title(raw);
        let options = raw.get("options").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
        if !(2..=4).contains(&options.len()) {
            self.errors.push(format!("'options' must have 2-4 items (got {})", options.len()));
        }
        let options: Vec<Value> = take_at_most(options, 4).enumerate().filter_map(|(i, o)| self.compare_option(o, i)).collect();
        self.at_most_one(&options, "option");
        let title = title.filter(|_| self.errors.is_empty())?;
        let mut spec = Map::new();
        spec.insert("view".into(), Value::from("compare"));
        spec.insert("title".into(), Value::from(title));
        spec.insert("options".into(), Value::Array(options));
        self.texts(&mut spec, raw, &["subtitle", "verdict"]);
        Some(spec)
    }

    fn column(&mut self, c: &Value, i: usize) -> Option<Map<String, Value>> {
        // A bare string is the short way to name a column.
        let bare = c.is_string().then(|| json!({ "label": c }));
        let r = bare.as_ref().unwrap_or(c);
        let Some(label) = self.str(r.get("label"), 40) else {
            self.errors.push(format!("columns[{i}].label (string) is required"));
            return None;
        };
        let mut col = Map::new();
        col.insert("label".into(), Value::from(label));
        let unit = self.str(r.get("unit"), 12);
        put(&mut col, "unit", unit);
        for (key, allowed) in [("align", ["start", "end"]), ("better", ["lower", "higher"]), ("format", ["duration", "price"])] {
            put(&mut col, key, r.get(key).and_then(Value::as_str).filter(|v| allowed.contains(v)));
        }
        Some(col)
    }

    fn row(&mut self, rw: &Value, i: usize, columns: usize) -> Option<Value> {
        // A row is `{cells: [...]}` or the bare list of cells.
        let cells = rw.as_array().or_else(|| rw.get("cells").and_then(Value::as_array));
        let Some(cells) = cells else {
            self.errors.push(format!("rows[{i}].cells (array) is required"));
            return None;
        };
        if cells.len() > columns {
            self.errors.push(format!("rows[{i}] has {} cells for {columns} columns", cells.len()));
            return None;
        }
        let cells: Vec<Value> = (0..columns)
            .map(|j| match cells.get(j) {
                Some(v) if v.is_number() => v.clone(),
                v => self.str(v, 120).map_or(Value::Null, Value::from),
            })
            .collect();
        let mut row = Map::new();
        row.insert("cells".into(), Value::Array(cells));
        let note = self.str(rw.get("note"), 160);
        put(&mut row, "note", note);
        if rw.get("recommended") == Some(&Value::Bool(true)) {
            row.insert("recommended".into(), Value::Bool(true));
        }
        let link = self.link(either(rw.get("link"), rw.get("url")));
        put(&mut row, "link", link);
        Some(Value::Object(row))
    }

    fn table(&mut self, raw: &Value) -> Option<Map<String, Value>> {
        let title = self.title(raw);
        let columns = raw.get("columns").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
        if !(1..=8).contains(&columns.len()) {
            self.errors.push(format!("'columns' must have 1-8 items (got {})", columns.len()));
        }
        let mut columns: Vec<Map<String, Value>> = take_at_most(columns, 8).enumerate().filter_map(|(i, c)| self.column(c, i)).collect();
        let rows = raw.get("rows").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
        if !(1..=40).contains(&rows.len()) {
            self.errors.push(format!("'rows' must have 1-40 items (got {})", rows.len()));
        }
        let rows: Vec<Value> = take_at_most(rows, 40).enumerate().filter_map(|(i, r)| self.row(r, i, columns.len())).collect();
        self.at_most_one(&rows, "row");
        let title = title.filter(|_| self.errors.is_empty())?;
        // A column of numbers aligns to the end, unless told otherwise.
        for (j, col) in columns.iter_mut().enumerate() {
            let mut values = rows.iter().map(|r| &r["cells"][j]).filter(|v| !v.is_null()).peekable();
            if !col.contains_key("align") && values.peek().is_some() && values.all(Value::is_number) {
                col.insert("align".into(), Value::from("end"));
            }
        }
        let mut spec = Map::new();
        spec.insert("view".into(), Value::from("table"));
        spec.insert("title".into(), Value::from(title));
        spec.insert("columns".into(), columns.into_iter().map(Value::Object).collect());
        spec.insert("rows".into(), Value::Array(rows));
        self.texts(&mut spec, raw, &["subtitle", "verdict", "footnote"]);
        Some(spec)
    }

    fn mode(out: &mut Map<String, Value>, r: &Value) {
        put(out, "mode", r.get("mode").and_then(Value::as_str).filter(|m| STEP_MODES.contains(m)));
    }

    fn step(&mut self, r: &Value, i: usize) -> Option<Value> {
        let Some(title) = self.str(r.get("title"), MAX_TITLE) else {
            self.errors.push(format!("steps[{i}].title (string) is required"));
            return None;
        };
        let mut step = Map::new();
        step.insert("title".into(), Value::from(title));
        let day = self.str(r.get("day"), 40);
        put(&mut step, "day", day);
        if let Some(written) = self.str(r.get("time"), 12) {
            match time_of(&written) {
                Some(time) => {
                    step.insert("time".into(), Value::from(time));
                }
                None => {
                    let sent = r.get("time").and_then(Value::as_str).unwrap_or("");
                    self.errors.push(format!("steps[{i}].time must be HH:MM (got '{sent}')"));
                }
            }
        }
        Self::mode(&mut step, r);
        for (key, max) in [("detail", 200), ("duration", 24)] {
            let text = self.str(r.get(key), max);
            put(&mut step, key, text);
        }
        let price = self.price(r.get("price"), either(r.get("price_note"), r.get("priceNote")));
        put(&mut step, "price", price);
        if r.get("deadline") == Some(&Value::Bool(true)) {
            step.insert("deadline".into(), Value::Bool(true));
        }
        let link = self.link(either(r.get("link"), r.get("url")));
        put(&mut step, "link", link);
        if let Some(alternatives) = r.get("alternatives").and_then(Value::as_array) {
            if alternatives.len() > 3 {
                self.errors.push(format!("steps[{i}].alternatives: at most 3 (got {})", alternatives.len()));
            }
            let alternatives: Vec<Value> = take_at_most(alternatives, 3).filter_map(|a| self.alternative(a)).collect();
            if !alternatives.is_empty() {
                step.insert("alternatives".into(), Value::Array(alternatives));
            }
        }
        Some(Value::Object(step))
    }

    fn alternative(&mut self, a: &Value) -> Option<Value> {
        let title = self.str(a.get("title"), 80)?;
        let mut alt = Map::new();
        alt.insert("title".into(), Value::from(title));
        Self::mode(&mut alt, a);
        for (key, max) in [("detail", 160), ("duration", 24)] {
            let text = self.str(a.get(key), max);
            put(&mut alt, key, text);
        }
        let price = self.price(a.get("price"), either(a.get("price_note"), a.get("priceNote")));
        put(&mut alt, "price", price);
        Some(Value::Object(alt))
    }

    fn timeline(&mut self, raw: &Value) -> Option<Map<String, Value>> {
        let title = self.title(raw);
        let steps = raw.get("steps").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
        if !(1..=24).contains(&steps.len()) {
            self.errors.push(format!("'steps' must have 1-24 items (got {})", steps.len()));
        }
        let steps: Vec<Value> = take_at_most(steps, 24).enumerate().filter_map(|(i, s)| self.step(s, i)).collect();
        let title = title.filter(|_| self.errors.is_empty())?;
        let mut spec = Map::new();
        spec.insert("view".into(), Value::from("timeline"));
        spec.insert("title".into(), Value::from(title));
        spec.insert("steps".into(), Value::Array(steps));
        self.texts(&mut spec, raw, &["subtitle", "verdict"]);
        Some(spec)
    }
}

fn is_web(s: &str) -> bool {
    let start = |prefix: &str| s.get(..prefix.len()).is_some_and(|p| p.eq_ignore_ascii_case(prefix));
    start("http://") || start("https://")
}

/// "184 EUR", "184,50": the first number of a price written as text.
fn amount(value: &Value) -> Option<f64> {
    if let Some(n) = value.as_f64() {
        return Some(n);
    }
    let text: Vec<u8> = value.as_str()?.chars().filter(|c| !js::is_space(*c)).collect::<String>().into_bytes();
    let digits = |from: usize| text[from..].iter().take_while(|b| b.is_ascii_digit()).count();
    let start = (0..text.len()).find(|i| text[*i].is_ascii_digit() || (text[*i] == b'-' && digits(i + 1) > 0))?;
    let mut end = start + 1 + digits(start + 1);
    if matches!(text.get(end), Some(b'.' | b',')) && digits(end + 1) > 0 {
        end += 1 + digits(end + 1);
    }
    let number = std::str::from_utf8(&text[start..end]).ok()?.replacen(',', ".", 1);
    number.parse().ok().filter(|n: &f64| n.is_finite())
}

/// "8:05", "08.05" give "08:05"; anything else is not a time.
fn time_of(text: &str) -> Option<String> {
    let (h, m) = text.split_once([':', '.'])?;
    let digits = |s: &str| s.bytes().all(|b| b.is_ascii_digit());
    if !(1..=2).contains(&h.len()) || m.len() != 2 || !digits(h) || !digits(m) {
        return None;
    }
    let (hour, minute) = (h.parse::<u8>().ok()?, m.parse::<u8>().ok()?);
    (hour <= 23 && minute <= 59).then(|| format!("{hour:02}:{m}"))
}

/// `normalizeViewSpec`: the spec a page can draw, or what is wrong with it.
pub fn normalize(input: &Value) -> Result<Result<Value, Vec<String>>, NotOurs> {
    let empty = Value::Null;
    let raw = if input.is_object() { input } else { &empty };
    let kind = match raw.get("view") {
        None | Some(Value::Null) => "compare",
        Some(Value::String(kind)) => kind,
        Some(_) => return Err(NotOurs),
    };
    let mut intake = Intake { errors: Vec::new(), unsure: false };
    let spec = match kind {
        "compare" => intake.compare(raw),
        "table" => intake.table(raw),
        "timeline" => intake.timeline(raw),
        _ => None,
    };
    if intake.unsure {
        return Err(NotOurs);
    }
    Ok(match spec {
        Some(spec) => Ok(Value::Object(spec)),
        None => {
            if intake.errors.is_empty() {
                intake.errors.push(format!("unknown view '{kind}' (known: compare, table, timeline)"));
            }
            Err(intake.errors)
        }
    })
}
