//! `server/routes/profile.ts` without Discord, with `services/profile-stats.ts` and
//! `services/profile-banner.ts`. It writes nothing.

use std::collections::HashMap;
use std::sync::Mutex;

use serde_json::{json, Value};
use topics_gate::rusqlite::{Connection, Result};

use crate::db;
use crate::{js, Body, Env, Reply, Request};

const DAY_MS: i64 = 86_400_000;
const STATS_TTL_MS: i64 = 15_000;

#[derive(Clone, Default)]
struct Stats {
    sessions_total: f64,
    sessions_open: f64,
    messages_total: f64,
    messages_assistant: f64,
    tokens_chat: f64,
    tokens_agents: f64,
    measured_cents: f64,
    uncertain_rows: f64,
    tasks_total: f64,
    tasks_done: f64,
    tasks_in_progress: f64,
    projects: f64,
    agent_ms: f64,
    first_seen: Value,
    active_days: usize,
    streak_days: usize,
    last30: Vec<(String, f64)>,
}

impl Stats {
    fn tokens(&self) -> f64 {
        self.tokens_chat + self.tokens_agents
    }

    fn measured_usd(&self) -> f64 {
        js::round(self.measured_cents) / 100.0
    }

    fn agent_hours(&self) -> f64 {
        js::round(self.agent_ms / 3_600_000.0 * 10.0) / 10.0
    }

    fn to_json(&self) -> Value {
        let n = js::number;
        json!({
            "sessions": { "total": n(self.sessions_total), "open": n(self.sessions_open) },
            "messages": { "total": n(self.messages_total), "assistant": n(self.messages_assistant) },
            "tokens": { "total": n(self.tokens()), "chat": n(self.tokens_chat), "agents": n(self.tokens_agents) },
            "cost": { "measuredUsd": n(self.measured_usd()), "uncertainRows": n(self.uncertain_rows) },
            "tasks": { "total": n(self.tasks_total), "done": n(self.tasks_done), "inProgress": n(self.tasks_in_progress) },
            "projects": n(self.projects),
            "agentHours": n(self.agent_hours()),
            "activity": {
                "firstSeen": self.first_seen,
                "activeDays": self.active_days,
                "streakDays": self.streak_days,
                "last30": self.last30.iter().map(|(date, tokens)| json!({ "date": date, "tokens": n(*tokens) })).collect::<Vec<_>>(),
            },
        })
    }
}

/// `new Date(ms).toISOString().slice(0, 10)`.
fn day(ms: i64) -> String {
    let days = ms.div_euclid(DAY_MS) + 719_468;
    let era = days.div_euclid(146_097);
    let doe = days - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    format!("{:04}-{m:02}-{d:02}", yoe + era * 400 + i64::from(m <= 2))
}

/// `typeof v === "number"`: a text is nothing.
fn num(v: &Value) -> f64 {
    v.as_f64().unwrap_or(0.0)
}

fn scalar(db: &Connection, sql: &str) -> f64 {
    db::first(db, sql, []).ok().flatten().map_or(0.0, |r| num(&r[0]))
}

/// Tokens per day of one query; a day SQLite cannot read is the NULL day.
fn per_day(db: &Connection, sql: &str) -> Vec<(Option<String>, f64)> {
    let rows: Result<_> = db::all(db, sql, []);
    rows.unwrap_or_default().iter().map(|r| (r[0].as_str().map(str::to_string), num(&r[1]))).collect()
}

fn compute(db: &Connection, now: i64) -> Stats {
    let mut days: HashMap<Option<String>, f64> = per_day(
        db,
        "SELECT date(timestamp), SUM(COALESCE(usage_prompt_tokens, 0) + COALESCE(usage_completion_tokens, 0))
           FROM messages WHERE timestamp IS NOT NULL GROUP BY date(timestamp)",
    )
    .into_iter()
    .collect();
    let agents = per_day(
        db,
        "SELECT date(completed_at), SUM(agent_tokens + agent_cache_read_tokens)
           FROM tasks WHERE completed_at IS NOT NULL GROUP BY date(completed_at)",
    );
    for (date, tokens) in agents {
        if date.as_deref().is_some_and(|d| !d.is_empty()) {
            *days.entry(date).or_insert(0.0) += tokens;
        }
    }
    let active = |at: i64| days.contains_key(&Some(day(at)));
    // Today with no work yet does not break the streak: it counts from yesterday.
    let mut cursor = if active(now) { now } else { now - DAY_MS };
    let mut streak = 0;
    while active(cursor) {
        streak += 1;
        cursor -= DAY_MS;
    }
    let last30 = (0..30)
        .rev()
        .map(|i| {
            let date = day(now - i * DAY_MS);
            let tokens = days.get(&Some(date.clone())).copied().unwrap_or(0.0);
            (date, tokens)
        })
        .collect();
    Stats {
        sessions_total: scalar(db, "SELECT COUNT(*) FROM topics"),
        sessions_open: scalar(db, "SELECT COUNT(*) FROM topics WHERE archived = 0"),
        messages_total: scalar(db, "SELECT COUNT(*) FROM messages"),
        messages_assistant: scalar(db, "SELECT COUNT(*) FROM messages WHERE role = 'assistant'"),
        tokens_chat: scalar(db, "SELECT COALESCE(SUM(COALESCE(usage_prompt_tokens, 0) + COALESCE(usage_completion_tokens, 0)), 0) FROM messages"),
        tokens_agents: scalar(db, "SELECT COALESCE(SUM(agent_tokens + agent_cache_read_tokens), 0) FROM tasks"),
        measured_cents: scalar(db, "SELECT COALESCE(SUM(cost_cents), 0) FROM messages WHERE cache_read_tokens IS NOT NULL"),
        uncertain_rows: scalar(db, "SELECT COUNT(*) FROM messages WHERE cost_cents > 0 AND cache_read_tokens IS NULL"),
        tasks_total: scalar(db, "SELECT COUNT(*) FROM tasks"),
        tasks_done: scalar(db, "SELECT COUNT(*) FROM tasks WHERE status = 'done'"),
        tasks_in_progress: scalar(db, "SELECT COUNT(*) FROM tasks WHERE status = 'in_progress'"),
        projects: scalar(db, "SELECT COUNT(*) FROM projects WHERE archived = 0"),
        agent_ms: scalar(db, "SELECT COALESCE(SUM(agent_ms), 0) FROM tasks"),
        first_seen: db::first(db, "SELECT MIN(timestamp) FROM messages", []).ok().flatten().map_or(Value::Null, |r| r[0].clone()),
        active_days: days.len(),
        streak_days: streak,
        last30,
    }
}

/// Kept 15 s per database, as Bun keeps it: the count scans the whole history.
fn cached(db: &Connection, now: i64) -> Stats {
    static CACHE: Mutex<Option<(String, i64, Stats)>> = Mutex::new(None);
    let file = db.path().unwrap_or("").to_string();
    let mut cache = CACHE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    match &*cache {
        Some((path, at, stats)) if *path == file && !file.is_empty() && now - at < STATS_TTL_MS => stats.clone(),
        _ => {
            let stats = compute(db, now);
            *cache = Some((file, now, stats.clone()));
            stats
        }
    }
}

fn owner_name(db: &Connection) -> Option<String> {
    let row = db::first(
        db,
        "SELECT p.display_name FROM installation_owners io JOIN people p ON p.id = io.person_id ORDER BY io.is_default DESC LIMIT 1",
        [],
    )
    .ok()??;
    row[0].as_str().map(str::to_string)
}

// ── The banner.

fn escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&#39;")
}

fn compact(n: f64) -> String {
    let short = |v: f64| {
        let s = js::to_fixed(v, 1);
        s.strip_suffix(".0").map(str::to_string).unwrap_or(s)
    };
    let a = n.abs();
    if a >= 1e9 {
        format!("{}B", short(n / 1e9))
    } else if a >= 1e6 {
        format!("{}M", short(n / 1e6))
    } else if a >= 1e4 {
        format!("{}K", js::round(n / 1e3) as i64)
    } else if a >= 1e3 {
        format!("{}K", short(n / 1e3))
    } else {
        (js::round(n) as i64).to_string()
    }
}

/// The line and the area under it; `None` for a series with no shape.
fn spark(series: &[(String, f64)], w: f64, h: f64) -> Option<(String, String)> {
    let max = series.iter().map(|p| p.1).fold(f64::NEG_INFINITY, f64::max);
    if series.len() < 2 || max <= 0.0 {
        return None;
    }
    let dx = w / (series.len() - 1) as f64;
    let points: Vec<String> = series
        .iter()
        .enumerate()
        .map(|(i, p)| format!("{},{}", js::to_fixed(i as f64 * dx, 1), js::to_fixed(h - p.1 / max * h, 1)))
        .collect();
    let joined = points.join(" L");
    Some((format!("M{joined}"), format!("M0,{h} L{joined} L{w},{h} Z")))
}

struct Theme {
    bg: &'static str,
    card: &'static str,
    border: &'static str,
    text: &'static str,
    muted: &'static str,
    accent: &'static str,
    spark: &'static str,
    spark_fill: &'static str,
}

const DARK: Theme = Theme { bg: "#0d1117", card: "#161b22", border: "#30363d", text: "#e6edf3", muted: "#8b949e", accent: "#7c8cff", spark: "#7c8cff", spark_fill: "#7c8cff22" };
const LIGHT: Theme = Theme { bg: "#ffffff", card: "#f6f8fa", border: "#d0d7de", text: "#1f2328", muted: "#59636e", accent: "#4b56c4", spark: "#4b56c4", spark_fill: "#4b56c422" };

const W: u32 = 860;
const H: u32 = 200;
const PAD_X: u32 = 24;

fn banner(stats: &Stats, name: Option<String>, light: bool, subtitle: Option<String>) -> String {
    let t = if light { LIGHT } else { DARK };
    let name = escape(&js::slice_units(name.as_deref().unwrap_or("Topics"), 48));
    let subtitle = escape(&js::slice_units(subtitle.as_deref().unwrap_or("Coding agents, organised"), 64));
    let cells = [
        ("sessions", compact(stats.sessions_total), format!("{} open", compact(stats.sessions_open))),
        ("tasks done", compact(stats.tasks_done), format!("{} total", compact(stats.tasks_total))),
        ("tokens", compact(stats.tokens()), "cache included".to_string()),
        ("agent hours", compact(js::round(stats.agent_hours())), format!("{} active days", compact(stats.active_days as f64))),
        ("projects", compact(stats.projects), if stats.streak_days > 0 { format!("{}d streak", stats.streak_days) } else { "-".to_string() }),
    ];
    let cell_w = f64::from(W - PAD_X * 2) / cells.len() as f64;
    let boxes: String = cells
        .iter()
        .enumerate()
        .map(|(i, (label, value, hint))| {
            let x = js::to_fixed(f64::from(PAD_X) + i as f64 * cell_w + 2.0, 1);
            let (text, muted) = (t.text, t.muted);
            format!(
                "<text x=\"{x}\" y=\"112\" fill=\"{text}\" font-size=\"26\" font-weight=\"600\">{}</text>\
                 <text x=\"{x}\" y=\"130\" fill=\"{muted}\" font-size=\"11\" letter-spacing=\"0.6\">{}</text>\
                 <text x=\"{x}\" y=\"146\" fill=\"{muted}\" font-size=\"10\" opacity=\"0.75\">{}</text>",
                escape(value),
                escape(&label.to_uppercase()),
                escape(hint)
            )
        })
        .collect();
    let spark_svg = spark(&stats.last30, f64::from(W - PAD_X * 2), 30.0).map_or(String::new(), |(line, area)| {
        format!(
            "<g transform=\"translate({PAD_X},156)\">
      <path d=\"{area}\" fill=\"{}\"/>
      <path d=\"{line}\" fill=\"none\" stroke=\"{}\" stroke-width=\"1.6\" stroke-linejoin=\"round\" stroke-linecap=\"round\"/>
    </g>",
            t.spark_fill, t.spark
        )
    });
    let cost = if stats.measured_usd() > 0.0 {
        let plus = if stats.uncertain_rows > 0.0 { "+" } else { "" };
        format!("${}{plus} measured spend", js::to_fixed(stats.measured_usd(), 2))
    } else {
        "self-hosted".to_string()
    };
    let description = escape(&format!(
        "{} sessions, {} tasks done, {} tokens",
        compact(stats.sessions_total),
        compact(stats.tasks_done),
        compact(stats.tokens())
    ));
    let Theme { bg, card, border, text, muted, accent, .. } = t;
    let (right, inner_w, inner_h, foot) = (W - PAD_X, W - 1, H - 1, H - 12);
    let cost = escape(&cost);
    format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}" role="img" aria-labelledby="t d">
  <title id="t">{name} · Topics stats</title>
  <desc id="d">{description}</desc>
  <rect width="{W}" height="{H}" rx="12" fill="{bg}"/>
  <rect x="0.5" y="0.5" width="{inner_w}" height="{inner_h}" rx="12" fill="{card}" stroke="{border}"/>
  <g font-family="ui-sans-serif, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif">
    <text x="{PAD_X}" y="44" fill="{text}" font-size="20" font-weight="700">{name}</text>
    <text x="{PAD_X}" y="64" fill="{muted}" font-size="12">{subtitle}</text>
    <text x="{right}" y="44" fill="{accent}" font-size="12" font-weight="600" text-anchor="end">TOPICS</text>
    <text x="{right}" y="64" fill="{muted}" font-size="11" text-anchor="end">{cost}</text>
    <line x1="{PAD_X}" y1="78" x2="{right}" y2="78" stroke="{border}"/>
    {boxes}
    {spark_svg}
    <text x="{right}" y="{foot}" fill="{muted}" font-size="10" text-anchor="end" opacity="0.8">last 30 days</text>
  </g>
</svg>"##
    )
}

pub fn route(db: &Connection, env: &Env, req: &Request) -> Result<Option<Reply>> {
    if req.method != "GET" {
        return Ok(None);
    }
    Ok(match req.path {
        "/api/profile/owner" => Some(Reply::json(200, json!({ "name": owner_name(db) }))),
        "/api/profile/stats" => Some(Reply::json(200, json!({ "stats": cached(db, env.now_ms).to_json(), "name": owner_name(db) }))),
        "/api/profile/banner.svg" => {
            let light = js::param(req.query, "theme").as_deref() == Some("light");
            let name = js::param(req.query, "name").or_else(|| owner_name(db));
            let svg = banner(&cached(db, env.now_ms), name, light, js::param(req.query, "subtitle"));
            Some(Reply { status: 200, body: Body::Svg(svg), cache_control: Some("public, max-age=300") })
        }
        // `/api/profile/discord` reads the live presence service.
        _ => None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn days_and_short_numbers_read_as_in_javascript() {
        assert_eq!((day(0), day(1_798_761_599_999), day(-1)), ("1970-01-01".into(), "2026-12-31".into(), "1969-12-31".into()));
        let short: Vec<String> = [999.0, 1000.0, 1250.0, 12_500.0, 2_000_000.0, 3.1e9].into_iter().map(compact).collect();
        assert_eq!(short, ["999", "1K", "1.3K", "13K", "2M", "3.1B"]);
    }
}
