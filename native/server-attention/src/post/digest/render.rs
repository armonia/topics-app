//! `server/digest/render.ts`: the digest as numbered text.

use std::collections::{HashMap, HashSet};

use serde::Serialize;

use super::items::{option_label, DigestItem};
use super::state::{DigestEntry, DigestState};
use crate::post::js;

pub const MAX_ROW_CHARS: usize = 170;
pub const DIGEST_NAME: &str = "Punto (nuovo, da Topics)";
pub const REPLY_HINT: &str = "Per rispondere: \"ok\" = tutte le scelte consigliate · \"2.1 no: motivo\" · \"1.1 2\" = seconda opzione";

/// The wall clock of an instant in the digest's time zone (`localClock`).
#[derive(Debug, Clone, serde::Deserialize)]
pub struct LocalClock {
    pub minute: u32,
    /// `YYYY-MM-DD`.
    pub day: String,
}

#[derive(Debug, Serialize)]
pub struct RenderedDigest {
    pub text: String,
    pub map: Vec<DigestEntry>,
    pub day: String,
}

fn clip(line: &str, max: usize) -> String {
    if js::len(line) > max {
        format!("{}...", js::trim_end(js::cut(line, max.saturating_sub(3))))
    } else {
        line.to_string()
    }
}

/// `G.K` as two numbers; a part that is not one sorts as 0.
fn parse_n(n: &str) -> (u64, u64) {
    let mut parts = n.split('.').map(|p| p.parse().unwrap_or(0));
    (parts.next().unwrap_or(0), parts.next().unwrap_or(0))
}

/// Numbers for `ordered` (key, group), reusing `previous` and never reusing a number it gave out.
pub fn assign_numbers(ordered: &[(&str, &str)], previous: &[DigestEntry]) -> HashMap<String, String> {
    fn remember(groups: &mut HashMap<String, Vec<u64>>, max: &mut u64, group: &str, g: u64) {
        let list = groups.entry(group.to_string()).or_default();
        if !list.contains(&g) {
            list.push(g);
        }
        list.sort_unstable();
        *max = (*max).max(g);
    }
    let mut out = HashMap::new();
    let mut used: HashSet<String> = previous.iter().map(|e| e.n.clone()).collect();
    let before: HashMap<&str, &str> = previous.iter().map(|e| (e.key.as_str(), e.n.as_str())).collect();
    let mut groups: HashMap<String, Vec<u64>> = HashMap::new();
    let mut max = 0;
    for e in previous {
        remember(&mut groups, &mut max, &e.group, parse_n(&e.n).0);
    }
    for &(key, group) in ordered {
        if let Some(kept) = before.get(key).filter(|k| !k.is_empty()) {
            out.insert(key.to_string(), kept.to_string());
            continue;
        }
        let free = groups.get(group).into_iter().flatten().flat_map(|g| (1..=9).map(move |k| format!("{g}.{k}"))).find(|n| !used.contains(n));
        let given = free.unwrap_or_else(|| {
            max = max.saturating_add(1);
            let g = max;
            remember(&mut groups, &mut max, group, g);
            format!("{g}.1")
        });
        used.insert(given.clone());
        out.insert(key.to_string(), given);
    }
    out
}

fn decision_lines(entry: &DigestEntry, item: &DigestItem) -> [String; 2] {
    let head = match item.question.as_deref().filter(|q| !q.is_empty() && *q != item.title) {
        Some(question) => format!("{} {}: {question}", entry.n, item.title),
        None => format!("{} {}", entry.n, item.title),
    };
    let tail = item.recommended.as_deref().filter(|r| !r.is_empty()).map(|r| format!(" (consigliata: {})", option_label(r))).unwrap_or_default();
    let options = item.options.iter().enumerate().map(|(i, o)| format!("{}) {}", i + 1, option_label(o))).collect::<Vec<_>>().join(" · ");
    // A negative cap (a huge tail) clips as `slice(0, negative)` would.
    let cap = MAX_ROW_CHARS as i64 - 4 - js::len(&tail) as i64;
    let body = if cap >= 3 {
        clip(&options, cap as usize)
    } else if js::len(&options) as i64 > cap {
        let keep = js::len(&options) as i64 + (cap - 3);
        format!("{}...", js::trim_end(js::cut(&options, keep.max(0) as usize)))
    } else {
        options
    };
    [clip(&head, MAX_ROW_CHARS), format!("    {body}{tail}")]
}

pub struct RenderOptions<'a> {
    pub clock: LocalClock,
    pub max_decisions: i64,
    pub max_lines: i64,
    pub previous: Option<&'a DigestState>,
}

pub fn render_digest(items: &[DigestItem], opts: &RenderOptions) -> RenderedDigest {
    let day = opts.clock.day.clone();
    let mut date = day.split('-').skip(1);
    let month = date.next().unwrap_or("undefined");
    let dom = date.next().unwrap_or("undefined");
    let label = format!("{dom}/{month} {:02}:{:02}", opts.clock.minute / 60, opts.clock.minute % 60);

    let mut kinds: HashMap<&str, &str> = HashMap::new();
    let mut taken = 0;
    for item in items {
        let kind = if item.source == "job" {
            "info"
        } else if item.source == "card" && !item.options.is_empty() && taken < opts.max_decisions {
            taken += 1;
            "decision"
        } else {
            "queued"
        };
        kinds.insert(&item.key, kind);
    }
    let kind_of = |key: &str| kinds.get(key).copied().unwrap_or("queued");
    let rank = |kind: &str| match kind {
        "decision" => 0,
        "queued" => 1,
        _ => 2,
    };
    let mut ordered: Vec<&DigestItem> = items.iter().collect();
    ordered.sort_by_key(|i| rank(kind_of(&i.key)));
    let previous = opts.previous.filter(|p| p.day == day).map(|p| p.map.as_slice()).unwrap_or(&[]);
    let pairs: Vec<(&str, &str)> = ordered.iter().map(|i| (i.key.as_str(), i.group.as_str())).collect();
    let numbers = assign_numbers(&pairs, previous);
    let map: Vec<DigestEntry> = ordered
        .iter()
        .map(|item| DigestEntry {
            n: numbers.get(&item.key).cloned().unwrap_or_default(),
            key: item.key.clone(),
            group: item.group.clone(),
            title: item.title.clone(),
            kind: kind_of(&item.key).into(),
            source: item.source.clone(),
            signature: item.signature.clone(),
            options: item.options.clone(),
            recommended: item.recommended.clone(),
            task_id: item.task_id.clone(),
            project_id: item.project_id.clone(),
            ask_id: item.ask_id.clone(),
        })
        .collect();
    let item_of: HashMap<&str, &DigestItem> = items.iter().map(|i| (i.key.as_str(), i)).collect();
    let of_kind = |kind: &str| {
        let mut list: Vec<&DigestEntry> = map.iter().filter(|e| e.kind == kind).collect();
        list.sort_by_key(|e| parse_n(&e.n));
        list
    };
    let (decisions, queued, info) = (of_kind("decision"), of_kind("queued"), of_kind("info"));

    let header = if decisions.is_empty() {
        format!("{DIGEST_NAME} {label}\nNessuna decisione per te. In coda: {}.", queued.len())
    } else {
        format!("{DIGEST_NAME} {label}\nDecisioni per te: rispondi col numero ({}). In coda: {}.", decisions.len(), queued.len())
    };
    let mut block = Vec::new();
    let mut last_group = None;
    for e in &decisions {
        let g = parse_n(&e.n).0;
        if last_group != Some(g) {
            block.push(clip(&format!("{g} {}", e.group), MAX_ROW_CHARS));
            last_group = Some(g);
        }
        if let Some(item) = item_of.get(e.key.as_str()) {
            block.extend(decision_lines(e, item));
        }
    }
    let mut lines = vec![header, String::new()];
    if !block.is_empty() {
        lines.append(&mut block);
        lines.push(String::new());
    }
    if !info.is_empty() {
        let names = info.iter().map(|e| format!("{} {}", e.n, e.title)).collect::<Vec<_>>().join(", ");
        lines.push(clip(&format!("Automazioni in errore: {} ({names})", info.len()), MAX_ROW_CHARS));
    }
    lines.push(REPLY_HINT.into());
    if lines.len() as i64 > opts.max_lines {
        lines.truncate((opts.max_lines - 2).max(1) as usize);
        lines.push("... altro nell'app".into());
        lines.push(REPLY_HINT.into());
    }
    RenderedDigest { text: lines.join("\n"), map, day }
}
