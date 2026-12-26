//! A view as one self-contained HTML document (`server/views/view-html.ts`).
//! Ranking, grouping, formatting and words come from the shared modules.

use serde_json::Value;

use super::js;
use super::ports::ViewsShared;

pub const VIEW_APP_URI: &str = "ui://topics/view";
pub const MCP_APP_MIME: &str = "text/html;profile=mcp-app";
pub const VIEW_META_KEY: &str = "topics/view";

pub fn view_resource_uri(id: &str) -> String {
    format!("{VIEW_APP_URI}/{id}")
}

const CSS: &str = include_str!("view.css");
const BRIDGE: &str = include_str!("view-bridge.js");

struct Draw<'a> {
    shared: &'a dyn ViewsShared,
    language: &'a str,
    /// What an image `src` becomes; `None` drops the image.
    image_url: &'a dyn Fn(&str) -> Option<String>,
}

/// A field as a template string would print it.
fn field(v: &Value, key: &str) -> String {
    v.get(key).map(js::string).unwrap_or_else(|| "undefined".into())
}

/// A field the source tests for truthiness before using it.
fn some<'a>(v: &'a Value, key: &str) -> Option<&'a Value> {
    v.get(key).filter(|v| js::truthy(v))
}

fn list<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    v.get(key).and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
}

impl Draw<'_> {
    fn esc(&self, s: &str) -> String {
        self.shared.escape_html(s)
    }

    fn t(&self, key: &str) -> String {
        self.shared.word(self.language, key).unwrap_or_else(|| key.to_string())
    }

    fn link(&self, url: &str, label: &str, class: &str) -> String {
        format!(
            "<a class=\"{class}\" href=\"{}\" target=\"_blank\" rel=\"noopener noreferrer\">{} <span aria-hidden=\"true\">↗</span></a>",
            self.esc(url),
            self.esc(label)
        )
    }

    fn link_of(&self, link: &Value, class: &str) -> String {
        let label = link.get("label").filter(|l| !l.is_null()).map(js::string).unwrap_or_else(|| self.t("views.openLink"));
        self.link(&field(link, "url"), &label, class)
    }

    fn header(&self, spec: &Value) -> String {
        let sub = some(spec, "subtitle").map(|s| format!("<p class=\"sub\">{}</p>", self.esc(&js::string(s)))).unwrap_or_default();
        let verdict = some(spec, "verdict")
            .map(|v| format!("<p class=\"verdict\"><strong>{}:</strong> {}</p>", self.esc(&self.t("views.verdict")), self.esc(&js::string(v))))
            .unwrap_or_default();
        format!("<header><h1>{}</h1>{sub}</header>{verdict}", self.esc(&field(spec, "title")))
    }

    fn compare(&self, spec: &Value) -> String {
        let options = spec.get("options").cloned().unwrap_or(Value::Array(Vec::new()));
        let ranks = self.shared.rank_metrics(&options);
        let order = self.shared.metric_labels_in_order(&options);
        let mut cards = String::new();
        for (i, opt) in options.as_array().into_iter().flatten().enumerate() {
            let cover = list(opt, "images").first();
            let img = cover.and_then(|c| (self.image_url)(&field(c, "src"))).filter(|s| !s.is_empty());
            let mut metrics = String::new();
            for label in &order {
                let metric = list(opt, "metrics").iter().find(|m| m.get("label").and_then(Value::as_str) == Some(label));
                let rank = ranks.get(i).and_then(|r| r.get(label)).and_then(Value::as_str).filter(|r| !r.is_empty());
                let value = match metric {
                    Some(m) => {
                        let unit = some(m, "unit").map(|u| format!(" <small>{}</small>", self.esc(&js::string(u)))).unwrap_or_default();
                        format!("{}{unit}", self.esc(&field(m, "value")))
                    }
                    None => format!("<span class=\"muted\">{}</span>", self.esc(&self.t("views.metric.missing"))),
                };
                let sr = rank
                    .map(|r| {
                        let key = if r == "best" { "views.metric.best" } else { "views.metric.worst" };
                        format!("<span class=\"sr\">, {}</span>", self.esc(&self.t(key)))
                    })
                    .unwrap_or_default();
                let class = rank.map(|r| format!(" {r}")).unwrap_or_default();
                metrics.push_str(&format!("<div class=\"m{class}\"><dt>{}</dt><dd>{value}{sr}</dd></div>", self.esc(label)));
            }
            let mut points = String::new();
            for (key, class, word) in [("pros", "pro", "views.pro"), ("cons", "con", "views.con")] {
                for p in list(opt, key) {
                    points.push_str(&format!("<li class=\"{class}\"><span class=\"sr\">{}: </span>{}</li>", self.esc(&self.t(word)), self.esc(&js::string(p))));
                }
            }
            let recommended = some(opt, "recommended").is_some();
            cards.push_str(&format!("<article class=\"card{}\">", if recommended { " rec" } else { "" }));
            if let Some(img) = img {
                let alt = cover.and_then(|c| c.get("caption")).filter(|c| !c.is_null()).map(js::string).unwrap_or_else(|| field(opt, "title"));
                cards.push_str(&format!("<img src=\"{}\" alt=\"{}\" loading=\"lazy\">", self.esc(&img), self.esc(&alt)));
            }
            cards.push_str("<div class=\"pad\">");
            if recommended {
                cards.push_str(&format!("<span class=\"badge\">{}</span>", self.esc(&self.t("views.recommended"))));
            }
            let price = some(opt, "price");
            let price_html = price
                .map(|p| {
                    let null = Value::Null;
                    let text = self.shared.format_price(p.get("amount").unwrap_or(&null), p.get("currency").unwrap_or(&null), self.language);
                    format!("<span class=\"price\">{}</span>", self.esc(&text))
                })
                .unwrap_or_default();
            cards.push_str(&format!("<div class=\"row\"><h2>{}</h2>{price_html}</div>", self.esc(&field(opt, "title"))));
            if let Some(note) = price.and_then(|p| some(p, "note")) {
                cards.push_str(&format!("<p class=\"note r\">{}</p>", self.esc(&js::string(note))));
            }
            if let Some(sub) = some(opt, "subtitle") {
                cards.push_str(&format!("<p class=\"sub\">{}</p>", self.esc(&js::string(sub))));
            }
            if !metrics.is_empty() {
                cards.push_str(&format!("<dl class=\"metrics\">{metrics}</dl>"));
            }
            if !points.is_empty() {
                cards.push_str(&format!("<ul class=\"points\">{points}</ul>"));
            }
            if let Some(link) = some(opt, "link") {
                cards.push_str(&self.link_of(link, "btn"));
            }
            cards.push_str("</div></article>");
        }
        format!("<div class=\"cards\">{cards}</div>")
    }

    fn table(&self, spec: &Value) -> String {
        let ranks = self.shared.rank_columns(spec);
        let columns = list(spec, "columns");
        let end = |c: Option<&Value>| if c.and_then(|c| c.get("align")).and_then(Value::as_str) == Some("end") { " class=\"num\"" } else { "" };
        let head: String = columns.iter().map(|c| format!("<th scope=\"col\"{}>{}</th>", end(Some(c)), self.esc(&field(c, "label")))).collect();
        let mut rows = String::new();
        for (i, row) in list(spec, "rows").iter().enumerate() {
            let recommended = some(row, "recommended").is_some();
            let mut cells = String::new();
            for (j, value) in list(row, "cells").iter().enumerate() {
                // The spec is validated upstream: a cell without a column does not happen.
                let column = columns.get(j);
                let null = Value::Null;
                let text = self.shared.cell_text(value, column.unwrap_or(&null), self.language);
                let best = ranks.get(i).and_then(|r| r.get(j)).and_then(Value::as_str) == Some("best");
                let inner = match text {
                    None => format!("<span class=\"muted\">{}</span>", self.esc(&self.t("views.metric.missing"))),
                    Some(text) => {
                        let sr = if best { format!("<span class=\"sr\">, {}</span>", self.esc(&self.t("views.metric.best"))) } else { String::new() };
                        format!("<span{}>{}{sr}</span>", if best { " class=\"best\"" } else { "" }, self.esc(&text))
                    }
                };
                let mut extra = String::new();
                let mut tail = String::new();
                if j == 0 {
                    if recommended {
                        extra = format!("<span class=\"badge\">{}</span> ", self.esc(&self.t("views.recommended")));
                    }
                    if let Some(note) = some(row, "note") {
                        tail.push_str(&format!("<small class=\"note\">{}</small>", self.esc(&js::string(note))));
                    }
                    if let Some(link) = some(row, "link") {
                        tail.push_str(&format!("<div>{}</div>", self.link_of(link, "lnk")));
                    }
                }
                let (tag, close) = if j == 0 { ("th scope=\"row\"", "th") } else { ("td", "td") };
                cells.push_str(&format!("<{tag}{}>{extra}{inner}{tail}</{close}>", end(column)));
            }
            rows.push_str(&format!("<tr{}>{cells}</tr>", if recommended { " class=\"rec\"" } else { "" }));
        }
        let title = self.esc(&field(spec, "title"));
        let footnote = some(spec, "footnote").map(|f| format!("<p class=\"note\">{}</p>", self.esc(&js::string(f)))).unwrap_or_default();
        format!("<div class=\"scroll\" tabindex=\"0\" role=\"region\" aria-label=\"{title}\"><table><caption class=\"sr\">{title}</caption><thead><tr>{head}</tr></thead><tbody>{rows}</tbody></table></div>{footnote}")
    }

    fn step_facts(&self, step: &Value) -> Vec<String> {
        let mut out = Vec::new();
        if let Some(d) = some(step, "duration") {
            out.push(js::string(d));
        }
        if let Some(p) = some(step, "price") {
            out.push(self.shared.format_price_note(p, self.language));
        }
        out
    }

    fn timeline(&self, spec: &Value) -> String {
        let null = Value::Null;
        let mut out = String::new();
        for group in self.shared.group_steps_by_day(spec.get("steps").unwrap_or(&null)) {
            let mut steps = String::new();
            for s in list(&group, "steps") {
                let facts = self.step_facts(s);
                let mut alts = String::new();
                for a in list(s, "alternatives") {
                    let mut meta = self.step_facts(a);
                    if let Some(d) = some(a, "detail") {
                        meta.push(js::string(d));
                    }
                    let meta = if meta.is_empty() { String::new() } else { format!(" · {}", self.esc(&meta.join(" · "))) };
                    alts.push_str(&format!(
                        "<li><span class=\"muted\">{}</span> <strong>{}</strong>{meta}</li>",
                        self.esc(&self.t("views.timeline.or")),
                        self.esc(&field(a, "title"))
                    ));
                }
                let deadline = some(s, "deadline").is_some();
                let kind = if deadline {
                    self.t("views.timeline.deadline")
                } else {
                    let mode = s.get("mode").filter(|m| !m.is_null()).map(js::string).unwrap_or_else(|| "other".into());
                    self.t(&format!("views.mode.{mode}"))
                };
                let time = s.get("time").filter(|t| !t.is_null()).map(js::string).unwrap_or_default();
                steps.push_str(&format!("<li class=\"step{}\"><time>{}</time><div>", if deadline { " deadline" } else { "" }, self.esc(&time)));
                steps.push_str(&format!("<p class=\"what\"><span class=\"kind\">{}</span> {}</p>", self.esc(&kind), self.esc(&field(s, "title"))));
                if !facts.is_empty() {
                    steps.push_str(&format!("<p class=\"facts\">{}</p>", self.esc(&facts.join(" · "))));
                }
                if let Some(d) = some(s, "detail") {
                    steps.push_str(&format!("<p>{}</p>", self.esc(&js::string(d))));
                }
                if !alts.is_empty() {
                    steps.push_str(&format!("<ul class=\"alts\">{alts}</ul>"));
                }
                if let Some(link) = some(s, "link") {
                    steps.push_str(&self.link_of(link, "lnk"));
                }
                steps.push_str("</div></li>");
            }
            let day = some(&group, "day").map(|d| format!("<h2>{}</h2>", self.esc(&js::string(d)))).unwrap_or_default();
            out.push_str(&format!("<section class=\"day\">{day}<ol class=\"steps\">{steps}</ol></section>"));
        }
        out
    }
}

/// The view's markup, without the document around it. `language` is "it" or "en".
pub fn render_view_fragment(
    spec: &Value,
    language: &str,
    image_url: &dyn Fn(&str) -> Option<String>,
    page_url: Option<&str>,
    shared: &dyn ViewsShared,
) -> String {
    let d = Draw { shared, language, image_url };
    let view = field(spec, "view");
    let body = match view.as_str() {
        "compare" => d.compare(spec),
        "table" => d.table(spec),
        _ => d.timeline(spec),
    };
    let foot = page_url
        .filter(|u| !u.is_empty())
        .map(|u| format!("<footer>{}</footer>", d.link(u, &d.t("views.page.openInTopics"), "lnk")))
        .unwrap_or_default();
    format!("<div class=\"view\" data-view=\"{view}\">{}{body}{foot}</div>", d.header(spec))
}

pub fn document_of(title: &str, language: &str, inner: &str, shared: &dyn ViewsShared) -> String {
    format!(
        "<!doctype html><html lang=\"{language}\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>{}</title><style>{CSS}</style></head><body><main id=\"view\">{inner}</main><script>{BRIDGE}</script></body></html>",
        shared.escape_html(title)
    )
}

/// The generic app: empty until the tool result brings a view.
pub fn render_view_app_shell(language: &str, shared: &dyn ViewsShared) -> String {
    document_of("Topics", language, "", shared).replacen("<main id=\"view\">", "<main id=\"view\" aria-busy=\"true\">", 1)
}
