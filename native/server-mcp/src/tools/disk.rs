//! `disk-tools.ts`: what takes the disk space, read from the last saved measure.
//! Nothing is measured or removed.

use serde_json::Value;

use crate::http::Tool;
use crate::js;
use crate::server::Bridge;

const FOLDERS_PER_USE: usize = 4;

/// `toFixed(1)` of the decimal gigabytes.
fn gb(bytes: f64) -> String {
    format!("{:.1} GB", bytes / 1e9)
}

fn number(v: &Value, key: &str) -> f64 {
    js::field(v, key).and_then(Value::as_f64).unwrap_or(0.0)
}

fn list<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    js::array(v, key).map_or(&[], Vec::as_slice)
}

fn text(v: &Value, key: &str) -> String {
    js::text(js::field(v, key))
}

fn folder_line(f: &Value, indent: &str) -> String {
    let readable = js::some(f, "bytes").is_some();
    let size = if readable { format!("{}, removing frees {}", gb(number(f, "bytes")), gb(number(f, "reclaimBytes"))) } else { "not readable".into() };
    let floor = if number(f, "unreadable") > 0.0 && readable { " (partly unreadable: at least this much)" } else { "" };
    format!("{indent}{}: {size}{floor}", text(f, "path"))
}

/// The first of a list, and what is left out of it said by number and weight.
fn first_of(folders: &[Value], rest: Option<&Value>, indent: &str, more: &dyn Fn(&Value) -> Vec<String>) -> Vec<String> {
    let mut lines: Vec<String> = folders.iter().take(FOLDERS_PER_USE).flat_map(|f| std::iter::once(folder_line(f, indent)).chain(more(f))).collect();
    let hidden = folders.get(FOLDERS_PER_USE..).unwrap_or(&[]);
    let count = hidden.len() as f64 + rest.map_or(0.0, |r| number(r, "count"));
    if count > 0.0 {
        let weight = hidden.iter().map(|f| number(f, "bytes")).sum::<f64>() + rest.map_or(0.0, |r| number(r, "bytes"));
        lines.push(format!("{indent}and {count} more: {}", gb(weight)));
    }
    lines
}

fn machine_text(name: &str, map: &Value) -> String {
    let mut lines = vec![
        format!("## {name}"),
        if js::truthy(js::field(map, "measuredAt")) { format!("measured {}", text(map, "measuredAt")) } else { "no complete measure yet".into() },
    ];
    if !js::truthy(js::field(map, "scanner")) {
        lines.push("this machine has no scanner: folders are not measured".into());
    }
    for v in list(map, "volumes") {
        lines.push(format!(
            "disk {}: {} free of {}, {} used, {} not measured",
            text(v, "mount"), gb(number(v, "freeBytes")), gb(number(v, "totalBytes")), gb(number(v, "usedBytes")), gb(number(v, "unmeasuredBytes"))
        ));
        if number(v, "overcountBytes") > 0.0 {
            lines.push(format!("  the folders add up to {} more than is used: shared data was counted twice", gb(number(v, "overcountBytes"))));
        }
        if js::some(v, "grownBytes").is_some() {
            lines.push(format!("  change in {} h: {}, of which {} in no measured folder", text(v, "sinceHours"), gb(number(v, "grownBytes")), gb(number(v, "unmeasuredGrownBytes"))));
        }
        for usage in list(v, "uses") {
            let size = if js::some(usage, "bytes").is_some() {
                format!("{}{}", gb(number(usage, "bytes")), if js::truthy(js::field(usage, "partial")) { " at least" } else { "" })
            } else {
                "not readable".into()
            };
            lines.push(format!("  {}: {size}", text(usage, "use")));
            lines.extend(first_of(list(usage, "folders"), None, "    ", &|folder| first_of(list(folder, "children"), js::some(folder, "rest"), "      ", &|_| Vec::new())));
        }
    }
    if !list(map, "growth").is_empty() {
        lines.push("grew:".into());
        for g in list(map, "growth") {
            let writer = js::some(g, "writer");
            let part = |key: &str| writer.and_then(|w| js::some(w, key));
            let who: Vec<String> = [
                part("project").map(|p| format!("project {}", js::text(Some(p)))),
                part("card").map(|c| format!("card {} \"{}\"", js::head(&text(c, "id"), 8), text(c, "title"))),
                part("chat").map(|c| format!("chat \"{}\"", text(c, "name"))),
            ]
            .into_iter()
            .flatten()
            .collect();
            let who = if who.is_empty() { String::new() } else { format!(" ({})", who.join(", ")) };
            lines.push(format!("  {}: +{} in {} h{who}", text(g, "path"), gb(number(g, "bytes")), text(g, "sinceHours")));
        }
    }
    lines.join("\n")
}

impl Bridge {
    pub(crate) async fn disk_usage(&self) -> Tool {
        let body = self.get("/api/disk-space/machines").await?;
        let space = self.get("/api/disk-space").await?;
        let Some(map) = js::some(&body, "map") else { return Ok("This Topics server keeps no disk map.".into()) };
        let mut parts = vec![machine_text("this computer", map)];
        let removable: Vec<String> = list(&space, "entries")
            .iter()
            .filter(|e| js::truthy(js::field(e, "command")) && number(e, "bytes") > 0.0)
            .map(|e| format!("  {}: {} ({})", text(e, "label"), gb(number(e, "bytes")), text(e, "effect")))
            .collect();
        if !removable.is_empty() {
            parts.push(format!("can be freed by the person in Settings, Disk space:\n{}", removable.join("\n")));
        }
        for peer in list(&body, "peers") {
            parts.push(match js::some(peer, "map") {
                Some(map) => machine_text(&format!("{} ({}, received {})", text(peer, "name"), text(peer, "state"), text(peer, "fetchedAt")), map),
                None => format!("## {}\nno map: {}", text(peer, "name"), text(peer, "state")),
            });
        }
        Ok(parts.join("\n\n"))
    }
}
