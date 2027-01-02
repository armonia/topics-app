//! `shared/model-pricing.ts` and `calculateCostWithCache` of `scripts/lib/usage/pricing.ts`.

use std::sync::OnceLock;

use regex::Regex;

#[derive(Clone, Copy, Debug)]
pub struct Price {
    input: f64,
    output: f64,
    cache_read: f64,
    /// Over this many prompt tokens: (input, output).
    long_prompt: Option<(f64, f64, f64)>,
}

const STANDARD: f64 = 0.1;

const fn price(input: f64, output: f64, cache_read: f64) -> Price {
    Price { input, output, cache_read, long_prompt: None }
}

/// Same rows and same order as the TypeScript table. Fast mode is left out: the proxy rows carry none.
const TABLE: &[(&str, Price)] = &[
    ("claude-fable-5-2", price(10.0, 50.0, 0.025)),
    ("claude-fable-5-1", price(10.0, 50.0, 0.025)),
    ("claude-mythos-5-1", price(10.0, 50.0, 0.025)),
    ("claude-fable-5", price(10.0, 50.0, STANDARD)),
    ("claude-mythos-5", price(10.0, 50.0, STANDARD)),
    ("claude-opus-5-6", price(4.0, 20.0, 0.05)),
    ("claude-opus-5-5", price(4.0, 20.0, 0.05)),
    ("claude-opus-5", price(5.0, 25.0, STANDARD)),
    ("claude-opus-4-8", price(5.0, 25.0, STANDARD)),
    ("claude-opus-4-7", price(5.0, 25.0, STANDARD)),
    ("claude-opus-4-6", price(5.0, 25.0, STANDARD)),
    ("claude-sonnet-5-6", price(2.0, 10.0, 0.05)),
    ("claude-sonnet-5-5", price(2.0, 10.0, 0.05)),
    ("claude-sonnet-5", price(2.0, 10.0, STANDARD)),
    ("claude-sonnet-4-6", price(3.0, 15.0, STANDARD)),
    ("claude-haiku-5-5", Price { input: 0.1, output: 0.5, cache_read: STANDARD, long_prompt: Some((100_000.0, 0.5, 2.5)) }),
    ("claude-haiku-4-5", price(1.0, 5.0, STANDARD)),
    ("claude-opus-4-5", price(5.0, 25.0, STANDARD)),
    ("claude-opus-4-1", price(15.0, 75.0, STANDARD)),
    ("claude-sonnet-4-5", price(3.0, 15.0, STANDARD)),
    ("claude-opus-4-20250514", price(15.0, 75.0, STANDARD)),
    ("claude-sonnet-4-20250514", price(3.0, 15.0, STANDARD)),
    ("claude-3-7-sonnet", price(3.0, 15.0, STANDARD)),
    ("claude-3-5-haiku", price(0.8, 4.0, STANDARD)),
    ("gpt-4o", price(2.5, 10.0, STANDARD)),
    ("gpt-4o-mini", price(0.15, 0.6, STANDARD)),
    ("gpt-o3", price(10.0, 40.0, STANDARD)),
    ("gpt-o3-mini", price(1.1, 4.4, STANDARD)),
];

const RUNTIME_PREFIXES: [&str; 8] = ["topics", "claude-code", "codex", "jcode", "claude", "openai", "gemini", "muse"];

struct Patterns {
    window: Regex,
    version: Regex,
    routing: Regex,
    namespace: Regex,
    bedrock: Regex,
    vertex: Regex,
    dotted: Regex,
    date: Regex,
    claude_id: Regex,
}

fn patterns() -> Option<&'static Patterns> {
    static PATTERNS: OnceLock<Option<Patterns>> = OnceLock::new();
    PATTERNS
        .get_or_init(|| {
            let re = |p: &str| Regex::new(p).ok();
            Some(Patterns {
                window: re(r"\[[^\]]*\]\s*$")?,
                version: re(r"-v[0-9]+:[0-9]+$")?,
                routing: re(r":[a-z0-9-]+$")?,
                namespace: re(r"^.*/")?,
                bedrock: re(r"^(?:[a-z]{2,4}\.)?anthropic\.")?,
                vertex: re(r"@([0-9]{8})$")?,
                dotted: re(r"(claude-(?:opus|sonnet|haiku|fable|mythos)-[0-9]+)\.([0-9]+)")?,
                date: re(r"-[0-9]{8}$")?,
                claude_id: re(r"^claude-(opus|sonnet|haiku|fable|mythos)-([0-9]{1,2})(?:-([0-9]{1,2}))?(?:-[0-9]{8})?$")?,
            })
        })
        .as_ref()
}

fn row(key: &str) -> Option<Price> {
    TABLE.iter().find(|(k, _)| *k == key).map(|(_, p)| *p)
}

/// `claude-haiku-4.5` -> `claude-haiku-4-5`, only where the version ends there or goes on with `-`.
fn hyphenate(p: &Patterns, id: &str) -> String {
    let mut out = id.to_owned();
    let dots: Vec<usize> = p
        .dotted
        .captures_iter(id)
        .filter_map(|c| {
            let end = c.get(0)?.end();
            let ends = id[end..].is_empty() || id[end..].starts_with('-');
            ends.then(|| c.get(1).map(|g| g.end())).flatten()
        })
        .collect();
    for at in dots {
        out.replace_range(at..at + 1, "-");
    }
    out
}

fn normalize(p: &Patterns, model: &str) -> String {
    let mut bare = model.trim().to_lowercase();
    if let Some((head, rest)) = bare.split_once(':') {
        if RUNTIME_PREFIXES.contains(&head) {
            bare = rest.to_owned();
        }
    }
    let s = p.window.replace(&bare, "");
    let s = p.version.replace(s.trim(), "");
    let s = p.routing.replace(&s, "");
    let s = p.namespace.replace(&s, "");
    let s = p.bedrock.replace(&s, "");
    let stripped = p.vertex.replace(&s, "-$1").into_owned();
    let hyphenated = hyphenate(p, &stripped);
    if row(&hyphenated).is_some() || row(&p.date.replace(&hyphenated, "")).is_some() {
        hyphenated
    } else {
        stripped
    }
}

/// (family, major * 100 + minor).
fn claude_id(p: &Patterns, id: &str) -> Option<(String, u32)> {
    let bare = p.window.replace(&id.trim().to_lowercase(), "").into_owned();
    let c = p.claude_id.captures(&bare)?;
    let major: u32 = c.get(2)?.as_str().parse().ok()?;
    let minor: u32 = match c.get(3) {
        Some(m) => m.as_str().parse().ok()?,
        None => 0,
    };
    Some((c.get(1)?.as_str().to_owned(), major * 100 + minor))
}

fn newest_of_family(p: &Patterns, family: &str) -> Option<(u32, Price)> {
    let mut best: Option<(u32, Price)> = None;
    for (key, price) in TABLE {
        if let Some((f, rank)) = claude_id(p, key) {
            if f == family && best.is_none_or(|(r, _)| rank > r) {
                best = Some((rank, *price));
            }
        }
    }
    best
}

/// `modelPrice`: the exact row, a newer release of a family, the longest key contained, the family.
pub fn model_price(model: &str) -> Option<Price> {
    let p = patterns()?;
    let lower = normalize(p, model);
    if let Some(exact) = row(&lower).or_else(|| row(&p.date.replace(&lower, ""))) {
        return Some(exact);
    }
    if let Some((family, rank)) = claude_id(p, &lower) {
        if let Some((newest, price)) = newest_of_family(p, &family) {
            if rank > newest {
                return Some(price);
            }
        }
    }
    let mut keys: Vec<&(&str, Price)> = TABLE.iter().collect();
    keys.sort_by_key(|(k, _)| std::cmp::Reverse(k.len()));
    if let Some((_, price)) = keys.iter().find(|(k, _)| lower.contains(k)) {
        return Some(*price);
    }
    let family = claude_id(p, &lower)
        .map(|(f, _)| f)
        .or_else(|| ["fable", "mythos", "opus", "sonnet", "haiku"].iter().find(|f| lower.contains(**f)).map(|f| (*f).to_owned()));
    if let Some(family) = family {
        let found = newest_of_family(p, &family).or_else(|| if family == "mythos" { newest_of_family(p, "fable") } else { None });
        if let Some((_, price)) = found {
            return Some(price);
        }
    }
    if lower.contains("o3-mini") {
        return row("gpt-o3-mini");
    }
    if lower.contains("o3") {
        return row("gpt-o3");
    }
    None
}

/// USD of one call; 0 for a model with no price. Token counts are zero or positive.
pub fn cost_with_cache(model: &str, fresh: f64, output: f64, cache_read: f64, cache_write_5m: f64) -> f64 {
    let Some(price) = model_price(model) else { return 0.0 };
    let prompt = fresh + cache_write_5m + cache_read;
    let (input_rate, output_rate) = match price.long_prompt {
        Some((over, input, out)) if prompt > over => (input, out),
        _ => (price.input, price.output),
    };
    let input_cost = fresh * input_rate + cache_write_5m * input_rate * 1.25 + cache_read * input_rate * price.cache_read;
    (input_cost + output * output_rate) / 1_000_000.0
}
