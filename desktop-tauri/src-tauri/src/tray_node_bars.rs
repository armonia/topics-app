//! One slice of a bar per node in the menu-bar strip (card 8325d6be). The bar has a fixed total
//! width, so the strip never jumps when a node comes or goes: each of the N nodes takes
//! `BARS_W / N`, and fills from the left with its load measured right now (1-minute load average
//! over the cores). A node that does not answer is a grey slice. Pure drawing and parsing: no
//! network here, the poller hands the service's answer in.

use crate::tray_quota::{status_color, Canvas, HEIGHT_PT, SCALE, WHITE};
use serde::Deserialize;

/// Total width of the bar, whatever the number of nodes.
pub const BARS_W: f32 = 40.0;
const BAR_H: f32 = 6.0;
const INSET: f32 = 0.5;
const RADIUS: f32 = 2.0;
/// Fill ratios where the colour changes: the same three tones as the Mac dial.
const WARN_AT: f32 = 0.7;
const CRIT_AT: f32 = 0.9;

#[derive(Debug, Clone, PartialEq, Default)]
pub struct NodeBar {
    pub name: String,
    /// 1-minute load average divided by the cores; `None` when the node did not answer.
    pub load: Option<f32>,
    pub load1: Option<f32>,
    pub cores: Option<u32>,
    /// Agents at work on the node.
    pub working: u32,
    /// Why it is grey, in three words.
    pub reason: String,
}

#[derive(Deserialize)]
struct RawOverview {
    #[serde(default)]
    machines: Vec<RawRow>,
}
#[derive(Deserialize)]
struct RawRow {
    #[serde(default)]
    name: String,
    #[serde(default)]
    local: bool,
    #[serde(default)]
    state: String,
    #[serde(default)]
    reason: Option<String>,
    #[serde(default)]
    metrics: Option<RawMetrics>,
    #[serde(default)]
    agents: Option<RawAgents>,
}
#[derive(Deserialize)]
struct RawMetrics {
    #[serde(default)]
    cores: Option<f32>,
    #[serde(default)]
    load1: Option<f32>,
}
#[derive(Deserialize)]
struct RawAgents {
    #[serde(default)]
    working: u32,
}

/// The words under a grey slice.
fn reason_words(reason: &str) -> &'static str {
    match reason {
        "unreachable" => "non risponde", // allow-italian: UI wording
        "empty" => "nessuna lettura", // allow-italian: UI wording
        r if r.starts_with("http_") => "risposta in errore", // allow-italian: UI wording
        _ => "non risponde", // allow-italian: UI wording
    }
}

/// `/api/machines/overview`: the machines that exist for real, other than this one. A machine the
/// provider says is off, one never paired and a plain cloud account have no slice.
pub fn parse_nodes(body: &str) -> Vec<NodeBar> {
    let Ok(o) = serde_json::from_str::<RawOverview>(body) else { return Vec::new() };
    o.machines
        .into_iter()
        .filter(|r| !r.local && matches!(r.state.as_str(), "live" | "unreachable") && !matches!(r.reason.as_deref(), Some("not_paired" | "not_a_node")))
        .map(|r| {
            let working = r.agents.map_or(0, |a| a.working);
            let m = r.metrics.as_ref();
            let (load1, cores) = (m.and_then(|m| m.load1), m.and_then(|m| m.cores).filter(|c| *c >= 1.0));
            let load = match (r.state.as_str(), load1, cores) {
                ("live", Some(l), Some(c)) if l >= 0.0 => Some(l / c),
                _ => None,
            };
            // a live node with no load reading (Windows has no load average) is grey too
            let reason = if load.is_some() { String::new() } else if r.state == "live" { "nessuna lettura".into() } else { reason_words(r.reason.as_deref().unwrap_or("")).into() }; // allow-italian: UI wording
            NodeBar { name: r.name, load, load1, cores: cores.map(|c| c as u32), working, reason }
        })
        .collect()
}

/// Left edge and width of every slice, bar-relative: N equal portions that tile `BARS_W`.
pub fn slots(n: usize) -> Vec<(f32, f32)> {
    (0..n).map(|i| (BARS_W / n as f32 * i as f32, BARS_W / n as f32)).collect()
}

/// Room the bar takes in the strip (zero without nodes), gap included.
pub fn width(nodes: &[NodeBar], gap: f32) -> f32 {
    if nodes.is_empty() { 0.0 } else { BARS_W + gap }
}

fn tone(ratio: f32) -> [u8; 3] {
    status_color(if ratio >= CRIT_AT { "critical" } else if ratio >= WARN_AT { "warning" } else { "ok" }).0
}

/// Coverage of a rounded rectangle at pt point (x, y), top origin.
fn cover(x: f32, y: f32, r: (f32, f32, f32, f32)) -> f32 {
    let (x0, y0, x1, y1) = r;
    let (cx, cy) = ((x0 + x1) / 2.0, (y0 + y1) / 2.0);
    let (hx, hy) = ((x1 - x0) / 2.0 - RADIUS, (y1 - y0) / 2.0 - RADIUS);
    let (dx, dy) = ((x - cx).abs() - hx, (y - cy).abs() - hy);
    let d = dx.max(0.0).hypot(dy.max(0.0)) + dx.max(dy).min(0.0) - RADIUS;
    (0.5 - d * SCALE).clamp(0.0, 1.0)
}

fn paint(cv: &mut Canvas, r: (f32, f32, f32, f32), c: [u8; 3], a: f32, clip_x: f32) {
    let (px0, px1) = ((r.0 * SCALE).floor() as i32, (r.2 * SCALE).ceil() as i32);
    let (py0, py1) = ((r.1 * SCALE).floor() as i32, (r.3 * SCALE).ceil() as i32);
    for py in py0..py1 {
        for px in px0..px1 {
            let (x, y) = ((px as f32 + 0.5) / SCALE, (py as f32 + 0.5) / SCALE);
            if x > clip_x {
                continue;
            }
            let k = cover(x, y, r);
            if k > 0.0 {
                cv.blend(px, py, c, a * k);
            }
        }
    }
}

/// Draws the bar with its left edge at `x` (pt).
pub fn draw(cv: &mut Canvas, x: f32, nodes: &[NodeBar]) {
    let (top, bottom) = ((HEIGHT_PT - BAR_H) / 2.0, (HEIGHT_PT + BAR_H) / 2.0);
    for (node, (sx, sw)) in nodes.iter().zip(slots(nodes.len())) {
        let r = (x + sx + INSET, top, x + sx + sw - INSET, bottom);
        match node.load {
            Some(load) => {
                paint(cv, r, WHITE, 0.22, f32::MAX);
                // the fill is the track clipped at the load: never under a stub, never past the end
                let fill_to = r.0 + (r.2 - r.0) * load.clamp(0.0, 1.0).max(0.04);
                paint(cv, r, tone(load), 1.0, fill_to);
            }
            None => paint(cv, r, [150, 150, 155], 0.45, f32::MAX),
        }
    }
}

/// The words under the mouse, one line per node: name, load, cores, agents at work there.
pub fn tooltip(nodes: &[NodeBar]) -> String {
    nodes
        .iter()
        .map(|n| match (n.load, n.load1, n.cores) {
            (Some(l), Some(l1), Some(c)) => format!("{} · carico {}% ({:.1}/{} core) · {} agenti al lavoro", n.name, (l * 100.0).round(), l1, c, n.working), // allow-italian: UI wording
            _ => format!("{} · {}", n.name, n.reason),
        })
        .collect::<Vec<_>>()
        .join("\n")
}

static TOOLTIP: std::sync::Mutex<String> = std::sync::Mutex::new(String::new());

/// The poller leaves the words for the status item here; `apply_strip` hands them to the button.
pub fn set_tooltip(text: String) {
    if let Ok(mut g) = TOOLTIP.lock() {
        *g = text;
    }
}

pub fn current_tooltip() -> String {
    TOOLTIP.lock().map(|g| g.clone()).unwrap_or_default()
}

#[cfg(test)]
#[path = "tray_node_bars_tests.rs"]
mod tests;
