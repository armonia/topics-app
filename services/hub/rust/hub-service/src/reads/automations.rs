//! `/api/automations/summary` from the copy of the automations model that the job of the rounds keeps (port of
//! `summary` in src/automations/index.mjs and `calendarSummary` in calendar.mjs). Only the fields the summary reads are
//! deserialized, so the 1 MB model never becomes a tree in memory.
use hub_core::js::{self, n};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::cmp::Ordering;

#[derive(Deserialize)]
struct Copy {
    at: Option<f64>,
    model: Option<Model>,
}

#[derive(Deserialize)]
struct Model {
    verdict: Option<Map<String, Value>>,
    #[serde(default)]
    reminders: Vec<Item>,
    #[serde(default)]
    tasks: Vec<Item>,
    footer: Option<Footer>,
    #[serde(rename = "checkedAt")]
    checked_at: Option<Value>,
}

#[derive(Deserialize)]
struct Footer {
    #[serde(default)]
    sources: Vec<Map<String, Value>>,
}

#[derive(Deserialize)]
struct Item {
    reminder: Option<Value>,
    title: Option<String>,
    next: Option<f64>,
}

/// A copy older than this is not served (the Node reader rebuilds the model instead).
pub const MAX_AGE_MS: f64 = 15.0 * 60_000.0;

/// Folds a character to a primary key: lower case without the accents of Italian.
fn fold(c: char) -> char {
    let l = c.to_lowercase().next().unwrap_or(c);
    match l {
        'à' | 'á' | 'â' | 'ä' => 'a',
        'è' | 'é' | 'ê' | 'ë' => 'e',
        'ì' | 'í' | 'î' | 'ï' => 'i',
        'ò' | 'ó' | 'ô' | 'ö' => 'o',
        'ù' | 'ú' | 'û' | 'ü' => 'u',
        x => x,
    }
}

/// Order of the classes in the collation: spaces and punctuation, then digits, then letters.
fn class(c: char) -> u8 {
    if c.is_alphabetic() { 2 } else if c.is_numeric() { 1 } else { 0 }
}

/// A close stand-in for `localeCompare(_, 'it')` on titles: letters first by base letter, then accents, then lower case
/// before upper case. It only breaks ties between entries that happen at the very same instant.
pub fn it_cmp(a: &str, b: &str) -> Ordering {
    let key = |s: &str| s.chars().map(|c| (class(c), fold(c))).collect::<Vec<_>>();
    key(a)
        .cmp(&key(b))
        .then_with(|| a.chars().map(|c| fold(c) != c.to_lowercase().next().unwrap_or(c)).cmp(b.chars().map(|c| fold(c) != c.to_lowercase().next().unwrap_or(c))))
        .then_with(|| a.chars().map(|c| c.is_uppercase()).cmp(b.chars().map(|c| c.is_uppercase())))
}

/// The summary and the instant the copy was made (ms). `None` when the copy does not read like the Node reader needs.
pub fn build(text: &str) -> Option<(f64, Value)> {
    let copy: Copy = serde_json::from_str(text).ok()?;
    let at = copy.at?;
    let m = copy.model?;
    let verdict = m.verdict?;
    // calendar items: reminders with a date and every task, the nearest first, then by title
    let mut items: Vec<&Item> = m.reminders.iter().filter(|c| js::truthy(c.reminder.as_ref())).chain(m.tasks.iter()).collect();
    let mut titled = Vec::with_capacity(items.len());
    for i in items.drain(..) {
        titled.push((i, i.title.as_deref()?));
    }
    titled.sort_by(|a, b| {
        let (x, y) = (a.0.next.unwrap_or(f64::INFINITY), b.0.next.unwrap_or(f64::INFINITY));
        if x == y { it_cmp(a.1, b.1) } else { x.total_cmp(&y) }
    });
    let next = titled.iter().find(|(i, _)| i.next.is_some());
    let kind = |i: &Item| if js::truthy(i.reminder.as_ref()) && m.reminders.iter().any(|r| std::ptr::eq(r, i)) { "promemoria" } else { "compito" };
    let calendar = json!({
        "count": titled.len(),
        "next": next.map_or(Value::Null, |(i, t)| json!({ "title": t, "at": n(i.next.unwrap_or(0.0)), "kind": kind(i) })),
    });
    let mut out = Map::new();
    for k in ["needsYou", "broken", "ok", "hidden", "runsToday"] {
        if let Some(v) = verdict.get(k) {
            out.insert(k.into(), v.clone());
        }
    }
    out.insert("calendar".into(), calendar);
    if let Some(c) = m.checked_at.filter(|c| !c.is_null()) {
        out.insert("checkedAt".into(), c);
    }
    let footer = m.footer?;
    let sources = footer.sources.iter().map(|s| {
        let mut o = Map::new();
        for k in ["name", "ok", "at"] {
            if let Some(v) = s.get(k) {
                o.insert(k.into(), v.clone());
            }
        }
        o.insert("pending".into(), Value::Bool(js::truthy(s.get("pending"))));
        Value::Object(o)
    });
    out.insert("sources".into(), Value::Array(sources.collect()));
    Some((at, Value::Object(out)))
}

/// `build` when the copy is fresh enough to serve (`now` in ms).
pub fn summary(text: &str, now: f64) -> Option<Value> {
    build(text).filter(|(at, _)| now - at < MAX_AGE_MS).map(|(_, v)| v)
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: f64 = 1_793_872_800_000.0;

    fn copy(at: f64, extra: &str) -> String {
        format!(
            r#"{{"at":{at},"model":{{"verdict":{{"needsYou":7,"broken":2,"ok":100,"tasks":0,"hidden":11,"runsToday":2006,"own":7}},"checkedAt":123,
            "reminders":[{{"title":"Zeta","reminder":true,"next":2000,"x":{{"big":[1,2,3]}}}},{{"title":"Senza data","reminder":true,"next":null}},{{"title":"Non è un promemoria","next":1}}],
            "tasks":[{{"title":"Àlfa","next":2000}},{{"title":"Ultimo"}}],
            "footer":{{"sources":[{{"name":"a","label":"A","ok":true,"at":5,"pending":false,"note":null}},{{"name":"b","ok":false,"at":6}}]}}{extra}}}}}"#
        )
    }

    #[test]
    fn summary_has_the_verdict_the_nearest_item_and_the_sources() {
        let v = summary(&copy(NOW - 60_000.0, ""), NOW).unwrap();
        assert_eq!(v["needsYou"], json!(7));
        assert_eq!((v["broken"].clone(), v["ok"].clone(), v["hidden"].clone(), v["runsToday"].clone()), (json!(2), json!(100), json!(11), json!(2006)));
        assert!(v.get("tasks").is_none() && v.get("own").is_none(), "only the contract's keys go out");
        // four items (the reminder without `reminder` is out of the calendar); two at the same instant: the title decides
        assert_eq!(v["calendar"]["count"], json!(4));
        assert_eq!(v["calendar"]["next"], json!({ "title": "Àlfa", "at": 2000, "kind": "compito" }));
        assert_eq!(v["checkedAt"], json!(123));
        assert_eq!(v["sources"], json!([{ "name": "a", "ok": true, "at": 5, "pending": false }, { "name": "b", "ok": false, "at": 6, "pending": false }]));
        let keys: Vec<&String> = v.as_object().unwrap().keys().collect();
        assert_eq!(keys, ["needsYou", "broken", "ok", "hidden", "runsToday", "calendar", "checkedAt", "sources"]);
    }

    #[test]
    fn an_old_or_unreadable_copy_is_not_served() {
        assert!(summary(&copy(NOW - 16.0 * 60_000.0, ""), NOW).is_none());
        assert!(summary("{rotto", NOW).is_none());
        assert!(summary(r#"{"at":1,"model":null}"#, 2.0).is_none());
    }

    #[test]
    fn no_dated_item_means_no_next() {
        let v = summary(r#"{"at":10,"model":{"verdict":{"ok":1},"reminders":[],"tasks":[{"title":"x"}],"footer":{"sources":[]},"checkedAt":9}}"#, 11.0).unwrap();
        assert_eq!(v["calendar"], json!({ "count": 1, "next": null }));
    }

    #[test]
    fn titles_sort_like_italian_collation_for_the_common_cases() {
        let mut t = ["zeta", "Àlfa", "alfa", "Beta", "beta", "10 volte", "-x"];
        t.sort_by(|a, b| it_cmp(a, b));
        assert_eq!(t, ["-x", "10 volte", "alfa", "Àlfa", "beta", "Beta", "zeta"]);
    }
}
