//! A view as one self-contained document for MCP Apps hosts
//! (`server/views/view-html.ts`). Every value is escaped: the spec came from a
//! model, and a title is text, never markup.

use serde_json::Value;
use url::Url;

use super::{format, NotOurs};

/// Turns the path of a photo of this computer into the address the document
/// carries (a `data:` address), or `None` to leave the photo out.
pub type LocalImage<'a> = dyn FnMut(&str) -> Option<String> + 'a;
use crate::js;

#[derive(Clone, Copy, PartialEq)]
pub enum Language {
    It,
    En,
}

impl Language {
    pub fn of(query: Option<&str>) -> Self {
        if query == Some("en") { Language::En } else { Language::It }
    }

    fn code(self) -> &'static str {
        match self {
            Language::It => "it",
            Language::En => "en",
        }
    }

    /// The words of `shared/i18n-views-*.ts` a document uses.
    fn word(self, key: &str) -> &'static str {
        let (it, en) = match key {
            "recommended" => ("Consigliata", "Recommended"),
            "verdict" => ("Verdetto", "Verdict"),
            "openLink" => ("Apri", "Open"),
            "pro" => ("A favore", "In favour"),
            "con" => ("Contro", "Against"),
            "best" => ("il migliore", "the best"),
            "worst" => ("il peggiore", "the worst"),
            "missing" => ("n/d", "n/a"),
            "or" => ("Oppure", "Or"),
            "deadline" => ("Scadenza", "Deadline"),
            "walk" => ("A piedi", "On foot"),
            "bus" => ("Bus", "Bus"),
            "train" => ("Treno", "Train"),
            "metro" => ("Metro", "Metro"),
            "plane" => ("Volo", "Flight"),
            "taxi" => ("Taxi", "Taxi"),
            "car" => ("Auto", "Car"),
            "boat" => ("Traghetto", "Ferry"),
            "wait" => ("Attesa", "Wait"),
            "stay" => ("Soggiorno", "Stay"),
            "openInTopics" => ("Apri in Topics", "Open in Topics"),
            _ => ("Tappa", "Step"),
        };
        if self == Language::It { it } else { en }
    }
}

fn escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&#39;")
}

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn items<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value.get(key).and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
}

fn flag(value: &Value, key: &str) -> bool {
    value.get(key) == Some(&Value::Bool(true))
}

fn link(value: &Value, class: &str, language: Language) -> String {
    let Some(link) = value.get("link") else { return String::new() };
    let url = link["url"].as_str().unwrap_or("");
    let label = link["label"].as_str().unwrap_or_else(|| language.word("openLink"));
    anchor(url, label, class)
}

fn anchor(url: &str, label: &str, class: &str) -> String {
    format!(r#"<a class="{class}" href="{}" target="_blank" rel="noopener noreferrer">{} <span aria-hidden="true">↗</span></a>"#, escape(url), escape(label))
}

fn amount(price: &Value, language: Language) -> Result<String, NotOurs> {
    Ok(format::price(price["amount"].as_f64().ok_or(NotOurs)?, price["currency"].as_str().ok_or(NotOurs)?, language))
}

fn header(spec: &Value, language: Language) -> String {
    let subtitle = text(spec, "subtitle").map(|s| format!(r#"<p class="sub">{}</p>"#, escape(s))).unwrap_or_default();
    let verdict = text(spec, "verdict")
        .map(|v| format!(r#"<p class="verdict"><strong>{}:</strong> {}</p>"#, language.word("verdict"), escape(v)))
        .unwrap_or_default();
    format!("<header><h1>{}</h1>{subtitle}</header>{verdict}", escape(spec["title"].as_str().unwrap_or("")))
}

/// `best`, `worst` or nothing, for numbers that differ and a direction that wins.
fn rank(value: f64, all: &[f64], lower_wins: bool) -> Option<&'static str> {
    if all.len() < 2 {
        return None;
    }
    let min = all.iter().copied().fold(f64::INFINITY, f64::min);
    let max = all.iter().copied().fold(f64::NEG_INFINITY, f64::max);
    if min == max {
        return None;
    }
    let (best, worst) = if lower_wins { (min, max) } else { (max, min) };
    if value == best { Some("best") } else if value == worst { Some("worst") } else { None }
}

fn metric<'a>(option: &'a Value, label: &str) -> Option<&'a Value> {
    items(option, "metrics").iter().find(|m| m["label"] == label)
}

fn metric_rank(options: &[Value], option: &Value, label: &str) -> Option<&'static str> {
    if !options.iter().flat_map(|o| items(o, "metrics")).any(|m| m["label"] == label && m.get("better").is_some()) {
        return None;
    }
    let found: Vec<(f64, Option<&str>)> = options.iter().filter_map(|o| metric(o, label)).filter_map(|m| Some((m["value"].as_f64()?, m["better"].as_str()))).collect();
    let lower = found.iter().find_map(|f| f.1).unwrap_or("lower") == "lower";
    let all: Vec<f64> = found.iter().map(|f| f.0).collect();
    rank(metric(option, label)?["value"].as_f64()?, &all, lower)
}

/// The cover of an option and, for a photo of the web, the origin it comes from.
/// `None` as the address drops the image.
fn cover(src: &str) -> Result<Option<String>, NotOurs> {
    let start = |prefix: &str| src.get(..prefix.len()).is_some_and(|p| p.eq_ignore_ascii_case(prefix));
    if !start("http://") && !start("https://") {
        // A file of this computer: the allow list that lets it in is Bun's.
        return Err(NotOurs);
    }
    Ok(Url::parse(src).ok().map(|u| u.origin().ascii_serialization()))
}

fn compare_body(spec: &Value, language: Language, domains: &mut Vec<String>, mut local: Option<&mut LocalImage<'_>>) -> Result<String, NotOurs> {
    let options = items(spec, "options");
    let mut order: Vec<&str> = Vec::new();
    for label in options.iter().flat_map(|o| items(o, "metrics")).filter_map(|m| m["label"].as_str()) {
        if !order.contains(&label) {
            order.push(label);
        }
    }
    let mut cards = String::new();
    for opt in options {
        let title = opt["title"].as_str().unwrap_or("");
        let first = items(opt, "images").first();
        let mut image = String::new();
        if let Some(src) = first.and_then(|c| c["src"].as_str()) {
            let web = ["http://", "https://"].iter().any(|p| src.get(..p.len()).is_some_and(|h| h.eq_ignore_ascii_case(p)));
            let address = match local.as_deref_mut() {
                Some(local) if !web => local(src),
                _ => match cover(src)? {
                    Some(origin) => {
                        if !domains.contains(&origin) {
                            domains.push(origin);
                        }
                        Some(src.to_string())
                    }
                    None => None,
                },
            };
            if let Some(address) = address {
                let alt = first.and_then(|c| c["caption"].as_str()).unwrap_or(title);
                image = format!(r#"<img src="{}" alt="{}" loading="lazy">"#, escape(&address), escape(alt));
            }
        }
        let mut metrics = String::new();
        for label in &order {
            let found = metric(opt, label);
            let rank = metric_rank(options, opt, label);
            let value = match found {
                Some(m) => {
                    let value = match &m["value"] {
                        Value::Number(n) => js::number(n.as_f64().ok_or(NotOurs)?),
                        v => v.as_str().unwrap_or("").to_string(),
                    };
                    let unit = text(m, "unit").map(|u| format!(" <small>{}</small>", escape(u))).unwrap_or_default();
                    format!("{}{unit}", escape(&value))
                }
                None => format!(r#"<span class="muted">{}</span>"#, language.word("missing")),
            };
            let spoken = rank.map(|r| format!(r#"<span class="sr">, {}</span>"#, language.word(r))).unwrap_or_default();
            let class = rank.map(|r| format!(" {r}")).unwrap_or_default();
            metrics.push_str(&format!(r#"<div class="m{class}"><dt>{}</dt><dd>{value}{spoken}</dd></div>"#, escape(label)));
        }
        let mut points = String::new();
        for (key, class) in [("pros", "pro"), ("cons", "con")] {
            for point in items(opt, key).iter().filter_map(Value::as_str) {
                points.push_str(&format!(r#"<li class="{class}"><span class="sr">{}: </span>{}</li>"#, language.word(class), escape(point)));
            }
        }
        let recommended = flag(opt, "recommended");
        cards.push_str(&format!(r#"<article class="card{}">{image}<div class="pad">"#, if recommended { " rec" } else { "" }));
        if recommended {
            cards.push_str(&format!(r#"<span class="badge">{}</span>"#, language.word("recommended")));
        }
        let price = opt.get("price");
        let figure = price.map(|p| amount(p, language)).transpose()?.map(|f| format!(r#"<span class="price">{}</span>"#, escape(&f))).unwrap_or_default();
        cards.push_str(&format!(r#"<div class="row"><h2>{}</h2>{figure}</div>"#, escape(title)));
        if let Some(note) = price.and_then(|p| text(p, "note")) {
            cards.push_str(&format!(r#"<p class="note r">{}</p>"#, escape(note)));
        }
        if let Some(subtitle) = text(opt, "subtitle") {
            cards.push_str(&format!(r#"<p class="sub">{}</p>"#, escape(subtitle)));
        }
        if !metrics.is_empty() {
            cards.push_str(&format!(r#"<dl class="metrics">{metrics}</dl>"#));
        }
        if !points.is_empty() {
            cards.push_str(&format!(r#"<ul class="points">{points}</ul>"#));
        }
        cards.push_str(&link(opt, "btn", language));
        cards.push_str("</div></article>");
    }
    Ok(format!(r#"<div class="cards">{cards}</div>"#))
}

fn cell(value: &Value, column: &Value, language: Language) -> Result<Option<String>, NotOurs> {
    let unit = text(column, "unit");
    let format_of = column["format"].as_str();
    Ok(match value {
        Value::Null => None,
        Value::Number(n) => {
            let n = n.as_f64().ok_or(NotOurs)?;
            Some(match format_of {
                Some("duration") => format::minutes(n),
                Some("price") => format::price(n, column["unit"].as_str().unwrap_or("EUR"), language),
                _ => {
                    let figure = format::number(n, language);
                    unit.map_or(figure.clone(), |u| format!("{figure} {u}"))
                }
            })
        }
        other => {
            let written = other.as_str().unwrap_or("");
            Some(match unit.filter(|_| format_of != Some("price")) {
                Some(u) => format!("{written} {u}"),
                None => written.to_string(),
            })
        }
    })
}

fn table_body(spec: &Value, language: Language) -> Result<String, NotOurs> {
    let columns = items(spec, "columns");
    let all = items(spec, "rows");
    let end = |c: &Value| if c["align"] == "end" { r#" class="num""# } else { "" };
    let head: String = columns.iter().map(|c| format!(r#"<th scope="col"{}>{}</th>"#, end(c), escape(c["label"].as_str().unwrap_or("")))).collect();
    let mut rows = String::new();
    for row in all {
        let recommended = flag(row, "recommended");
        let mut cells = String::new();
        for (j, v) in items(row, "cells").iter().enumerate() {
            // Bun fails on a cell without its column.
            let column = columns.get(j).ok_or(NotOurs)?;
            let best = column.get("better").is_some()
                && v.as_f64().is_some_and(|v| {
                    let numbers: Vec<f64> = all.iter().filter_map(|r| r["cells"][j].as_f64()).collect();
                    rank(v, &numbers, column["better"] == "lower") == Some("best")
                });
            let inner = match cell(v, column, language)? {
                None => format!(r#"<span class="muted">{}</span>"#, language.word("missing")),
                Some(written) if best => format!(r#"<span class="best">{}<span class="sr">, {}</span></span>"#, escape(&written), language.word("best")),
                Some(written) => format!("<span>{}</span>", escape(&written)),
            };
            let (mut extra, mut tail) = (String::new(), String::new());
            if j == 0 {
                if recommended {
                    extra = format!(r#"<span class="badge">{}</span> "#, language.word("recommended"));
                }
                if let Some(note) = text(row, "note") {
                    tail = format!(r#"<small class="note">{}</small>"#, escape(note));
                }
                if row.get("link").is_some() {
                    tail.push_str(&format!("<div>{}</div>", link(row, "lnk", language)));
                }
            }
            let (open, close) = if j == 0 { (r#"th scope="row""#, "th") } else { ("td", "td") };
            cells.push_str(&format!("<{open}{}>{extra}{inner}{tail}</{close}>", end(column)));
        }
        rows.push_str(&format!("<tr{}>{cells}</tr>", if recommended { r#" class="rec""# } else { "" }));
    }
    let title = escape(spec["title"].as_str().unwrap_or(""));
    let footnote = text(spec, "footnote").map(|f| format!(r#"<p class="note">{}</p>"#, escape(f))).unwrap_or_default();
    Ok(format!(
        r#"<div class="scroll" tabindex="0" role="region" aria-label="{title}"><table><caption class="sr">{title}</caption><thead><tr>{head}</tr></thead><tbody>{rows}</tbody></table></div>{footnote}"#
    ))
}

fn facts(step: &Value, language: Language) -> Result<Vec<String>, NotOurs> {
    let mut out: Vec<String> = text(step, "duration").map(str::to_string).into_iter().collect();
    if let Some(price) = step.get("price") {
        let figure = amount(price, language)?;
        out.push(text(price, "note").map_or(figure.clone(), |note| format!("{figure} {note}")));
    }
    Ok(out)
}

fn timeline_body(spec: &Value, language: Language) -> Result<String, NotOurs> {
    // Steps in a row with one day share a heading; a step with no day joins the group before it.
    let mut groups: Vec<(Option<&str>, Vec<&Value>)> = Vec::new();
    for step in items(spec, "steps") {
        let day = text(step, "day");
        match groups.last_mut() {
            Some(last) if day.is_none() || day == last.0 => last.1.push(step),
            _ => groups.push((day, vec![step])),
        }
    }
    let mut out = String::new();
    for (day, steps) in groups {
        let mut drawn = String::new();
        for s in steps {
            let facts_of = facts(s, language)?;
            let mut alternatives = String::new();
            for a in items(s, "alternatives") {
                let mut meta = facts(a, language)?;
                meta.extend(text(a, "detail").map(str::to_string));
                let tail = if meta.is_empty() { String::new() } else { format!(" · {}", escape(&meta.join(" · "))) };
                alternatives.push_str(&format!(
                    r#"<li><span class="muted">{}</span> <strong>{}</strong>{tail}</li>"#,
                    language.word("or"),
                    escape(a["title"].as_str().unwrap_or(""))
                ));
            }
            let deadline = flag(s, "deadline");
            let kind = language.word(if deadline { "deadline" } else { s["mode"].as_str().unwrap_or("other") });
            drawn.push_str(&format!(
                r#"<li class="step{}"><time>{}</time><div><p class="what"><span class="kind">{kind}</span> {}</p>"#,
                if deadline { " deadline" } else { "" },
                escape(s["time"].as_str().unwrap_or("")),
                escape(s["title"].as_str().unwrap_or(""))
            ));
            if !facts_of.is_empty() {
                drawn.push_str(&format!(r#"<p class="facts">{}</p>"#, escape(&facts_of.join(" · "))));
            }
            if let Some(detail) = text(s, "detail") {
                drawn.push_str(&format!("<p>{}</p>", escape(detail)));
            }
            if !alternatives.is_empty() {
                drawn.push_str(&format!(r#"<ul class="alts">{alternatives}</ul>"#));
            }
            drawn.push_str(&link(s, "lnk", language));
            drawn.push_str("</div></li>");
        }
        let heading = day.map(|d| format!("<h2>{}</h2>", escape(d))).unwrap_or_default();
        out.push_str(&format!(r#"<section class="day">{heading}<ol class="steps">{drawn}</ol></section>"#));
    }
    Ok(out)
}

/// The view's markup and the origins of its photos.
pub fn fragment(spec: &Value, language: Language, page_url: &str, local: Option<&mut LocalImage<'_>>) -> Result<(String, Vec<String>), NotOurs> {
    let mut domains = Vec::new();
    let kind = spec["view"].as_str().unwrap_or("");
    let body = match kind {
        "compare" => compare_body(spec, language, &mut domains, local)?,
        "table" => table_body(spec, language)?,
        _ => timeline_body(spec, language)?,
    };
    let foot = format!("<footer>{}</footer>", anchor(page_url, language.word("openInTopics"), "lnk"));
    Ok((format!(r#"<div class="view" data-view="{kind}">{}{body}{foot}</div>"#, header(spec, language)), domains))
}

const CSS: &str = include_str!("view.css");
const BRIDGE: &str = include_str!("bridge.js");

pub fn document(title: &str, language: Language, inner: &str) -> String {
    format!(
        r#"<!doctype html><html lang="{}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>{}</title><style>{CSS}</style></head><body><main id="view">{inner}</main><script>{BRIDGE}</script></body></html>"#,
        language.code(),
        escape(title)
    )
}
