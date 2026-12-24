//! The server half of `shared/readable-view.ts` (the model's spec, never the
//! deterministic matcher, which only the client runs), its switch and caches
//! (`server/services/readable-view-{fallback,settings}.ts`) and the tool-name
//! phrase (`server/services/tool-phrase-fallback.ts`). The model call itself is
//! the wiring's: here are the prompt, the parsing and the tables.

use std::convert::Infallible;
use std::sync::LazyLock;

use regex::Regex;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Map, Value};

use crate::js::{entries, iso, is_space, now_ms, number, stringify, to_number, trim};

pub const MODEL: &str = "claude-haiku-5-5";
/// The `purpose` of both fallbacks, for the ledger.
pub const PURPOSE: &str = "readable-view";
/// A tool result larger than this is not worth sending to a model for a layout.
pub const MAX_VALUE_CHARS: usize = 200_000;

const MAX_TABLE_COLUMNS: usize = 8;
const MAX_TABLE_ROWS: usize = 40;
const MAX_LIST_ITEMS: usize = 40;
const MAX_KV_FIELDS: usize = 24;
const MAX_CELL: usize = 160;
const SIG_MAX_DEPTH: usize = 5;
const SIG_MAX_KEYS: usize = 20;
const CHUNK: usize = 10;

fn regex(pattern: &str) -> Option<Regex> {
    Regex::new(pattern).ok()
}

fn matches(re: &LazyLock<Option<Regex>>, text: &str) -> bool {
    re.as_ref().is_some_and(|re| re.is_match(text))
}

static ISO_DATE: LazyLock<Option<Regex>> = LazyLock::new(|| regex(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2}(\.[0-9]+)?)?(Z|[+-][0-9]{2}:?[0-9]{2})?$"));
static STATUS_KEY: LazyLock<Option<Regex>> = LazyLock::new(|| regex(r"(?i)^(status|state|conclusion|stato)$"));
static SUCCESS: LazyLock<Option<Regex>> = LazyLock::new(|| regex(r"(?i)^(done|success|succeeded|passed?|ok|merged|completed?|green|healthy|ready|open|approved)$"));
static DANGER: LazyLock<Option<Regex>> = LazyLock::new(|| regex(r"(?i)^(fail(ed|ure)?|error|errored|cancell?ed|rejected|red|blocked|broken|down)$"));
static WARNING: LazyLock<Option<Regex>> = LazyLock::new(|| regex(r"(?i)^(in[ _-]?progress|pending|review|running|queued|waiting|todo|backlog|needs[ _-]input|draft)$"));
static MODEL_ID: LazyLock<Option<Regex>> = LazyLock::new(|| regex(r"^[A-Za-z0-9_.:-]{0,80}$"));
static INDEX: LazyLock<Option<Regex>> = LazyLock::new(|| regex(r"\[([0-9]+)\]"));

/// `text.length` of JavaScript.
pub fn length(text: &str) -> usize {
    text.encode_utf16().count()
}

// ── Cells.

fn clip(text: &str) -> String {
    if length(text) <= MAX_CELL {
        return text.to_string();
    }
    let mut units = 0;
    let mut out: String = text
        .chars()
        .take_while(|c| {
            units += c.len_utf16();
            units < MAX_CELL
        })
        .collect();
    out.push('…');
    out
}

/// `String(value)` of a string or a number.
fn scalar(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Number(n) => number(n.as_f64().unwrap_or(f64::NAN)),
        other => stringify(other),
    }
}

fn cell_of(value: &Value, key: Option<&str>) -> Value {
    let empty = json!({ "text": "—", "kind": "empty" });
    match value {
        Value::Null => empty,
        Value::String(s) => {
            if !s.is_empty() && key.is_some_and(|k| matches(&STATUS_KEY, k)) {
                let tone = [(&SUCCESS, "success"), (&DANGER, "danger"), (&WARNING, "warning")].into_iter().find(|(re, _)| matches(re, s)).map_or("neutral", |(_, tone)| tone);
                let mut text = String::new();
                let mut gap = false;
                for c in s.chars() {
                    if matches!(c, '_' | '-') {
                        gap = true;
                        continue;
                    }
                    if std::mem::take(&mut gap) {
                        text.push(' ');
                    }
                    text.push(c);
                }
                if gap {
                    text.push(' ');
                }
                return json!({ "text": text, "kind": "status", "tone": tone });
            }
            if matches(&ISO_DATE, s) {
                return json!({ "text": s, "kind": "date" });
            }
            json!({ "text": clip(s) })
        }
        Value::Number(_) | Value::Bool(_) => json!({ "text": scalar(value) }),
        Value::Array(items) if items.is_empty() => empty,
        Value::Array(items) if items.iter().all(|x| x.is_string() || x.is_number()) => {
            let items: Vec<String> = items.iter().take(MAX_KV_FIELDS).map(|x| clip(&scalar(x))).collect();
            json!({ "text": items.join(", "), "kind": "chips", "items": items })
        }
        _ => json!({ "text": clip(&stringify(value)) }),
    }
}

fn cell_text(value: &Value) -> Value {
    cell_of(value, None)["text"].clone()
}

// ── Paths.

fn walk(current: &Value, steps: &[&str]) -> Option<Value> {
    let Some((step, rest)) = steps.split_first() else { return Some(current.clone()) };
    match current {
        Value::Array(items) if *step == "[]" => items.iter().map(|item| walk(item, rest)).collect::<Option<Vec<_>>>().map(Value::Array),
        Value::Array(items) => {
            let index = to_number(step);
            (index >= 0.0 && index.fract() == 0.0).then(|| items.get(index as usize)).flatten().and_then(|item| walk(item, rest))
        }
        Value::Object(map) if *step != "[]" => map.get(*step).and_then(|item| walk(item, rest)),
        _ => None,
    }
}

/// `foo.bar[0].baz` inside `root`; `[]` fans out over an array.
fn resolve_path(root: &Value, path: &str) -> Option<Value> {
    if path.is_empty() || path == "." {
        return Some(root.clone());
    }
    let spread = path.replace("[]", ".[]");
    let dotted = INDEX.as_ref().map_or_else(|| spread.clone(), |re| re.replace_all(&spread, ".$1").into_owned());
    let steps: Vec<&str> = dotted.split('.').filter(|s| !s.is_empty()).collect();
    walk(root, &steps)
}

/// A cell path copied in the absolute notation of the prompt is cut to its row.
fn relative_to<'a>(base: &str, path: &'a str) -> &'a str {
    let base = base.strip_suffix("[]").unwrap_or(base);
    [format!("{base}[]."), format!("{base}.")].iter().find_map(|prefix| path.strip_prefix(prefix.as_str())).unwrap_or(path)
}

// ── The declarative spec.

fn filled<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key)?.as_str().filter(|s| !s.is_empty())
}

fn label_paths(list: &Value, max: usize) -> Option<Vec<Value>> {
    let list = list.as_array().filter(|l| !l.is_empty() && l.len() <= max)?;
    list.iter()
        .map(|item| {
            let path = filled(item, "path")?;
            Some(json!({ "label": item["label"].as_str().unwrap_or(path), "path": path }))
        })
        .collect()
}

/// Structural check only: whether the paths resolve is [`resolve_spec`]'s job.
/// The answer is the spec as it is cached.
pub fn validate_spec(raw: &Value) -> Option<Value> {
    let map = raw.as_object()?;
    let kind = map.get("kind")?.as_str()?;
    let allowed: &[&str] = match kind {
        "kv" => &["kind", "fields"],
        "table" => &["kind", "columns", "rowsPath"],
        "list" => &["kind", "itemsPath", "textPath"],
        "chip" => &["kind", "path", "tone"],
        "counter" => &["kind", "label", "path"],
        "error" => &["kind", "path"],
        _ => return None,
    };
    if map.keys().any(|k| !allowed.contains(&k.as_str())) {
        return None;
    }
    match kind {
        "kv" => Some(json!({ "kind": "kv", "fields": label_paths(&raw["fields"], MAX_KV_FIELDS)? })),
        "table" => {
            let rows = filled(raw, "rowsPath")?;
            Some(json!({ "kind": "table", "columns": label_paths(&raw["columns"], MAX_TABLE_COLUMNS)?, "rowsPath": rows }))
        }
        "list" => {
            let mut spec = json!({ "kind": "list", "itemsPath": filled(raw, "itemsPath")? });
            if map.get("textPath").is_some_and(|t| !t.is_string()) {
                return None;
            }
            if let Some(text) = filled(raw, "textPath") {
                spec["textPath"] = text.into();
            }
            Some(spec)
        }
        "chip" => {
            let mut spec = json!({ "kind": "chip", "path": filled(raw, "path")? });
            if let Some(tone) = map.get("tone") {
                let tone = tone.as_str().filter(|t| matches!(*t, "neutral" | "success" | "danger" | "warning"))?;
                spec["tone"] = tone.into();
            }
            Some(spec)
        }
        "counter" => Some(json!({ "kind": "counter", "label": filled(raw, "label")?, "path": filled(raw, "path")? })),
        _ => Some(json!({ "kind": "error", "path": filled(raw, "path")? })),
    }
}

fn last_step(path: &str) -> Option<&str> {
    path.rsplit('.').next()
}

/// Reads the paths of a validated spec back from the real value; one miss
/// discards the whole view.
pub fn resolve_spec(spec: &Value, value: &Value) -> Option<Value> {
    let text = |key: &str| spec[key].as_str().unwrap_or_default();
    let listed = |key: &str| spec[key].as_array().map(Vec::as_slice).unwrap_or_default();
    let path_of = |item: &Value| item["path"].as_str().unwrap_or_default().to_string();
    match text("kind") {
        "kv" => {
            let fields = listed("fields")
                .iter()
                .map(|f| {
                    let path = path_of(f);
                    Some(json!({ "label": f["label"], "value": cell_of(&resolve_path(value, &path)?, last_step(&path)) }))
                })
                .collect::<Option<Vec<_>>>()?;
            Some(json!({ "kind": "kv", "fields": fields }))
        }
        "table" => {
            let base = text("rowsPath");
            let columns = listed("columns");
            let Value::Array(rows) = resolve_path(value, base)? else { return None };
            let rows = rows
                .iter()
                .take(MAX_TABLE_ROWS)
                .map(|row| {
                    columns
                        .iter()
                        .map(|c| {
                            let path = path_of(c);
                            Some(cell_of(&resolve_path(row, relative_to(base, &path))?, last_step(&path)))
                        })
                        .collect::<Option<Vec<_>>>()
                })
                .collect::<Option<Vec<_>>>()?;
            let labels: Vec<&Value> = columns.iter().map(|c| &c["label"]).collect();
            Some(json!({ "kind": "table", "columns": labels, "rows": rows }))
        }
        "list" => {
            let base = text("itemsPath");
            let Value::Array(items) = resolve_path(value, base)? else { return None };
            let items = items
                .iter()
                .take(MAX_LIST_ITEMS)
                .map(|item| {
                    let found = match spec["textPath"].as_str() {
                        Some(path) => resolve_path(item, relative_to(base, path))?,
                        None => item.clone(),
                    };
                    Some(json!({ "text": cell_text(&found) }))
                })
                .collect::<Option<Vec<_>>>()?;
            Some(json!({ "kind": "list", "items": items }))
        }
        "chip" => {
            let mut view = json!({ "kind": "chip", "text": cell_text(&resolve_path(value, text("path"))?) });
            if let Some(tone) = spec["tone"].as_str() {
                view["tone"] = tone.into();
            }
            Some(view)
        }
        "counter" => Some(json!({ "kind": "counter", "label": spec["label"], "value": cell_of(&resolve_path(value, text("path"))?, None) })),
        "error" => Some(json!({ "kind": "error", "message": cell_text(&resolve_path(value, text("path"))?) })),
        _ => None,
    }
}

// ── The structural signature, keys and types, never values.

pub fn shape_signature(value: &Value) -> String {
    signature(value, 0)
}

fn signature(value: &Value, depth: usize) -> String {
    if value.is_null() {
        return "null".into();
    }
    if depth >= SIG_MAX_DEPTH {
        return "any".into();
    }
    match value {
        Value::Array(items) => items.first().map_or_else(|| "[]".into(), |first| format!("[{}]", signature(first, depth + 1))),
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            let fields: Vec<String> = keys.into_iter().take(SIG_MAX_KEYS).map(|k| format!("{k}:{}", signature(&map[k], depth + 1))).collect();
            format!("{{{}}}", fields.join(","))
        }
        other => type_of(other).into(),
    }
}

fn type_of(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        _ => "object",
    }
}

fn leaf_paths(value: &Value, prefix: String, depth: usize, out: &mut Vec<String>) {
    if depth >= SIG_MAX_DEPTH || out.len() >= 60 {
        return;
    }
    match value {
        Value::Array(items) => {
            if let Some(first) = items.first() {
                leaf_paths(first, format!("{prefix}[]"), depth + 1, out);
            }
        }
        Value::Object(map) => {
            for (key, item) in entries(map).into_iter().take(SIG_MAX_KEYS) {
                let path = if prefix.is_empty() { key.clone() } else { format!("{prefix}.{key}") };
                leaf_paths(item, path, depth + 1, out);
            }
        }
        other if !prefix.is_empty() => out.push(format!("{prefix}: {}", type_of(other))),
        _ => {}
    }
}

const CATALOG: &str = r#"Catalogo chiuso di componenti. Rispondi SOLO con JSON, una di queste forme:
{"kind":"kv","fields":[{"label":"...","path":"..."}]}
{"kind":"table","columns":[{"label":"...","path":"..."}],"rowsPath":"..."}
{"kind":"list","itemsPath":"...","textPath":"..."}
{"kind":"chip","path":"...","tone":"neutral|success|danger|warning"}
{"kind":"counter","label":"...","path":"..."}
{"kind":"error","path":"..."}
Regole: ogni percorso punta dentro il JSON sottostante, in notazione a punti ("data.items[].name": [] scorre un array). Non scrivere mai un valore, solo percorsi che esistono qui sotto.
"rowsPath" e "itemsPath" sono ASSOLUTI (partono dalla radice, es. "data.items[]"); i percorsi di "columns" e "textPath" sono RELATIVI alla riga (es. "name", non "data.items[].name").
Scegli la forma piu' leggibile per questi campi (percorso: tipo):
"#;

/// The prompt names only paths and their types, never a value of the result.
pub fn fallback_prompt(tool: &str, value: &Value) -> String {
    let mut paths = Vec::new();
    leaf_paths(value, String::new(), 0, &mut paths);
    format!("{CATALOG}\nTool: {tool}\n{}", paths.join("\n"))
}

/// The view as it grows: cumulative prefixes of a table, a list or a field set.
pub fn view_chunks(view: Value) -> Vec<Value> {
    let part = match view["kind"].as_str() {
        Some("table") => "rows",
        Some("list") => "items",
        Some("kv") => "fields",
        _ => return vec![view],
    };
    let items = view[part].as_array().cloned().unwrap_or_default();
    let ends = (CHUNK..items.len()).step_by(CHUNK).chain(std::iter::once(items.len()));
    ends.map(|end| {
        let mut chunk = view.clone();
        chunk[part] = Value::Array(items[..end].to_vec());
        chunk
    })
    .collect()
}

/// One line per flush, so the client reads each layout as it comes.
pub fn ndjson(lines: Vec<Value>) -> impl futures_util::Stream<Item = Result<String, Infallible>> + Send + 'static {
    futures_util::stream::unfold(lines.into_iter(), |mut lines| async move {
        tokio::task::yield_now().await;
        lines.next().map(|line| (Ok(format!("{}\n", stringify(&line))), lines))
    })
}

/// The answer without its code fence, parsed.
fn fenced_json(text: &str) -> Option<Value> {
    let mut text = trim(text);
    if let Some(rest) = text.strip_prefix("```") {
        let rest = rest.strip_prefix("json").unwrap_or(rest);
        text = rest.strip_prefix('\n').unwrap_or(rest);
    }
    serde_json::from_str(text.strip_suffix("```").unwrap_or(text)).ok()
}

/// What the model answered, as the spec to cache; `None` is cached too.
pub fn answered_spec(text: &str) -> Option<Value> {
    validate_spec(&fenced_json(text)?)
}

fn now_iso() -> String {
    iso(now_ms() as f64).unwrap_or_default()
}

/// The cached spec of a signature: `None` never asked, `Some(None)` asked and
/// nothing came of it. A stored text that is not JSON is an error, as in Bun.
pub fn cached_spec(db: &Connection, signature: &str) -> Result<Option<Option<Value>>, String> {
    let row = db
        .query_row("SELECT spec_json FROM readable_view_cache WHERE signature = ?", [signature], |r| r.get::<_, Option<String>>(0))
        .optional()
        .map_err(|e| e.to_string())?;
    let Some(stored) = row else { return Ok(None) };
    let Some(stored) = stored else { return Ok(Some(None)) };
    let raw: Value = serde_json::from_str(&stored).map_err(|e| e.to_string())?;
    Ok(Some(validate_spec(&raw)))
}

pub fn store_spec(db: &Connection, signature: &str, tool: &str, spec: Option<&Value>) -> rusqlite::Result<()> {
    db.execute(
        "INSERT INTO readable_view_cache (signature, tool_name, spec_json, created_at) VALUES (?, ?, ?, ?) \
         ON CONFLICT(signature) DO UPDATE SET spec_json = excluded.spec_json",
        params![signature, tool, spec.map(stringify), now_iso()],
    )?;
    Ok(())
}

// ── The switch and the model: on the server, so a client never picks the model.

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Settings {
    pub fallback_enabled: bool,
    pub model: String,
}

impl Settings {
    pub fn to_json(&self) -> Value {
        json!({ "fallbackEnabled": self.fallback_enabled, "model": self.model })
    }
}

pub fn read_settings(db: &Connection) -> rusqlite::Result<Settings> {
    let row = db
        .query_row("SELECT fallback_enabled, model FROM readable_view_settings WHERE id = 1", [], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))
        .optional()?;
    Ok(row.map_or(Settings { fallback_enabled: true, model: String::new() }, |(enabled, model)| Settings { fallback_enabled: enabled != 0, model }))
}

/// `None`: not a valid patch, nothing is written.
pub fn write_settings(db: &Connection, patch: &Value) -> rusqlite::Result<Option<Settings>> {
    // An array is an object too, one that names neither field.
    let empty = Map::new();
    let patch = match patch {
        Value::Object(map) => map,
        Value::Array(_) => &empty,
        _ => return Ok(None),
    };
    let current = read_settings(db)?;
    let fallback_enabled = match patch.get("fallbackEnabled") {
        None => current.fallback_enabled,
        Some(Value::Bool(on)) => *on,
        Some(_) => return Ok(None),
    };
    let model = match patch.get("model") {
        None => current.model,
        Some(Value::String(model)) if matches(&MODEL_ID, model) => model.clone(),
        Some(_) => return Ok(None),
    };
    db.execute(
        "INSERT INTO readable_view_settings (id, fallback_enabled, model) VALUES (1, ?, ?) \
         ON CONFLICT(id) DO UPDATE SET fallback_enabled = excluded.fallback_enabled, model = excluded.model",
        params![i64::from(fallback_enabled), model],
    )?;
    Ok(Some(Settings { fallback_enabled, model }))
}

// ── The phrase of a tool name the client does not know.

const CATEGORIES: [&str; 7] = ["read", "write", "search", "network", "browser", "shell", "other"];

/// The tool name and its argument keys, never an argument value.
pub fn phrase_prompt(tool: &str, keys: &[String]) -> String {
    let keys = if keys.is_empty() { "(nessuno)".to_string() } else { keys.join(", ") };
    format!(
        "Dai un nome leggibile a una chiamata di tool. Rispondi SOLO con JSON: {{\"text\":\"<frase breve all'indicativo, es. Legge la card>\",\"category\":\"{}\"}}.\nTool: {tool}\nArgomenti: {keys}",
        CATEGORIES.join("|")
    )
}

/// `{text, category}` out of the model's answer; `None` is cached too.
pub fn answered_phrase(answer: &str) -> Option<Value> {
    let raw = fenced_json(answer)?;
    let text = raw.get("text")?.as_str().filter(|t| !t.trim_matches(is_space).is_empty() && length(t) <= 80)?;
    let category = raw.get("category")?.as_str().filter(|c| CATEGORIES.contains(c))?;
    Some(json!({ "text": trim(text), "category": category }))
}

/// `None` never asked; `Some(None)` asked and there is no phrase.
pub fn cached_phrase(db: &Connection, tool: &str) -> rusqlite::Result<Option<Option<Value>>> {
    let row = db
        .query_row("SELECT phrase, category FROM tool_phrase_cache WHERE tool_name = ?", [tool], |r| {
            Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?))
        })
        .optional()?;
    Ok(row.map(|(phrase, category)| {
        let phrase = phrase.filter(|p| !p.is_empty())?;
        let category = category.filter(|c| !c.is_empty())?;
        Some(json!({ "text": phrase, "category": category }))
    }))
}

pub fn store_phrase(db: &Connection, tool: &str, phrase: Option<&Value>) -> rusqlite::Result<()> {
    let part = |key: &str| phrase.and_then(|p| p[key].as_str());
    db.execute(
        "INSERT OR IGNORE INTO tool_phrase_cache (tool_name, phrase, category, created_at) VALUES (?, ?, ?, ?)",
        params![tool, part("text"), part("category"), now_iso()],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn value() -> Value {
        json!({ "data": { "items": [{ "name": "a", "status": "in_progress", "tags": ["x", 1] }, { "name": "b", "status": "done", "tags": [] }] }, "n": 2 })
    }

    #[test]
    fn a_table_spec_reads_the_real_values_and_one_miss_discards_it() {
        let spec = answered_spec(
            "```json\n{\"kind\":\"table\",\"columns\":[{\"label\":\"Name\",\"path\":\"data.items[].name\"},{\"path\":\"status\"},{\"path\":\"tags\"}],\"rowsPath\":\"data.items[]\"}\n```",
        )
        .unwrap();
        let view = resolve_spec(&spec, &value()).unwrap();
        assert_eq!(
            stringify(&view),
            r#"{"kind":"table","columns":["Name","status","tags"],"rows":[[{"text":"a"},{"text":"in progress","kind":"status","tone":"warning"},{"text":"x, 1","kind":"chips","items":["x","1"]}],[{"text":"b"},{"text":"done","kind":"status","tone":"success"},{"text":"—","kind":"empty"}]]}"#
        );
        let missing = json!({ "kind": "counter", "label": "n", "path": "data.nope" });
        assert!(resolve_spec(&validate_spec(&missing).unwrap(), &value()).is_none());
    }

    #[test]
    fn a_spec_cannot_carry_a_value_of_its_own() {
        for bad in [
            json!({ "kind": "chip", "path": "n", "value": 3 }),
            json!({ "kind": "chip", "path": "n", "tone": null }),
            json!({ "kind": "kv", "fields": [] }),
            json!({ "kind": "list", "itemsPath": "a", "textPath": 1 }),
            json!({ "kind": "card", "path": "n" }),
            json!("kv"),
        ] {
            assert!(validate_spec(&bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn the_shape_and_the_prompt_name_types_only() {
        assert_eq!(shape_signature(&value()), "{data:{items:[{name:string,status:string,tags:[any]}]},n:number}");
        let prompt = fallback_prompt("t", &value());
        assert!(prompt.ends_with("tipo):\n\nTool: t\ndata.items[].name: string\ndata.items[].status: string\nn: number"));
    }

    #[test]
    fn a_long_list_grows_by_ten() {
        let view = json!({ "kind": "list", "items": (0..23).collect::<Vec<_>>() });
        let sizes: Vec<usize> = view_chunks(view).iter().map(|v| v["items"].as_array().unwrap().len()).collect();
        assert_eq!(sizes, [10, 20, 23]);
    }

    #[test]
    fn settings_and_phrases_as_bun_accepts_them() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE readable_view_settings (id INTEGER PRIMARY KEY, fallback_enabled INTEGER NOT NULL DEFAULT 1, model TEXT NOT NULL DEFAULT '');
             CREATE TABLE tool_phrase_cache (tool_name TEXT PRIMARY KEY, phrase TEXT, category TEXT, created_at TEXT NOT NULL);",
        )
        .unwrap();
        assert!(write_settings(&db, &json!({ "model": "a b" })).unwrap().is_none());
        assert!(write_settings(&db, &json!({ "fallbackEnabled": null })).unwrap().is_none());
        assert!(write_settings(&db, &json!(null)).unwrap().is_none());
        let saved = write_settings(&db, &json!({ "fallbackEnabled": false })).unwrap().unwrap();
        assert_eq!(write_settings(&db, &json!([])).unwrap(), Some(saved));

        assert_eq!(cached_phrase(&db, "x").unwrap(), None);
        store_phrase(&db, "x", answered_phrase("not json").as_ref()).unwrap();
        assert_eq!(cached_phrase(&db, "x").unwrap(), Some(None));
        store_phrase(&db, "y", answered_phrase(r#"{"text":" Reads ","category":"read"}"#).as_ref()).unwrap();
        assert_eq!(cached_phrase(&db, "y").unwrap(), Some(Some(json!({ "text": "Reads", "category": "read" }))));
    }
}
