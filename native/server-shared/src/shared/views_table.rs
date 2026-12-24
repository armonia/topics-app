//! `shared/views-table.ts`: the `table` view. Specs are the JSON objects that
//! travel on the wire.

use serde_json::{json, Map, Value};

use crate::shared::tool_call_detail::Schema;
use crate::shared::views_util::{as_record, coalesce, get, link_of, str, MAX_TEXT, MAX_TITLE};

pub const TABLE_MAX_COLUMNS: usize = 8;
pub const TABLE_MAX_ROWS: usize = 40;

/// `tableViewSchema`.
pub(crate) const TABLE_VIEW_SCHEMA: Schema = {
    use Schema::*;
    Obj(&[
        ("view", Lit("table")),
        ("title", Str),
        ("subtitle", Opt(&Str)),
        ("verdict", Opt(&Str)),
        (
            "columns",
            Arr(&Obj(&[
                ("label", Str),
                ("unit", Opt(&Str)),
                ("align", Opt(&Enum(&["start", "end"]))),
                ("better", Opt(&Enum(&["lower", "higher"]))),
                ("format", Opt(&Enum(&["duration", "price"]))),
            ])),
        ),
        (
            "rows",
            Arr(&Obj(&[
                ("cells", Arr(&Union(&[Str, Num, Null]))),
                ("note", Opt(&Str)),
                ("recommended", Opt(&Bool)),
                ("link", Opt(&Obj(&[("url", Str), ("label", Opt(&Str))]))),
            ])),
        ),
        ("footnote", Opt(&Str)),
    ])
};

fn cell_of(v: Option<&Value>) -> Value {
    match v {
        Some(Value::Number(n)) => Value::Number(n.clone()),
        other => str(other, 120).map_or(Value::Null, Value::from),
    }
}

fn set(map: &mut Map<String, Value>, key: &str, value: Option<String>) {
    if let Some(value) = value {
        map.insert(key.into(), value.into());
    }
}

fn one_of(map: &mut Map<String, Value>, from: &Value, key: &str, allowed: &[&str]) {
    if let Some(v) = get(from, key).and_then(Value::as_str).filter(|v| allowed.contains(v)) {
        map.insert(key.into(), v.into());
    }
}

pub fn normalize_table(raw: &Value, errors: &mut Vec<String>) -> Option<Value> {
    let title = str(get(raw, "title"), MAX_TITLE);
    if title.is_none() {
        errors.push("'title' (string) is required".into());
    }
    let empty = Vec::new();
    let raw_cols = get(raw, "columns").and_then(Value::as_array).unwrap_or(&empty);
    if raw_cols.is_empty() || raw_cols.len() > TABLE_MAX_COLUMNS {
        errors.push(format!("'columns' must have 1-{TABLE_MAX_COLUMNS} items (got {})", raw_cols.len()));
    }
    let mut columns: Vec<Map<String, Value>> = Vec::new();
    for (i, c) in raw_cols.iter().take(TABLE_MAX_COLUMNS).enumerate() {
        // A bare string is the common shorthand for a column.
        let r = if c.is_string() { json!({ "label": c }) } else { as_record(Some(c)) };
        let Some(label) = str(get(&r, "label"), 40) else {
            errors.push(format!("columns[{i}].label (string) is required"));
            continue;
        };
        let mut col = Map::new();
        col.insert("label".into(), label.into());
        set(&mut col, "unit", str(get(&r, "unit"), 12));
        one_of(&mut col, &r, "align", &["start", "end"]);
        one_of(&mut col, &r, "better", &["lower", "higher"]);
        one_of(&mut col, &r, "format", &["duration", "price"]);
        columns.push(col);
    }
    let raw_rows = get(raw, "rows").and_then(Value::as_array).unwrap_or(&empty);
    if raw_rows.is_empty() || raw_rows.len() > TABLE_MAX_ROWS {
        errors.push(format!("'rows' must have 1-{TABLE_MAX_ROWS} items (got {})", raw_rows.len()));
    }
    let mut rows: Vec<Map<String, Value>> = Vec::new();
    for (i, rw) in raw_rows.iter().take(TABLE_MAX_ROWS).enumerate() {
        // A row is `{cells: [...]}` or the bare array of cells.
        let r = if rw.is_array() { json!({ "cells": rw }) } else { as_record(Some(rw)) };
        let Some(raw_cells) = get(&r, "cells").and_then(Value::as_array) else {
            errors.push(format!("rows[{i}].cells (array) is required"));
            continue;
        };
        if raw_cells.len() > columns.len() {
            errors.push(format!("rows[{i}] has {} cells for {} columns", raw_cells.len(), columns.len()));
            continue;
        }
        // A short row is padded: a missing value is shown as such, not shifted.
        let cells: Vec<Value> = (0..columns.len()).map(|j| cell_of(raw_cells.get(j))).collect();
        let mut row = Map::new();
        row.insert("cells".into(), cells.into());
        set(&mut row, "note", str(get(&r, "note"), 160));
        if get(&r, "recommended") == Some(&Value::Bool(true)) {
            row.insert("recommended".into(), true.into());
        }
        if let Some(link) = link_of(coalesce(get(&r, "link"), get(&r, "url"))) {
            row.insert("link".into(), link);
        }
        rows.push(row);
    }
    let recommended = rows.iter().filter(|r| r.contains_key("recommended")).count();
    if recommended > 1 {
        errors.push(format!("at most one row may be 'recommended' (got {recommended})"));
    }
    let title = title.filter(|_| errors.is_empty())?;
    // A column whose cells are all numbers aligns to the end, unless told otherwise.
    for (j, col) in columns.iter_mut().enumerate() {
        if col.contains_key("align") {
            continue;
        }
        let mut values = rows.iter().filter_map(|r| r.get("cells")?.get(j)).filter(|v| !v.is_null()).peekable();
        if values.peek().is_some() && values.all(Value::is_number) {
            col.insert("align".into(), "end".into());
        }
    }
    let mut spec = Map::new();
    spec.insert("view".into(), "table".into());
    spec.insert("title".into(), title.into());
    spec.insert("columns".into(), columns.into_iter().map(Value::Object).collect::<Vec<_>>().into());
    spec.insert("rows".into(), rows.into_iter().map(Value::Object).collect::<Vec<_>>().into());
    for key in ["subtitle", "verdict", "footnote"] {
        set(&mut spec, key, str(get(raw, key), MAX_TEXT));
    }
    Some(Value::Object(spec))
}

/// `ranks[row][col]`: best or worst numeric value of a column that has `better`.
pub fn rank_columns(spec: &Value) -> Vec<Vec<Option<&'static str>>> {
    let empty = Vec::new();
    let columns = get(spec, "columns").and_then(Value::as_array).unwrap_or(&empty);
    let rows = get(spec, "rows").and_then(Value::as_array).unwrap_or(&empty);
    let mut ranks = vec![vec![None; columns.len()]; rows.len()];
    for (j, col) in columns.iter().enumerate() {
        let Some(better) = get(col, "better").and_then(Value::as_str).filter(|b| !b.is_empty()) else { continue };
        let cell = |r: &Value| get(r, "cells").and_then(|c| c.get(j)).and_then(Value::as_f64);
        let nums: Vec<f64> = rows.iter().filter_map(cell).collect();
        if nums.len() < 2 {
            continue;
        }
        let min = nums.iter().copied().fold(f64::INFINITY, f64::min);
        let max = nums.iter().copied().fold(f64::NEG_INFINITY, f64::max);
        if min == max {
            continue;
        }
        let (best, worst) = if better == "lower" { (min, max) } else { (max, min) };
        for (i, row) in rows.iter().enumerate() {
            match cell(row) {
                Some(v) if v == best => ranks[i][j] = Some("best"),
                Some(v) if v == worst => ranks[i][j] = Some("worst"),
                _ => {}
            }
        }
    }
    ranks
}
