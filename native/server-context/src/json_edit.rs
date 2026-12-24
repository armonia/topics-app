//! `server/lib/json-text-edit.ts`: edits one value of a JSON document as text,
//! leaving every other byte. The input is already known to be valid JSON.

use serde_json::Value;

/// A key on the path does not have the shape the edit needs.
#[derive(Debug)]
pub struct Shape(pub String);

struct Entry {
    /// Its key for an object member, its value for an array item.
    start: usize,
    key: Option<String>,
    value: usize,
    end: usize,
}

struct Container {
    open: usize,
    close: usize,
    entries: Vec<Entry>,
}

fn is_ws(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n' | b'\r')
}

fn skip_ws(t: &[u8], mut i: usize) -> usize {
    while i < t.len() && is_ws(t[i]) {
        i += 1;
    }
    i
}

fn scan_string(t: &[u8], mut i: usize) -> usize {
    i += 1;
    while i < t.len() {
        match t[i] {
            b'\\' => i += 1,
            b'"' => return i + 1,
            _ => {}
        }
        i += 1;
    }
    t.len()
}

fn scan_value(t: &[u8], mut i: usize) -> usize {
    match t.get(i) {
        Some(b'"') => scan_string(t, i),
        Some(b'{' | b'[') => container(t, i).close + 1,
        _ => {
            while i < t.len() && !is_ws(t[i]) && !matches!(t[i], b',' | b']' | b'}') {
                i += 1;
            }
            i
        }
    }
}

fn container(t: &[u8], open: usize) -> Container {
    let object = t[open] == b'{';
    let closer = if object { b'}' } else { b']' };
    let mut entries = Vec::new();
    let mut i = skip_ws(t, open + 1);
    if t.get(i) == Some(&closer) {
        return Container { open, close: i, entries };
    }
    loop {
        let start = i;
        let mut key = None;
        if object {
            let key_end = scan_string(t, i);
            key = serde_json::from_slice(&t[i..key_end]).ok();
            i = skip_ws(t, skip_ws(t, key_end) + 1);
        }
        let end = scan_value(t, i).min(t.len());
        entries.push(Entry { start, key, value: i, end });
        i = skip_ws(t, end);
        if t.get(i) != Some(&b',') {
            return Container {
                open,
                close: i.min(t.len()),
                entries,
            };
        }
        i = skip_ws(t, i + 1);
    }
}

/// The whitespace before `pos` on its line, or `None` when something else is there.
fn indent_before(text: &str, pos: usize) -> Option<&str> {
    let head = &text[..pos];
    let trimmed = head.trim_end_matches([' ', '\t']);
    (trimmed.is_empty() || trimmed.ends_with('\n')).then(|| &head[trimmed.len()..])
}

fn line_indent(text: &str, pos: usize) -> &str {
    let start = text[..pos].rfind('\n').map_or(0, |i| i + 1);
    let line = &text[start..];
    &line[..line.len() - line.trim_start_matches([' ', '\t']).len()]
}

/// The document's indentation step, read off its first indented line.
fn indent_unit(text: &str) -> &str {
    for (at, _) in text.match_indices('\n') {
        let line = &text[at + 1..];
        let rest = line.trim_start_matches([' ', '\t']);
        if rest.len() < line.len() && rest.starts_with(['"', '{', '[']) {
            return &line[..line.len() - rest.len()];
        }
    }
    "  "
}

/// `JSON.stringify(value)`, or with `unit` as the step and `indent` before each line.
fn render(value: &Value, unit: &str, indent: Option<&str>) -> String {
    let Some(indent) = indent else { return value.to_string() };
    let mut out = Vec::new();
    // `JSON.stringify` uses at most ten characters of the step.
    let unit = &unit.as_bytes()[..unit.len().min(10)];
    let mut serializer = serde_json::Serializer::with_formatter(&mut out, serde_json::ser::PrettyFormatter::with_indent(unit));
    if serde::Serialize::serialize(value, &mut serializer).is_err() {
        return value.to_string();
    }
    String::from_utf8_lossy(&out).replace('\n', &format!("\n{indent}"))
}

fn splice(text: &str, from: usize, to: usize, insert: &str) -> String {
    format!("{}{insert}{}", &text[..from], &text[to..])
}

/// The last member of that name, the one `JSON.parse` keeps.
fn member<'a>(c: &'a Container, key: &str) -> Option<(usize, &'a Entry)> {
    c.entries.iter().enumerate().rev().find(|(_, e)| e.key.as_deref() == Some(key))
}

/// Walks down the path: the deepest object reached, how many keys exist, the last entry.
fn walk(text: &str, path: &[&str]) -> Result<(Container, usize, Option<usize>), Shape> {
    let t = text.as_bytes();
    let at = skip_ws(t, 0);
    if t.get(at) != Some(&b'{') {
        return Err(Shape("the document is not an object".into()));
    }
    let mut current = container(t, at);
    for (depth, key) in path.iter().enumerate() {
        let Some((index, entry)) = member(&current, key) else {
            return Ok((current, depth, None));
        };
        if depth == path.len() - 1 {
            return Ok((current, path.len(), Some(index)));
        }
        if t.get(entry.value) != Some(&b'{') {
            return Err(Shape(format!("{} is not an object", path[..=depth].join("."))));
        }
        current = container(t, entry.value);
    }
    Ok((current, 0, None))
}

fn insert(text: &str, c: &Container, key: Option<&str>, value: &Value) -> String {
    let unit = indent_unit(text);
    let prefix = key.map(|k| format!("{}: ", Value::from(k))).unwrap_or_default();
    if let Some(last) = c.entries.last() {
        let indent = indent_before(text, last.start);
        let separator = indent.map_or(", ".to_string(), |i| format!(",\n{i}"));
        return splice(
            text,
            last.end,
            last.end,
            &format!("{separator}{prefix}{}", render(value, unit, indent)),
        );
    }
    let outer = line_indent(text, c.open);
    let inner = format!("{outer}{unit}");
    splice(
        text,
        c.open + 1,
        c.close,
        &format!("\n{inner}{prefix}{}\n{outer}", render(value, unit, Some(&inner))),
    )
}

fn remove(text: &str, c: &Container, index: usize) -> String {
    let n = c.entries.len();
    if n == 1 {
        splice(text, c.open + 1, c.close, "")
    } else if index < n - 1 {
        splice(text, c.entries[index].start, c.entries[index + 1].start, "")
    } else {
        splice(text, c.entries[index - 1].end, c.entries[index].end, "")
    }
}

/// Sets the value at `path`, making the missing objects.
pub fn set(text: &str, path: &[&str], value: Value) -> Result<String, Shape> {
    let (c, depth, found) = walk(text, path)?;
    if let Some(index) = found {
        let entry = &c.entries[index];
        return Ok(splice(
            text,
            entry.value,
            entry.end,
            &render(&value, indent_unit(text), indent_before(text, entry.start)),
        ));
    }
    let mut nested = value;
    for key in path[depth + 1..].iter().rev() {
        let mut object = serde_json::Map::new();
        object.insert(key.to_string(), nested);
        nested = Value::Object(object);
    }
    Ok(insert(text, &c, Some(path[depth]), &nested))
}

/// Removes every member at `path`.
pub fn delete(text: &str, path: &[&str]) -> Result<String, Shape> {
    let mut text = text.to_string();
    loop {
        let (c, _, found) = walk(&text, path)?;
        let Some(index) = found else { return Ok(text) };
        text = remove(&text, &c, index);
    }
}

fn array_at(text: &str, path: &[&str]) -> Result<Option<Container>, Shape> {
    let (c, _, found) = walk(text, path)?;
    let Some(index) = found else { return Ok(None) };
    let value = c.entries[index].value;
    if text.as_bytes().get(value) != Some(&b'[') {
        return Err(Shape(format!("{} is not an array", path.join("."))));
    }
    Ok(Some(container(text.as_bytes(), value)))
}

fn same(text: &str, entry: &Entry, item: &str) -> bool {
    serde_json::from_str::<Value>(&text[entry.value..entry.end]).is_ok_and(|v| v.as_str() == Some(item))
}

/// Appends `item` to the array at `path`, making it; unchanged when already there.
pub fn array_add(text: &str, path: &[&str], item: &str) -> Result<String, Shape> {
    let Some(array) = array_at(text, path)? else {
        return set(text, path, Value::Array(vec![item.into()]));
    };
    if array.entries.iter().any(|e| same(text, e, item)) {
        return Ok(text.to_string());
    }
    Ok(insert(text, &array, None, &item.into()))
}

/// Removes every copy of `item` from the array at `path`.
pub fn array_remove(text: &str, path: &[&str], item: &str) -> Result<String, Shape> {
    let mut text = text.to_string();
    loop {
        let Some(array) = array_at(&text, path)? else { return Ok(text) };
        let Some(index) = array.entries.iter().position(|e| same(&text, e, item)) else {
            return Ok(text);
        };
        text = remove(&text, &array, index);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DOC: &str = "{\n  \"permissions\": { \"deny\": [\"A\", \"B\"] },\n  \"other\": [1,2]\n}\n";

    #[test]
    fn edits_only_the_entry() {
        let added = array_add(DOC, &["permissions", "deny"], "C").unwrap();
        assert_eq!(added, DOC.replace("\"B\"]", "\"B\", \"C\"]"));
        assert_eq!(array_remove(&added, &["permissions", "deny"], "C").unwrap(), DOC);
        let set_one = set(DOC, &["skillOverrides", "x"], "name-only".into()).unwrap();
        assert!(
            set_one.contains(",\n  \"skillOverrides\": {\n    \"x\": \"name-only\"\n  }\n}"),
            "{set_one}"
        );
        assert_eq!(
            array_add("{}\n", &["permissions", "deny"], "A").unwrap(),
            "{\n  \"permissions\": {\n    \"deny\": [\n      \"A\"\n    ]\n  }\n}\n"
        );
        assert!(array_add("{\"permissions\": 3}", &["permissions", "deny"], "A").is_err());
    }
}
