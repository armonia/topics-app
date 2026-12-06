use super::*;
use crate::tray_dials::Extras;
use crate::tray_quota::render_strip_on;

fn overview(rows: &str) -> String {
    format!(r#"{{"machines":[{{"name":"Mac","local":true,"state":"live","metrics":{{"cores":10,"load1":3}}}},{rows}]}}"#)
}

fn live(name: &str, load1: f32, cores: u32, working: u32) -> String {
    format!(r#"{{"name":"{name}","local":false,"state":"live","reason":null,"metrics":{{"cores":{cores},"load1":{load1}}},"agents":{{"working":{working}}}}}"#)
}

const MUTE: &str = r#"{"name":"PC","local":false,"state":"unreachable","reason":"unreachable","metrics":null}"#;

#[test]
fn slices_are_the_width_over_the_node_count_and_fill_is_load_over_cores() {
    for n in 1..=3usize {
        let s = slots(n);
        assert_eq!(s.len(), n);
        assert!(s.iter().all(|(_, w)| (*w - BARS_W / n as f32).abs() < 1e-4));
        let last = s[n - 1];
        assert!((last.0 + last.1 - BARS_W).abs() < 1e-4, "the slices tile the whole bar");
    }
    let nodes = parse_nodes(&overview(&format!("{},{}", live("A", 2.0, 4, 1), live("B", 6.0, 4, 0))));
    assert_eq!(nodes.len(), 2);
    assert_eq!(nodes[0].load, Some(0.5));
    assert_eq!(nodes[1].load, Some(1.5));
}

#[test]
fn a_mute_node_is_grey_with_its_reason_and_this_mac_is_not_a_slice() {
    let nodes = parse_nodes(&overview(&format!("{},{}", live("A", 1.0, 4, 0), MUTE)));
    assert_eq!(nodes.len(), 2);
    assert_eq!(nodes[1].load, None);
    assert_eq!(nodes[1].reason, "non risponde");
    assert!(tooltip(&nodes).contains("PC · non risponde"));
    assert!(tooltip(&nodes).contains("A · carico 25% (1.0/4 core) · 0 agenti al lavoro"));
    let gone = parse_nodes(&overview(r#"{"name":"X","local":false,"state":"stopped","reason":"powered_off"},{"name":"Y","local":false,"state":"unreachable","reason":"not_paired"}"#));
    assert!(gone.is_empty());
}

fn strip_width(n: usize, mute: bool) -> u32 {
    let nodes: Vec<NodeBar> = (0..n).map(|i| NodeBar { name: format!("n{i}"), load: if mute && i == n - 1 { None } else { Some(0.5) }, ..Default::default() }).collect();
    render_strip_on(None, &Extras { nodes, ..Default::default() }, 3440.0).width
}

#[test]
fn the_strip_width_does_not_depend_on_how_many_nodes_there_are() {
    let w = strip_width(1, false);
    assert_eq!(strip_width(2, false), w);
    assert_eq!(strip_width(3, false), w);
    assert_eq!(strip_width(3, true), w);
    assert!(w > strip_width(0, false), "the bar takes its room once");
}

fn bar_pixels(nodes: &[NodeBar]) -> Canvas {
    let mut cv = Canvas::new((BARS_W * SCALE) as u32, (HEIGHT_PT * SCALE) as u32);
    draw(&mut cv, 0.0, nodes);
    cv
}

fn px(cv: &Canvas, x_pt: f32) -> [u8; 4] {
    let (x, y) = ((x_pt * SCALE) as usize, (HEIGHT_PT * SCALE / 2.0) as usize);
    let i = (y * cv.w as usize + x) * 4;
    [cv.px[i], cv.px[i + 1], cv.px[i + 2], cv.px[i + 3]]
}

#[test]
fn render_one_two_three_nodes_and_a_mute_one() {
    let node = |load: Option<f32>| NodeBar { load, ..Default::default() };
    // one node owns the whole bar: half full means green up to 20 pt, track beyond
    let one = bar_pixels(&[node(Some(0.5))]);
    assert_eq!(px(&one, 10.0)[..3], status_color("ok").0);
    assert!(px(&one, 30.0)[3] > 0 && px(&one, 30.0)[3] < 120, "empty track is faint");
    // two nodes: the second starts at 20 pt, hot (red) and full
    let two = bar_pixels(&[node(Some(0.1)), node(Some(1.2))]);
    assert_eq!(px(&two, 30.0)[..3], status_color("critical").0);
    assert!(px(&two, 15.0)[3] < 120, "the first is nearly empty at 15 pt");
    // three: warning in the middle slice, grey for the mute last one
    let three = bar_pixels(&[node(Some(0.2)), node(Some(0.8)), node(None)]);
    assert_eq!(px(&three, 20.0)[..3], status_color("warning").0);
    let grey = px(&three, 33.0);
    assert!(grey[3] > 0 && (grey[0] as i32 - grey[1] as i32).abs() < 12 && grey[0] > 100);
}
