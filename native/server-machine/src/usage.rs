//! `server/usage/proxy-usage.ts`, `shared/hub-usage.ts` and the two
//! `/api/hub-usage` routes of `server/routes/hub.ts`: the proxy's rows of a
//! window, summed or written as CSV.

use std::cmp::Ordering;
use std::collections::HashSet;

use icu_collator::options::CollatorOptions;
use icu_collator::{Collator, CollatorBorrowed};
use jiff::tz::TimeZone;
use serde_json::{Map, Value};

use crate::js::{self, num, object};
use crate::{pricing, time, Env};

const HOUR_MS: i64 = 3_600_000;
const PROXY_ROW_CAP: usize = 50_000;
pub const SWITCHBOARD_DEFAULT_URL: &str = "http://127.0.0.1:3335";

/// Where switchboard lives. Under e2e there is no default.
pub fn switchboard_base(env: &Env) -> Option<String> {
    match env.filled("TOPICS_SWITCHBOARD_URL") {
        Some(url) => Some(url.trim_end_matches('/').to_owned()),
        None => (env.get("TOPICS_E2E") != Some("1")).then(|| SWITCHBOARD_DEFAULT_URL.to_owned()),
    }
}

pub fn parse_days(raw: Option<&str>) -> i64 {
    let n = raw.map_or(0.0, js::number);
    if n == 1.0 || n == 7.0 || n == 30.0 {
        n as i64
    } else {
        7
    }
}

#[derive(Default, Clone)]
pub struct Filter {
    pub model: Option<String>,
    pub account: Option<String>,
    pub repo: Option<String>,
}

impl Filter {
    /// An empty or missing value is "all"; `-` stands for the empty folder.
    pub fn from_query(query: &[(String, String)]) -> Filter {
        let one = |k: &str| query.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone()).filter(|v| !v.is_empty());
        Filter { model: one("model"), account: one("account"), repo: one("repo").map(|r| if r == "-" { String::new() } else { r }) }
    }
}

struct Row<'a> {
    ts: f64,
    model: &'a str,
    account: &'a str,
    repo: &'a str,
    repo_path: &'a str,
    branch: &'a str,
    input: f64,
    output: f64,
    cache_read: f64,
    cache_creation: f64,
}

fn repo_key(repo: &str) -> &str {
    repo.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().unwrap_or("")
}

fn read_row(raw: &Value) -> Option<Row<'_>> {
    let text = |k: &str| raw.get(k).and_then(Value::as_str).unwrap_or("");
    let count = |k: &str| raw.get(k).and_then(Value::as_f64).filter(|v| v.is_finite() && *v > 0.0).unwrap_or(0.0);
    let or_unknown = |v: &'static str, s: &str| s.is_empty().then_some(v);
    let (model, account) = (text("model"), text("account"));
    Some(Row {
        ts: raw.get("ts").and_then(Value::as_f64).filter(|v| v.is_finite())?,
        model: or_unknown("unknown", model).unwrap_or(model),
        account: or_unknown("unknown", account).unwrap_or(account),
        repo: repo_key(text("repo")),
        repo_path: text("repo"),
        branch: text("branch"),
        input: count("inputTokens"),
        output: count("outputTokens"),
        cache_read: count("cacheReadTokens"),
        cache_creation: count("cacheCreationTokens"),
    })
}

fn matches(row: &Row, f: &Filter) -> bool {
    f.model.as_deref().is_none_or(|m| row.model == m)
        && f.account.as_deref().is_none_or(|a| row.account == a)
        && f.repo.as_deref().is_none_or(|r| row.repo == r)
}

/// Sums per key, in first-seen order until sorted.
#[derive(Default)]
struct Slices(Vec<(String, f64, f64, u64)>, std::collections::HashMap<String, usize>);

impl Slices {
    fn add(&mut self, key: &str, tokens: f64, usd: f64) -> usize {
        let at = match self.1.get(key) {
            Some(at) => *at,
            None => {
                self.0.push((key.to_owned(), 0.0, 0.0, 0));
                self.1.insert(key.to_owned(), self.0.len() - 1);
                self.0.len() - 1
            }
        };
        let slice = &mut self.0[at];
        slice.1 += tokens;
        slice.2 += usd;
        slice.3 += 1;
        at
    }

    /// Most tokens first, then by name.
    fn sorted(&self, collator: &Option<CollatorBorrowed<'static>>) -> Vec<(String, f64, f64, u64)> {
        let mut all = self.0.clone();
        all.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(Ordering::Equal).then_with(|| compare(collator, &a.0, &b.0)));
        all
    }
}

fn collator() -> Option<CollatorBorrowed<'static>> {
    Collator::try_new(Default::default(), CollatorOptions::default()).ok()
}

fn compare(collator: &Option<CollatorBorrowed<'static>>, a: &str, b: &str) -> Ordering {
    collator.as_ref().map_or_else(|| a.cmp(b), |c| c.compare(a, b))
}

fn slice_json((key, tokens, usd, requests): &(String, f64, f64, u64)) -> Map<String, Value> {
    let mut map = Map::new();
    map.insert("key".into(), Value::from(key.as_str()));
    map.insert("tokens".into(), num(*tokens));
    map.insert("listUsd".into(), num(*usd));
    map.insert("requests".into(), Value::from(*requests));
    map
}

/// `aggregateProxyUsage`.
pub fn aggregate(raw_rows: &[Value], days: i64, now: i64, filter: &Filter, zone: &TimeZone) -> Value {
    let since = time::start_of_day_ms(now, days - 1, zone);
    let (unit, buckets): (&str, Vec<i64>) = if days == 1 {
        let hours = (now - since).div_euclid(HOUR_MS) + 1;
        ("hour", (0..hours.clamp(1, 24)).map(|i| since + i * HOUR_MS).collect())
    } else {
        ("day", (0..days).map(|i| time::start_of_day_ms(now, days - 1 - i, zone)).collect())
    };
    let collator = collator();
    let (mut models, mut accounts, mut repos) = (Slices::default(), Slices::default(), Slices::default());
    let mut branches: std::collections::HashMap<String, Slices> = Default::default();
    let mut series: std::collections::HashMap<String, (Vec<f64>, Vec<f64>)> = Default::default();
    let (mut tokens_sum, mut usd_sum, mut requests, mut input_sum, mut output_sum) = (0.0, 0.0, 0u64, 0.0, 0.0);
    let mut options: [HashSet<&str>; 3] = Default::default();
    let mut oldest = f64::INFINITY;
    for raw in raw_rows {
        let Some(row) = read_row(raw) else { continue };
        oldest = oldest.min(row.ts);
        if row.ts < since as f64 || row.ts > now as f64 {
            continue;
        }
        options[0].insert(row.model);
        options[1].insert(row.account);
        options[2].insert(row.repo);
        if !matches(&row, filter) {
            continue;
        }
        let tokens = js::round(row.input + row.output + row.cache_creation + 0.1 * row.cache_read);
        let usd = pricing::cost_with_cache(row.model, row.input, row.output, row.cache_read, row.cache_creation);
        tokens_sum += tokens;
        usd_sum += usd;
        requests += 1;
        input_sum += row.input;
        output_sum += row.output;
        models.add(row.model, tokens, usd);
        accounts.add(row.account, tokens, usd);
        repos.add(row.repo, tokens, usd);
        branches.entry(row.repo.to_owned()).or_default().add(row.branch, tokens, usd);
        let Some(i) = buckets.iter().rposition(|b| row.ts >= *b as f64) else { continue };
        let s = series.entry(row.model.to_owned()).or_insert_with(|| (vec![0.0; buckets.len()], vec![0.0; buckets.len()]));
        s.0[i] += tokens;
        s.1[i] += usd;
    }
    let list = |s: &Slices| Value::Array(s.sorted(&collator).iter().map(|x| Value::Object(slice_json(x))).collect());
    let model_list = models.sorted(&collator);
    let repo_list = repos
        .sorted(&collator)
        .iter()
        .map(|r| {
            let mut map = slice_json(r);
            map.insert("branches".into(), branches.get(&r.0).map_or_else(|| Value::Array(Vec::new()), list));
            Value::Object(map)
        })
        .collect::<Vec<_>>();
    let names = |set: &HashSet<&str>| {
        let mut all: Vec<&str> = set.iter().copied().collect();
        all.sort_by(|a, b| compare(&collator, a, b).then_with(|| a.cmp(b)));
        Value::from(all)
    };
    let numbers = |v: &[f64]| Value::Array(v.iter().map(|x| num(*x)).collect());
    let empty = vec![0.0; buckets.len()];
    let from_ms = oldest.is_finite().then_some(oldest);
    let opt = |v: &Option<String>| v.clone().map_or(Value::Null, Value::from);
    object([
        ("days", Value::from(days)),
        ("sinceMs", Value::from(since)),
        ("at", Value::from(now)),
        ("unit", Value::from(unit)),
        ("buckets", Value::from(buckets.clone())),
        ("totals", object([
            ("tokens", num(tokens_sum)),
            ("listUsd", num(usd_sum)),
            ("requests", Value::from(requests)),
            ("inputTokens", num(input_sum)),
            ("outputTokens", num(output_sum)),
        ])),
        ("models", list(&models)),
        ("accounts", list(&accounts)),
        ("repos", Value::Array(repo_list)),
        ("filter", object([("model", opt(&filter.model)), ("account", opt(&filter.account)), ("repo", opt(&filter.repo))])),
        ("options", object([("models", names(&options[0])), ("accounts", names(&options[1])), ("repos", names(&options[2]))])),
        ("series", Value::Array(model_list.iter().map(|m| {
            let s = series.get(&m.0);
            object([
                ("model", Value::from(m.0.as_str())),
                ("tokens", numbers(s.map_or(&empty, |s| &s.0))),
                ("listUsd", numbers(s.map_or(&empty, |s| &s.1))),
            ])
        }).collect())),
        ("coverage", object([
            ("partial", Value::from(raw_rows.len() >= PROXY_ROW_CAP && from_ms.is_some_and(|f| f > since as f64))),
            ("fromMs", from_ms.map_or(Value::Null, num)),
        ])),
    ])
}

/// `proxyUsageCsv`; `None` when a timestamp is one `toISOString` throws on.
pub fn csv(raw_rows: &[Value], days: i64, now: i64, filter: &Filter, zone: &TimeZone) -> Option<String> {
    let since = time::start_of_day_ms(now, days - 1, zone) as f64;
    let cell = |v: &str| format!("\"{}\"", v.replace('"', "\"\""));
    let mut lines = vec!["timestamp,repo,branch,model,account,input_tokens,output_tokens".to_owned()];
    for r in raw_rows.iter().filter_map(read_row).filter(|r| r.ts >= since && r.ts <= now as f64 && matches(r, filter)) {
        lines.push(
            [time::iso(r.ts.trunc() as i64)?, cell(r.repo_path), cell(r.branch), cell(r.model), cell(r.account), js::text(r.input), js::text(r.output)].join(","),
        );
    }
    Some(lines.join("\n"))
}
