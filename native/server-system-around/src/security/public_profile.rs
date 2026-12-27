//! `routes/public-profile.ts`: the public profile page, served without auth
//! behind an opaque token.

use chrono::{DateTime, Datelike, Local};
use serde_json::Value;

use super::{js, ports::ProfileSource};

const PREFIX: &str = "/public/profile/";
const MONTHS: [&str; 12] = ["gennaio", "febbraio", "marzo", "aprile", "maggio", "giugno", "luglio", "agosto", "settembre", "ottobre", "novembre", "dicembre"];

/// Whether `asked` is the shared token, compared in constant time: the token is
/// the only thing between a stranger and the page.
pub fn is_shared_token(asked: &str, shared: &str) -> bool {
    asked.len() == shared.len() && asked.bytes().zip(shared.bytes()).fold(0u8, |diff, (a, b)| diff | (a ^ b)) == 0
}

/// `lib/escape-html.ts`.
fn escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&#39;")
}

/// `Math.round`.
fn round(n: f64) -> f64 {
    (n + 0.5).floor()
}

fn plain(n: f64) -> String {
    topics_server_core::js::number(n)
}

fn compact(n: f64) -> String {
    let a = n.abs();
    let short = |v: f64, unit: &str| {
        let text = js::to_fixed(v, 1);
        format!("{}{unit}", text.strip_suffix(".0").unwrap_or(&text))
    };
    if a >= 1e9 {
        short(n / 1e9, "B")
    } else if a >= 1e6 {
        short(n / 1e6, "M")
    } else if a >= 1e4 {
        format!("{}K", plain(round(n / 1e3)))
    } else if a >= 1e3 {
        short(n / 1e3, "K")
    } else {
        plain(round(n))
    }
}

fn sparkline(last30: &[f64]) -> String {
    let max = last30.iter().copied().fold(0.0, f64::max);
    if last30.len() < 2 || max <= 0.0 {
        return String::new();
    }
    let dx = 280.0 / (last30.len() - 1) as f64;
    let points = last30.iter().enumerate().map(|(i, t)| format!("{},{}", js::to_fixed(i as f64 * dx, 1), js::to_fixed(40.0 - (t / max) * 40.0, 1))).collect::<Vec<_>>().join(" L");
    let area = format!("M0,40 L{points} L280,40 Z");
    let line = format!("M{points}");
    format!("<svg viewBox=\"0 0 280 40\" preserveAspectRatio=\"none\" width=\"280\" height=\"40\" style=\"display:block;width:100%;height:40px\">\n    <path d=\"{area}\" fill=\"#7c8cff22\" />\n    <path d=\"{line}\" fill=\"none\" stroke=\"#7c8cff\" stroke-width=\"1.5\" vector-effect=\"non-scaling-stroke\" />\n  </svg>")
}

fn figure(value: &str, label: &str, note: &str) -> String {
    let note = if note.is_empty() { String::new() } else { format!("<div style=\"font-size:10px;color:#6e7681;margin-top:1px\">{}</div>", escape(note)) };
    format!(
        "\n  <div style=\"min-width:0\">\n    <div style=\"font-size:22px;font-weight:600;color:#e6edf3;font-variant-numeric:tabular-nums;letter-spacing:-0.02em\">{}</div>\n    <div style=\"font-size:10px;text-transform:uppercase;letter-spacing:0.08em;color:#8b949e;margin-top:2px\">{}</div>\n    {note}\n  </div>",
        escape(value),
        escape(label)
    )
}

/// `toLocaleDateString("it-IT", { year: "numeric", month: "long" })`, in local time.
fn month_and_year(first_seen: &str) -> Option<String> {
    if first_seen.is_empty() {
        return None;
    }
    let Some(ms) = js::date_parse(first_seen) else { return Some("Invalid Date".into()) };
    let local = DateTime::from_timestamp_millis(ms)?.with_timezone(&Local);
    Some(format!("{} {}", MONTHS[local.month0() as usize], local.year()))
}

const STYLE: &str = r#"*,::before,::after{box-sizing:border-box;margin:0;padding:0}
body{background:#0d1117;color:#e6edf3;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;min-height:100dvh;display:flex;align-items:flex-start;justify-content:center;padding:32px 16px}
.card{background:#161b22;border:1px solid #30363d;border-radius:12px;padding:28px 24px;width:100%;max-width:480px}
.header{margin-bottom:20px}
.title{font-size:22px;font-weight:700;color:#e6edf3;line-height:1.2}
.since{font-size:13px;color:#8b949e;margin-top:6px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(80px,1fr));gap:16px;margin-bottom:16px}
.divider{border:none;border-top:1px solid #30363d;margin:16px 0}
.spark{margin-bottom:4px}
.meta{font-size:11px;color:#8b949e}
.badge{display:inline-flex;align-items:center;gap:5px;background:#21262d;border:1px solid #30363d;border-radius:6px;padding:4px 10px;font-size:12px;color:#8b949e;text-decoration:none;margin-top:16px}
.badge svg{opacity:.7}"#;

const BADGE: &str = r#"<a class="badge" href="https://github.com/armonia/topics-app" target="_blank" rel="noopener noreferrer">
    <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/></svg>
    armonia/topics-app
  </a>"#;

/// The page from the settings, the statistics and the owner's name.
pub fn build_page(stats: &Value, settings: &Value, owner: Option<&str>) -> String {
    let num = |v: &Value| v.as_f64().unwrap_or(0.0);
    let name = owner.filter(|n| !n.is_empty()).map(escape);
    let activity = &stats["activity"];
    let since = month_and_year(activity["firstSeen"].as_str().unwrap_or(""));
    let last30: Vec<f64> = activity["last30"].as_array().map(|a| a.iter().map(|p| num(&p["tokens"])).collect()).unwrap_or_default();
    let spark = sparkline(&last30);
    let streak = num(&activity["streakDays"]);
    let title = name.as_ref().map_or("Profilo Topics".to_string(), |n| format!("{n} su Topics"));
    let of = name.as_ref().map_or(String::new(), |n| format!(" di {n}"));
    let heading = format!("<h1 class=\"title\">{}</h1>", name.as_deref().unwrap_or("Profilo Topics"));
    let since = since.map_or(String::new(), |s| format!("<p class=\"since\">Su Topics da {}</p>", escape(&s)));
    let streak_note = if streak > 0.0 { format!("{} giorni di fila", plain(streak)) } else { String::new() };
    let figures = [
        figure(&compact(num(&stats["sessions"]["total"])), "sessioni", &format!("{} aperte", compact(num(&stats["sessions"]["open"])))),
        figure(&compact(num(&stats["tasks"]["done"])), "task completati", &format!("di {}", compact(num(&stats["tasks"]["total"])))),
        figure(&compact(num(&stats["tokens"]["total"])), "token", "cache inclusa"),
        figure(&compact(round(num(&stats["agentHours"]))), "ore agente", &format!("{} giorni attivi", plain(num(&activity["activeDays"])))),
        figure(&compact(num(&stats["projects"])), "progetti", &streak_note),
    ]
    .join("\n    ");
    let spark = if spark.is_empty() { spark } else { format!("<div class=\"spark\">{spark}</div><p class=\"meta\">Attivita' negli ultimi 30 giorni</p>") };
    let usd = num(&stats["cost"]["measuredUsd"]);
    let cost = if settings["profilePublishCost"] == Value::Bool(true) && usd > 0.0 {
        let uncertain = num(&stats["cost"]["uncertainRows"]);
        let excluded = if uncertain > 0.0 { format!("<span style=\"font-size:11px;color:#6e7681\">{} righe escluse (pre-cache)</span>", plain(uncertain)) } else { String::new() };
        format!("\n  <hr class=\"divider\">\n  <div style=\"display:flex;align-items:baseline;justify-content:space-between;gap:12px;flex-wrap:wrap\">\n    <span style=\"font-size:13px;color:#8b949e\">Spesa misurata: <strong style=\"color:#e6edf3\">${}</strong></span>\n    {excluded}\n  </div>", js::to_fixed(usd, 2))
    } else {
        String::new()
    };
    format!(
        "<!DOCTYPE html>\n<html lang=\"it\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>{title}</title>\n<meta name=\"description\" content=\"Statistiche d'uso di Topics{of}\">\n<meta name=\"robots\" content=\"noindex\">\n<style>\n{STYLE}\n</style>\n</head>\n<body>\n<main class=\"card\">\n  <div class=\"header\">\n    {heading}\n    {since}\n  </div>\n\n  <div class=\"grid\">\n    {figures}\n  </div>\n\n  {spark}\n\n  {cost}\n\n  {BADGE}\n</main>\n</body>\n</html>"
    )
}

pub struct PageAnswer {
    pub status: u16,
    pub headers: Vec<(&'static str, &'static str)>,
    pub body: String,
}

/// `None` when the path or method is not this page's.
pub fn public_profile(source: &dyn ProfileSource, pathname: &str, method: &str) -> Option<PageAnswer> {
    let token = pathname.strip_prefix(PREFIX)?;
    if (method != "GET" && method != "HEAD") || token.is_empty() {
        return None;
    }
    let settings = source.app_settings();
    // Read at every request: a revocation holds at once.
    let text = "text/plain;charset=utf-8";
    if !settings["profileShareToken"].as_str().is_some_and(|shared| !shared.is_empty() && is_shared_token(token, shared)) {
        return Some(PageAnswer { status: 404, headers: vec![("Content-Type", text)], body: "Not Found".into() });
    }
    Some(match source.profile_stats() {
        Ok(stats) => PageAnswer {
            status: 200,
            headers: vec![("Content-Type", "text/html; charset=utf-8"), ("Cache-Control", "no-store"), ("X-Robots-Tag", "noindex")],
            body: if method == "HEAD" { String::new() } else { build_page(&stats, &settings, source.owner_name().as_deref()) },
        },
        Err(error) => {
            eprintln!("[PublicProfile] {error}");
            PageAnswer { status: 500, headers: vec![("Content-Type", text)], body: "Errore nel calcolo delle statistiche".into() }
        }
    })
}

#[cfg(test)]
mod token_tests {
    use super::is_shared_token;

    #[test]
    fn only_the_shared_token_matches() {
        assert!(is_shared_token("abc", "abc"));
        for asked in ["abd", "ab", "abcd", ""] {
            assert!(!is_shared_token(asked, "abc"), "{asked}");
        }
    }
}
