//! What the ladder asks of a job that has just begun, on the machine of the other cases.

use super::*;

/// The ladder pauses for ten minutes, but never for longer than the job has worked: one that
/// has just begun goes on within a minute, and is paused again only once it has worked more.
///
/// @covers PERF-HOLD-01
#[test]
fn a_job_that_has_worked_little_is_paused_for_a_minute_at_most() {
    let b = bench();
    b.set(|m| {
        m.now = 1_800_000_000_000;
        m.jobs = Vec::new();
    });
    b.run(3 * MIN);
    assert_eq!(b.heat.level(), 4);
    b.set(|m| {
        let mut short = job("cmd:65001", Some("topic:chat"), false, 130.0);
        short.run = FreezableRun { id: "cmd:65001".into(), pid: 65_001, started_at: m.now as f64, ..Default::default() };
        m.jobs = vec![short];
    });
    b.run(10_000);
    assert_eq!(b.heat.paused_ids(), ["cmd:65001"]);
    let paused_at = b.rig.now_ms();
    let due = b.heat.release_in().expect("somebody is paused");
    assert!(due > 0.0 && due <= MIN as f64, "{due}");
    b.set(|m| m.now = paused_at + due as i64);
    b.heat.release_due();
    assert!(b.heat.paused_ids().is_empty() && b.heat.release_in().is_none());
    // Still hot: not before it has worked for as long again.
    b.run(40_000);
    assert!(b.heat.paused_ids().is_empty(), "paused again after forty seconds of work");
    b.run(MIN);
    assert_eq!(b.heat.paused_ids(), ["cmd:65001"], "what heats the computer is still paused");
}
