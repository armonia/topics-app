use super::*;

const SAMPLE: &str = r#"{"providers":[
  {"id":"claude","accounts":[
    {"label":"a@example.com","active":false,"quotas":[{"key":"7d","usedPct":100,"resetText":"5d7h"}]},
    {"label":"b@example.com","active":true,"quotas":[{"key":"5h","usedPct":12,"resetText":"2h"},{"key":"7d","usedPct":33,"resetText":"5d6h"}]}]},
  {"id":"hidden","menuOnly":true,"accounts":[{"label":"x","quotas":[]}]}]}"#;

fn opaque(s: &Strip) -> usize {
    s.rgba.chunks(4).filter(|p| p[3] > 0).count()
}

#[test]
fn parses_orders_and_skips_menu_only() {
    let cols = parse_overview(SAMPLE).unwrap();
    assert_eq!(cols.len(), 2);
    assert_eq!(cols[0].label, "a@example.com", "service order is kept");
    assert_eq!(
        cols[1].quotas[1],
        Quota { key: "7D".into(), status: "ok".into(), used_pct: 33, reset_text: "5d6h".into() }
    );
}

#[test]
fn no_service_keeps_the_plain_icon() {
    assert!(!strip_due(false, false), "never answered: no strip, no offline");
    assert!(strip_due(false, true));
    assert!(strip_due(true, false), "service went down after answering: offline strip");
}

#[test]
fn garbage_is_none() {
    assert!(parse_overview("<html>").is_none());
}

#[test]
fn service_down_draws_offline_not_blank() {
    let s = render_strip(None, &Extras::default());
    assert!(s.width > 20 && opaque(&s) > 50, "offline strip must have ink");
}

/// Perf bar: a redraw happens every 60 s on a worker thread, so it must be cheap
/// and must not grow (same size and bytes every time, no cache that accumulates).
#[test]
fn redraw_is_cheap_and_stable() {
    let cols = parse_overview(SAMPLE).unwrap();
    let first = render_strip(Some(&cols), &Extras::default());
    let t = std::time::Instant::now();
    for _ in 0..200 {
        let s = render_strip(Some(&cols), &Extras::default());
        assert_eq!((s.width, s.rgba.len()), (first.width, first.rgba.len()));
        assert!(s.rgba == first.rgba, "redraw must be deterministic");
    }
    let per = t.elapsed().as_secs_f64() * 1000.0 / 200.0;
    assert!(per < 25.0, "render took {per:.1} ms (debug build budget 25 ms)");
}

fn col(provider: &str, used: u32, status: &str, reset: &str) -> Column {
    Column {
        provider: provider.into(),
        label: "x@example.com".into(),
        active: false,
        current: false,
        reset_credits: 0,
        quotas: vec![Quota { key: "7D".into(), status: status.into(), used_pct: used, reset_text: reset.into() }],
    }
}

#[test]
fn quota_is_one_cumulated_figure_per_provider() {
    let cols = vec![col("claude", 100, "depleted", "7h38m"), col("claude", 100, "depleted", "1d"), col("claude", 50, "ok", "2d"), col("claude", 80, "warning", "3d"), col("claude", 93, "critical", "4d"), col("codex", 40, "ok", "5d")];
    let sums = rows::summarize(&cols);
    assert_eq!(sums.len(), 2, "one item per provider, not per account");
    assert_eq!(rows::figure(&sums[0]), "423/500%");
    assert_eq!(rows::figure(&sums[1]), "40/100%");
    assert_eq!(sums[0].first_reset, "7h38m", "the first account that ran out gives the reset");
    assert_eq!(sums[1].first_reset, "", "nobody ran out: no clock");
    assert!(!sums[0].dim && !sums[1].dim);
}

#[test]
fn the_strip_carries_no_words() {
    let cols = vec![col("claude", 100, "depleted", "7h38m"), col("muse", 100, "stale", "dato di 44h fa")];
    for s in rows::summarize(&cols) {
        let text = format!("{}{}", rows::figure(&s), s.first_reset);
        assert!(text.chars().all(|c| !c.is_alphabetic() || matches!(c, 'd' | 'h' | 'm')), "only digits, units and signs: {text}");
    }
    assert!(!rows::summarize(&cols)[1].first_reset.contains("dato"), "an old reading says it with dimness, not text");
}

#[test]
fn stale_or_missing_reading_is_a_faint_row() {
    let stale = rows::summarize(&[col("muse", 100, "stale", "dato di 44h fa")]);
    assert!(stale[0].dim && stale[0].first_reset.is_empty());
    let empty = Column { quotas: vec![], ..col("codex", 0, "ok", "") };
    let none = rows::summarize(&[empty]);
    assert!(none[0].dim);
    assert_eq!(rows::figure(&none[0]), "-");
    let fresh = Strip { ..render_strip_on(Some(&[col("claude", 50, "ok", "")]), &Extras::default(), 1440.0) };
    let faint = Strip { ..render_strip_on(Some(&[col("claude", 50, "stale", "")]), &Extras::default(), 1440.0) };
    let ink = |s: &Strip| s.rgba.chunks(4).map(|p| p[3] as u64).sum::<u64>();
    assert!(ink(&faint) < ink(&fresh), "the faint row carries less ink");
}

#[test]
fn width_grows_with_providers_not_accounts() {
    let many: Vec<Column> = (0..20).map(|_| col("claude", 10, "ok", "")).collect();
    let one = render_strip_on(Some(&many[..1]), &Extras::default(), 1440.0);
    let all = render_strip_on(Some(&many), &Extras::default(), 1440.0);
    assert!(all.width <= one.width + 40, "twenty accounts of one provider stay one item (only the figure grows)");
    let two = render_strip_on(Some(&[col("claude", 10, "ok", ""), col("codex", 10, "ok", "")]), &Extras::default(), 1440.0);
    assert_eq!(two.height, 44);
}

#[test]
fn service_down_and_empty_draw_the_same_faint_placeholder() {
    let down = render_strip(None, &Extras::default());
    let empty = render_strip(Some(&[]), &Extras::default());
    assert!(down.rgba == empty.rgba, "no word tells them apart");
}

#[test]
fn light_ink_swaps_the_neutrals_and_keeps_colours() {
    let mut px = vec![255, 255, 255, 255, 0, 0, 0, 255, 48, 209, 88, 255];
    tint_for_light(&mut px);
    assert_eq!(&px[0..3], &[DARK_INK; 3], "white ink becomes dark");
    assert_eq!(&px[4..7], &[255; 3], "black shadow becomes light");
    assert_eq!(&px[8..11], &[48, 209, 88], "status colours stay");
}

/// Dumps the live-fixture strip as a PPM on a menu-bar grey when `TRAY_STRIP_DUMP`
/// names a file: the offscreen render the visual comparison starts from.
#[test]
fn dump_strip_for_the_visual_comparison() {
    let Ok(path) = std::env::var("TRAY_STRIP_DUMP") else { return };
    // TRAY_STRIP_LIVE=1 reads the same overview the original tray reads, from the service.
    if std::env::var("TRAY_STRIP_LIVE").is_ok() {
        let base = hub_base();
        let (cols, extras) = (fetch_columns(&base), fetch_extras(&base));
        let st = render_strip_on(cols.as_deref(), &extras, 3440.0);
        write_ppm(&path, &st);
        return;
    }
    let cols = parse_overview(include_str!("tray_overview_live.json")).unwrap();
    let extras = Extras {
        mac: crate::tray_dials::parse_mac(r#"{"effort":{"loadPct":100,"parts":[{"key":"cpu","pct":66,"level":2},{"key":"mem","pct":30,"level":0},{"key":"gpu","pct":60,"level":0},{"key":"disk","pct":77,"level":0}]}}"#),
        pace: crate::tray_dials::parse_pace(r#"{"overall":{"value":4.41,"zone":"sopra"}}"#),
        ..Default::default()
    };
    // TRAY_STRIP_NODES=1..4 adds the node bar: 1, 2, 3 nodes, or 3 with one that does not answer.
    let nodes = std::env::var("TRAY_STRIP_NODES").ok().and_then(|v| v.parse::<usize>().ok()).unwrap_or(0);
    let all = parse_nodes_fixture();
    let extras = Extras { nodes: all.into_iter().take(nodes.min(3)).collect(), ..extras };
    let mut extras = extras;
    if nodes == 4 {
        extras.nodes[2] = crate::tray_dials::NodeLoad { name: "Cloud Claude".into(), reason: "non risponde".into(), ..Default::default() };
    }
    let st = render_strip_on(Some(&cols), &extras, 3440.0);
    write_ppm(&path, &st);
}

fn parse_nodes_fixture() -> Vec<crate::tray_dials::NodeLoad> {
    crate::tray_dials::parse_nodes(r#"{"machines":[
      {"name":"Nodo cloud 1","state":"live","metrics":{"cores":8,"load1":2.0},"agents":{"working":2}},
      {"name":"PC","state":"live","metrics":{"cores":16,"load1":13.0},"agents":{"working":1}},
      {"name":"Cloud Claude","state":"live","metrics":{"cores":4,"load1":4.6},"agents":{"working":0}}]}"#)
}

fn write_ppm(path: &str, st: &Strip) {
    let mut out = format!("P6\n{} {}\n255\n", st.width, st.height).into_bytes();
    for px in st.rgba.chunks(4) {
        let a = px[3] as f32 / 255.0;
        for c in 0..3 {
            out.push((px[c] as f32 * a + 40.0 * (1.0 - a)) as u8);
        }
    }
    std::fs::write(path, out).unwrap();
}

#[test]
fn dials_leave_ink_and_pace_text_uses_a_comma() {
    let cols = parse_overview(SAMPLE).unwrap();
    let extras = Extras {
        mac: crate::tray_dials::parse_mac(r#"{"effort":{"loadPct":40,"parts":[{"key":"cpu","pct":66,"level":2},{"key":"mem","pct":30,"level":0}]}}"#),
        pace: crate::tray_dials::parse_pace(r#"{"overall":{"value":1.2,"zone":"sopra"}}"#),
        ..Default::default()
    };
    assert!(opaque(&render_strip_on(Some(&cols), &extras, 3440.0)) > opaque(&render_strip_on(Some(&cols), &Extras::default(), 3440.0)));
    assert_eq!(crate::tray_dials::pace_text(4.47), "4,47×");
    assert_eq!(crate::tray_dials::pace_text(1.2), "1,2×");
    assert!(crate::tray_dials::parse_pace(r#"{"overall":{"value":null}}"#).is_none());
}

#[test]
fn dead_port_is_none_fast() {
    // Port 1 is never open: connect must fail instead of hanging the poller.
    assert!(fetch_columns("http://127.0.0.1:1").is_none());
}

/// Writes the strip as PNG for the side-by-side proof:
/// TRAY_SNAPSHOT_OUT=/tmp/x.png [TRAY_SNAPSHOT_JSON=file] cargo test tray_quota::tests::snapshot
#[test]
fn snapshot() {
    let Ok(out) = std::env::var("TRAY_SNAPSHOT_OUT") else { return };
    let cols = match std::env::var("TRAY_SNAPSHOT_JSON") {
        Ok(f) => parse_overview(&std::fs::read_to_string(f).unwrap()),
        Err(_) => fetch_columns(&hub_base()),
    };
    let screen = std::env::var("TRAY_SNAPSHOT_SCREEN_W").ok().and_then(|v| v.parse().ok()).unwrap_or(DEFAULT_SCREEN_PT);
    set_light_ink(std::env::var("TRAY_SNAPSHOT_LIGHT").is_ok());
    let agents = AgentStates { working: 3, review: 2, waiting: 1, stopped: 0 };
    let strip = render_strip_agents(cols.as_deref(), &fetch_extras(&hub_base()), screen, &agents, tray_agents::STATIC_FRAME);
    let file = std::fs::File::create(out).unwrap();
    let mut enc = png::Encoder::new(file, strip.width, strip.height);
    enc.set_color(png::ColorType::Rgba);
    enc.set_depth(png::BitDepth::Eight);
    enc.write_header().unwrap().write_image_data(&strip.rgba).unwrap();
}


/// Sum of the absolute horizontal and vertical alpha steps: the edge energy of the ink.
#[cfg(target_os = "macos")]
fn edge_energy(c: &Canvas) -> f32 {
    let at = |x: u32, y: u32| c.px[((y * c.w + x) * 4 + 3) as usize] as f32;
    let mut sum = 0.0;
    for y in 0..c.h - 1 {
        for x in 0..c.w - 1 {
            sum += (at(x + 1, y) - at(x, y)).abs() + (at(x, y + 1) - at(x, y)).abs();
        }
    }
    sum
}

#[cfg(target_os = "macos")]
#[test]
fn coretext_text_is_at_least_as_sharp_as_ab_glyph() {
    let mut ct = Canvas::new(80, 40);
    let mut ab = Canvas::new(80, 40);
    let px = PCT_PT * SCALE;
    ct.glyphs(Face::MonoBold, "16%", 6.0, 26.0, px, [255, 255, 255], 1.0);
    ab.glyphs_ab(Face::MonoBold, "16%", 6.0, 26.0, px, [255, 255, 255], 1.0);
    let (e_ct, e_ab) = (edge_energy(&ct), edge_energy(&ab));
    assert!(e_ab > 0.0 && e_ct > 0.0, "no ink: ct {e_ct} ab {e_ab}");
    assert!(ct.px != ab.px, "the macOS path must not be ab_glyph");
    assert!(e_ct >= e_ab, "CoreText edge energy {e_ct} below ab_glyph {e_ab}");
}

#[cfg(target_os = "macos")]
mod weight {
    use super::*;
    use objc2::msg_send;
    use objc2::runtime::AnyClass;

    #[link(name = "AppKit", kind = "framework")]
    extern "C" {}

    /// Ink (sum of alpha) of `s` drawn by AppKit's own system font, bridged to a CTFont.
    fn appkit_ink(mono: bool, weight: f64, s: &str, px: f32) -> f64 {
        let class = AnyClass::get(c"NSFont").expect("NSFont");
        let font: *const std::ffi::c_void = unsafe {
            if mono {
                msg_send![class, monospacedSystemFontOfSize: px as f64, weight: weight]
            } else {
                msg_send![class, systemFontOfSize: px as f64, weight: weight]
            }
        };
        let chars: Vec<char> = s.chars().collect();
        let pens: Vec<f32> = (0..chars.len()).map(|i| i as f32 * px * MONO_ADVANCE_EM).collect();
        let m = crate::tray_coretext::rasterize_font(font, px, &chars, &pens, chars.len() as f32 * px * MONO_ADVANCE_EM).unwrap();
        m.a.iter().map(|&v| v as f64).sum()
    }

    /// Ink of `s` as the strip draws it (all glyphs at the same pen positions as the reference).
    fn strip_ink(face: Face, s: &str, px: f32) -> f64 {
        let mut c = Canvas::new(400, 80);
        // Monospaced and proportional text both go through the strip's own `glyphs`.
        c.glyphs(face, s, 6.0, 40.0, px, [255, 255, 255], 1.0);
        c.px.chunks(4).map(|p| p[3] as f64).sum()
    }

    fn within(a: f64, b: f64, what: &str) {
        let r = a / b;
        assert!((0.94..=1.06).contains(&r), "{what}: strip ink {a} vs AppKit {b} (ratio {r:.3}), outside 6%");
    }

    // AppKit NSFont.Weight values: regular 0.0, semibold 0.3, bold 0.4.
    #[test]
    fn mono_regular_ink_matches_appkit() {
        let px = 10.5 * SCALE;
        within(strip_ink(Face::Mono, "16% 4d5h", px), appkit_ink(true, 0.0, "16% 4d5h", px), "mono regular");
    }

    #[test]
    fn mono_bold_and_semibold_ink_match_appkit() {
        let px = 11.5 * SCALE;
        within(strip_ink(Face::MonoBold, "16% 90%", px), appkit_ink(true, 0.4, "16% 90%", px), "mono bold");
        within(strip_ink(Face::MonoSemibold, "5H 7D", px), appkit_ink(true, 0.3, "5H 7D", px), "mono semibold");
    }

    #[test]
    fn sans_semibold_ink_matches_appkit() {
        let px = 10.0 * SCALE;
        within(strip_ink(Face::Sans, "ATTILIO", px), appkit_ink(false, 0.3, "ATTILIO", px), "sans semibold");
    }
}

/// A slow `/api/machines` keeps the last answer: without it the service's Hetzner card loses its caption, no longer
/// matches the pool seat of the Topics node, and the menu shows the same server twice (02/12).
#[test]
fn a_timed_out_machines_reading_keeps_the_last_answer() {
    let slot = std::sync::Mutex::new(None);
    assert_eq!(super::keep_last(&slot, None), None);
    assert_eq!(super::keep_last(&slot, Some("[1]".into())), Some("[1]".into()));
    assert_eq!(super::keep_last(&slot, None), Some("[1]".into()));
    assert_eq!(super::keep_last(&slot, Some("[2]".into())), Some("[2]".into()));
    assert_eq!(super::keep_last(&slot, None), Some("[2]".into()));
}

// ---------------------------------------------------------------- node bar

mod node_bar {
    use super::*;
    use crate::tray_dials::{draw_nodes, nodes_tip, parse_nodes, slice_w, NodeLoad, NODES_W};

    fn node(name: &str, load1: f64, cores: u32) -> NodeLoad {
        NodeLoad { name: name.into(), load1: Some(load1), cores: Some(cores), agents: 2, reason: String::new() }
    }
    fn mute(name: &str) -> NodeLoad {
        NodeLoad { name: name.into(), reason: "non risponde".into(), ..Default::default() }
    }

    /// Draws the bar at x = 0 and returns, per slice, the pixel column at its centre.
    fn columns(nodes: &[NodeLoad]) -> Vec<Vec<[u8; 4]>> {
        let mut cv = Canvas::new((NODES_W * SCALE) as u32, (HEIGHT_PT * SCALE) as u32);
        draw_nodes(&mut cv, 0.0, nodes);
        let w = slice_w(nodes.len());
        (0..nodes.len())
            .map(|i| {
                let x = ((i as f32 + 0.5) * w * SCALE) as u32;
                (0..cv.h).map(|y| { let k = ((y * cv.w + x) * 4) as usize; [cv.px[k], cv.px[k + 1], cv.px[k + 2], cv.px[k + 3]] }).collect()
            })
            .collect()
    }
    /// Pixel rows of one slice that carry the solid fill colour (alpha near 1).
    fn solid_rows(col: &[[u8; 4]]) -> usize {
        col.iter().filter(|p| p[3] > 240).count()
    }
    /// Pixel rows the slice covers at all, track included.
    fn covered_rows(col: &[[u8; 4]]) -> usize {
        col.iter().filter(|p| p[3] > 0).count()
    }

    #[test]
    fn slices_share_the_fixed_width_and_fill_with_load_per_core() {
        let bar_h = 10.0 * SCALE;
        for n in 1..=3usize {
            assert!((slice_w(n) * n as f32 - NODES_W).abs() < 1e-4, "{n} slices make up the fixed width");
            // every node at half load: 4 of 8 cores
            let nodes: Vec<NodeLoad> = (0..n).map(|i| node(&format!("n{i}"), 4.0, 8)).collect();
            for col in columns(&nodes) {
                assert!((covered_rows(&col) as f32 - bar_h).abs() <= 1.0, "the slice spans the bar height");
                assert!((solid_rows(&col) as f32 - bar_h / 2.0).abs() <= 1.5, "load 4 on 8 cores fills half: {}", solid_rows(&col));
            }
        }
    }

    #[test]
    fn a_silent_node_is_grey_and_the_others_keep_their_fill() {
        let nodes = [node("a", 8.0, 8), mute("b"), node("c", 0.0, 8)];
        let cols = columns(&nodes);
        let bar_h = 10.0 * SCALE;
        assert!((solid_rows(&cols[0]) as f32 - bar_h).abs() <= 1.0, "a full node fills the slice");
        let grey = cols[1].iter().find(|p| p[3] > 0).unwrap();
        assert!(grey[0] == grey[1].saturating_sub(0) || (grey[0] as i32 - grey[2] as i32).abs() < 12, "grey has no hue: {grey:?}");
        assert!(cols[1].iter().filter(|p| p[3] > 0).all(|p| p[3] < 200), "grey is muted");
        assert!(solid_rows(&cols[2]) as f32 <= bar_h * 0.1 + 1.0, "an idle node shows only the minimum sliver");
    }

    #[test]
    fn colours_follow_the_dial_thresholds() {
        let tone = |load: f64| columns(&[node("a", load, 10)])[0].iter().copied().find(|p| p[3] > 240).unwrap();
        assert_eq!(&tone(2.0)[0..3], &[48, 209, 88], "calm is green");
        assert_eq!(&tone(8.0)[0..3], &[255, 145, 46], "busy is orange");
        assert_eq!(&tone(12.0)[0..3], &[255, 65, 68], "over every core is red");
    }

    #[test]
    fn the_strip_width_is_the_same_for_one_two_and_three_nodes() {
        let cols = parse_overview(SAMPLE).unwrap();
        let width = |nodes: Vec<NodeLoad>| render_strip_on(Some(&cols), &Extras { nodes, ..Default::default() }, 3440.0).width;
        let one = width(vec![node("a", 1.0, 4)]);
        assert_eq!(one, width(vec![node("a", 1.0, 4), node("b", 2.0, 4)]));
        assert_eq!(one, width(vec![node("a", 1.0, 4), node("b", 2.0, 4), mute("c")]));
        assert!(one > width(vec![]), "the bar takes room only when a node exists");
    }

    #[test]
    fn nodes_come_from_the_overview_and_the_tooltip_says_why() {
        let body = r#"{"machines":[
          {"name":"Mac","local":true,"state":"live","metrics":{"cores":10,"load1":3.0}},
          {"name":"Nodo cloud 1","local":false,"state":"live","metrics":{"cores":8,"load1":2.5},"agents":{"working":3}},
          {"name":"PC","local":false,"state":"unreachable","reason":"unreachable","metrics":null},
          {"name":"Spento","local":false,"state":"stopped","reason":"powered_off"}]}"#;
        let nodes = parse_nodes(body);
        assert_eq!(nodes.len(), 2, "no Mac, no powered-off server");
        assert_eq!(nodes[0].frac(), Some(0.3125));
        assert_eq!(nodes[1].frac(), None);
        let tip = nodes_tip(&nodes);
        assert!(tip.contains("Nodo cloud 1: carico 2,50 su 8 core, 3 agenti al lavoro"), "{tip}");
        assert!(tip.contains("PC: non risponde"), "{tip}");
    }
}
