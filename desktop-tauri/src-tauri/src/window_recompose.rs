//! Putting the window back together after the system moved the ground under it:
//! a display was unplugged, the machine woke, or (on Windows) the window came
//! back from being minimised.
//!
//! It lives in its own file for the reason `lib.rs` keeps growing: this is a
//! self-contained repair with two callers on two platforms, not a piece of the
//! shell's setup.

use crate::{eval_in_main_webview, RELOAD_IF_BLANK_JS};

/// One line into `~/Library/Logs/topics-window.log`, next to its stderr twin.
///
/// The shell's stderr goes to /dev/null in the installed app (checked on
/// 23/09 with lsof on the running Topics), so every `[recompose]` line was
/// lost: when the window "grew and shrank several times" nobody could say
/// whether this bounce was the cause. The file is tiny (a line per display
/// change or wake) and it is what makes that question answerable.
pub(crate) fn trace(line: &str) {
    eprintln!("{line}");
    #[cfg(target_os = "macos")]
    {
        use std::io::Write;
        let Ok(home) = std::env::var("HOME") else { return };
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(format!("{home}/Library/Logs/topics-window.log"))
        {
            let ts = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0);
            let _ = writeln!(f, "[{ts}] {line}");
        }
    }
}

/// Does `rect` (logical points, top-left origin) overlap ANY currently-attached
/// monitor? Pure geometry so it can be unit-tested without a screen: `monitors` is
/// the list of monitor rects in the same space. A window that overlaps nothing is
/// stranded on a display that no longer exists — the classic "the app is running but
/// I can't see it" after unplugging the ultrawide.
pub(crate) fn rect_intersects_any(rect: (f64, f64, f64, f64), monitors: &[(f64, f64, f64, f64)]) -> bool {
    let (x, y, w, h) = rect;
    monitors.iter().any(|&(mx, my, mw, mh)| {
        x < mx + mw && mx < x + w && y < my + mh && my < y + h
    })
}

/// Re-anchor + bounce the main window so the compositor is forced to produce a frame.
///
/// Re-anchor: if the saved geometry now sits entirely off every attached screen, pull
/// the window back onto the primary one. We do NOT touch a window that is still on a
/// screen — `-797,-1410` is a real, deliberate position on an ultrawide with a
/// display to the left, and "fixing" a place the user chose is the bug, not the
/// cure.
///
/// Bounce: grow the outer size by 1px and put it back a beat later. That is the half
/// that was missing, and it's the half that actually repaints.
///
/// Every notification goes through `RecomposeGate` first. On 18/12 the log held
/// 52,348 `display/wake` notifications in four hours, in bursts of ~300 a minute,
/// and the cycle restarted right after a relaunch: the bounce itself was feeding
/// the screen notifications that asked for the next bounce, and each one also
/// wrote a log line. The gate drops a notification whose screen layout is the one
/// the last recomposition already painted (the +1px bounce never changes the
/// layout), allows at most one recomposition per `COOLDOWN`, and only a
/// recomposition that actually runs writes a line.
///
/// A wake is never an echo (the bounce moves a window, it does not wake the
/// machine), so it skips the echo rule: a sleep shorter than the cooldown still
/// gets its repaint, at the latest when the cooldown ends.
pub(crate) fn recompose_main_window(app: &tauri::AppHandle, notice: Notice) {
    let why = notice.label();
    let layout = screen_layout_fingerprint(app);
    let now = gate_now_ms();
    let verdict = lock_gate().on_notification(now, layout, notice);
    let GateVerdict::Schedule { at_ms } = verdict else { return };
    let app2 = app.clone();
    let why = why.to_string();
    std::thread::spawn(move || {
        let mut wake_at = at_ms;
        loop {
            let now = gate_now_ms();
            if wake_at > now {
                std::thread::sleep(std::time::Duration::from_millis(wake_at - now));
            }
            match lock_gate().fire(gate_now_ms()) {
                FireVerdict::Idle => return,
                FireVerdict::WaitUntil(t) => wake_at = t,
                FireVerdict::Recompose { coalesced, suppressed } => {
                    let note = format!("{why} ({coalesced} notifications coalesced, {suppressed} echoes dropped)");
                    let app3 = app2.clone();
                    let _ = app2.run_on_main_thread(move || recompose_now(&app3, &note));
                    return;
                }
            }
        }
    });
}

/// How long the screen notifications must be quiet before the one bounce.
const SETTLE_MS: u64 = 600;
/// A burst that never goes quiet still gets its repaint after this long.
const MAX_WAIT_MS: u64 = 5_000;
/// At most one recomposition per this window, and for this long after one, a
/// notification that finds the same screen layout is an echo and is dropped.
/// A minute keeps even a loop the gate cannot see under two log lines a minute.
pub(crate) const COOLDOWN_MS: u64 = 60_000;

/// Which AppKit notification asked for the recomposition.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Notice {
    /// `NSApplicationDidChangeScreenParameters`: the +1px bounce can echo it.
    Screen,
    /// `NSWorkspaceDidWake`: nothing the shell does can echo it.
    Wake,
}

impl Notice {
    /// The log label; both keep the `display/wake` prefix the log is grepped by.
    pub(crate) fn label(self) -> &'static str {
        match self {
            Notice::Screen => "display/wake (screen)",
            Notice::Wake => "display/wake (wake)",
        }
    }
}

/// What `on_notification` asks the caller to do.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum GateVerdict {
    /// Start the single timer: call `fire` at this instant.
    Schedule { at_ms: u64 },
    /// A timer is already running; this notification joined it.
    Coalesced,
    /// Same layout as the last recomposition, inside the cooldown: an echo.
    Suppressed,
}

/// What `fire` (the timer) decides.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum FireVerdict {
    /// Nothing pending (should not happen; a stray timer).
    Idle,
    /// Still noisy or still cooling down: come back at this instant.
    WaitUntil(u64),
    /// Recompose now. Counts are for the single log line.
    Recompose { coalesced: u64, suppressed: u64 },
}

/// The debounce rule, pure so it can be tested without a screen: time is
/// milliseconds, the screen layout is a fingerprint (`screen_layout_fingerprint`).
#[derive(Debug)]
pub(crate) struct RecomposeGate {
    pending: bool,
    pending_since_ms: u64,
    last_notification_ms: u64,
    /// The layout carried by the newest notification of the pending burst.
    pending_layout: u64,
    coalesced: u64,
    suppressed: u64,
    /// When the last recomposition ran, and the layout it painted.
    last_recompose: Option<(u64, u64)>,
}

impl RecomposeGate {
    pub(crate) const fn new() -> Self {
        Self {
            pending: false,
            pending_since_ms: 0,
            last_notification_ms: 0,
            pending_layout: 0,
            coalesced: 0,
            suppressed: 0,
            last_recompose: None,
        }
    }

    /// Inside the cooldown of the last recomposition. A clock that went
    /// backwards (`now < at`) counts as outside: never suppress on a bad clock.
    fn cooling(&self, now_ms: u64) -> Option<(u64, u64)> {
        self.last_recompose
            .filter(|&(at, _)| now_ms >= at && now_ms < at + COOLDOWN_MS)
    }

    pub(crate) fn on_notification(&mut self, now_ms: u64, layout: u64, notice: Notice) -> GateVerdict {
        if let Some((_, painted)) = self.cooling(now_ms) {
            if layout == painted && notice == Notice::Screen {
                self.suppressed += 1;
                return GateVerdict::Suppressed;
            }
        }
        self.last_notification_ms = now_ms;
        self.pending_layout = layout;
        self.coalesced += 1;
        if self.pending {
            return GateVerdict::Coalesced;
        }
        self.pending = true;
        self.pending_since_ms = now_ms;
        GateVerdict::Schedule { at_ms: self.earliest_fire(now_ms) }
    }

    pub(crate) fn fire(&mut self, now_ms: u64) -> FireVerdict {
        if !self.pending {
            return FireVerdict::Idle;
        }
        // A wall clock that went back past the start of the burst (NTP, a manual
        // change) would push `due` out by the size of the jump and hold every
        // later notification in this pending burst: treat it as due instead.
        let clock_went_back = now_ms < self.pending_since_ms;
        let due = self.earliest_fire(now_ms);
        if now_ms < due && !clock_went_back {
            return FireVerdict::WaitUntil(due);
        }
        self.pending = false;
        // The layout to remember is the one now on screen; the caller passes the
        // layout with each notification, and the last one seen is the newest.
        self.last_recompose = Some((now_ms, self.pending_layout));
        let out = FireVerdict::Recompose { coalesced: self.coalesced, suppressed: self.suppressed };
        self.coalesced = 0;
        self.suppressed = 0;
        out
    }

    /// Trailing settle (capped by `MAX_WAIT_MS`), never inside the cooldown.
    fn earliest_fire(&self, now_ms: u64) -> u64 {
        let settled = (self.last_notification_ms + SETTLE_MS).min(self.pending_since_ms + MAX_WAIT_MS);
        match self.cooling(now_ms) {
            Some((at, _)) => settled.max(at + COOLDOWN_MS),
            None => settled,
        }
    }
}

static GATE: std::sync::Mutex<RecomposeGate> = std::sync::Mutex::new(RecomposeGate::new());

fn lock_gate() -> std::sync::MutexGuard<'static, RecomposeGate> {
    GATE.lock().unwrap_or_else(|e| e.into_inner())
}

/// Wall clock, not `Instant`: on macOS `Instant` stops while the machine
/// sleeps, so a wake two hours after the last recomposition would still read
/// as inside the cooldown and its repaint would be dropped as an echo.
fn gate_now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// A hash of the attached monitors (position, size, scale). The +1px bounce
/// changes none of these, a real plug, unplug, arrangement or resolution change
/// changes at least one. Unreadable monitors hash as an empty list.
fn screen_layout_fingerprint(app: &tauri::AppHandle) -> u64 {
    let monitors: Vec<(f64, f64, f64, f64, f64)> = app
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| {
            let p = m.position();
            let s = m.size();
            (p.x as f64, p.y as f64, s.width as f64, s.height as f64, m.scale_factor())
        })
        .collect();
    layout_fingerprint(&monitors)
}

/// Pure half of `screen_layout_fingerprint`, order-insensitive.
pub(crate) fn layout_fingerprint(monitors: &[(f64, f64, f64, f64, f64)]) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut bits: Vec<[u64; 5]> = monitors
        .iter()
        .map(|&(a, b, c, d, e)| [a.to_bits(), b.to_bits(), c.to_bits(), d.to_bits(), e.to_bits()])
        .collect();
    bits.sort_unstable();
    let mut h = std::collections::hash_map::DefaultHasher::new();
    bits.hash(&mut h);
    h.finish()
}

fn recompose_now(app: &tauri::AppHandle, why: &str) {
    use tauri::Manager;
    let Some(win) = app.get_window("main") else { return };
    if !win.is_visible().unwrap_or(true) || win.is_minimized().unwrap_or(false) {
        return; // hidden to tray / minimised: nothing to recompose, and a bounce
                // would be a visible glitch when it comes back.
    }
    // Read the geometry off the plain `Window` (not `window_logical_geometry`, which
    // takes a WebviewWindow — a lookup that returns None once browser panes are up).
    let Ok(sf) = win.scale_factor() else { return };
    let Ok(pos) = win.outer_position() else { return };
    let Ok(size) = win.outer_size() else { return };
    let pos = pos.to_logical::<f64>(sf);
    let size = size.to_logical::<f64>(sf);
    let (x, y, w, h) = (pos.x, pos.y, size.width, size.height);
    if w <= 0.0 || h <= 0.0 {
        return;
    }
    let monitors: Vec<(f64, f64, f64, f64)> = win
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| {
            let sf = m.scale_factor();
            let p = m.position().to_logical::<f64>(sf);
            let s = m.size().to_logical::<f64>(sf);
            (p.x, p.y, s.width, s.height)
        })
        .collect();
    if !monitors.is_empty() && !rect_intersects_any((x, y, w, h), &monitors) {
        let (mx, my, _, _) = monitors[0];
        trace(&format!("[recompose] {why}: window off every screen, re-anchoring to {mx},{my}"));
        let _ = win.set_position(tauri::LogicalPosition::new(mx + 30.0, my + 80.0));
    }
    // BOUNCE THE INNER SIZE, and read the inner size to do it. `set_size` sets
    // the INNER size, so feeding it the OUTER one grows the window by the
    // decoration delta EVERY time this runs. On macOS that delta is zero for a
    // borderless window and nobody noticed; on Windows the invisible resize
    // borders and the DWM frame make it 16x29, and this fires on every restore -
    // measured on 2.2.184, where one repair took the window from 1416x939 to
    // 1432x968.
    let Ok(inner) = win.inner_size() else { return };
    let inner = inner.to_logical::<f64>(sf);
    let (bw, bh) = (inner.width, inner.height);
    if bw <= 0.0 || bh <= 0.0 {
        return;
    }
    trace(&format!("[recompose] {why}: bouncing bounds {bw}x{bh} -> +1px -> back, to force a redraw"));
    let _ = win.set_size(tauri::LogicalSize::new(bw + 1.0, bh));
    let app2 = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(120));
        let app3 = app2.clone();
        let _ = app2.run_on_main_thread(move || {
            use tauri::Manager;
            if let Some(w2) = app3.get_window("main") {
                let _ = w2.set_size(tauri::LogicalSize::new(bw, bh));
            }
            // A window that came back from a dead display can also have lost its
            // document; same conservative nudge the watchdog uses.
            eval_in_main_webview(&app3, RELOAD_IF_BLANK_JS);
        });
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    const LAYOUT: u64 = 0xA11CE;

    /// Drives the gate the way `recompose_main_window` does, with a fake clock:
    /// each notification at its instant, the single timer firing when asked,
    /// and every recomposition feeding back `echoes_per_recompose`
    /// notifications with the same layout (the +1px bounce and its undo).
    /// Returns the instants at which a recomposition ran.
    fn simulate(notifications: &[(u64, u64)], echoes_per_recompose: u64, until_ms: u64) -> Vec<u64> {
        let mut gate = RecomposeGate::new();
        let mut events: Vec<(u64, u64)> = notifications.to_vec();
        let mut timer: Option<u64> = None;
        let mut recomposed = Vec::new();
        events.sort();
        let mut i = 0;
        loop {
            let next_event = events.get(i).map(|e| e.0);
            let now = match (next_event, timer) {
                (Some(e), Some(t)) => e.min(t),
                (Some(e), None) => e,
                (None, Some(t)) => t,
                (None, None) => break,
            };
            if now > until_ms {
                break;
            }
            if timer == Some(now) && next_event.map_or(true, |e| e > now) {
                timer = None;
                match gate.fire(now) {
                    FireVerdict::Idle => {}
                    FireVerdict::WaitUntil(t) => timer = Some(t),
                    FireVerdict::Recompose { .. } => {
                        recomposed.push(now);
                        // The bounce (+1px at once, back 120 ms later) echoes.
                        for k in 0..echoes_per_recompose {
                            events.push((now + 1 + k * 120, LAYOUT));
                        }
                        events[i..].sort();
                    }
                }
                continue;
            }
            let (at, layout) = events[i];
            i += 1;
            if let GateVerdict::Schedule { at_ms } = gate.on_notification(at, layout, Notice::Screen) {
                assert!(timer.is_none(), "a second timer while one is pending");
                timer = Some(at_ms);
            }
        }
        recomposed
    }

    /// The acceptance bar: 300 display/wake notifications in one minute give at
    /// most one recomposition per debounce window (`COOLDOWN_MS`), and that
    /// recomposition, echoing back through the same notification, does not
    /// start the next one.
    #[test]
    fn a_burst_of_300_in_a_minute_recomposes_at_most_once_per_window() {
        let burst: Vec<(u64, u64)> = (0..300).map(|k| (k * 200, LAYOUT)).collect();
        let runs = simulate(&burst, 2, 10 * 60_000);
        assert!(!runs.is_empty(), "a real burst still gets its repaint");
        for w in runs.windows(2) {
            assert!(w[1] - w[0] >= COOLDOWN_MS, "two recompositions {}ms apart", w[1] - w[0]);
        }
        // Within the minute of the burst: at most one per window.
        let in_burst = runs.iter().filter(|&&t| t < 60_000).count();
        assert!(in_burst <= 1, "{in_burst} recompositions inside one window");
        // And the echo does not keep the loop alive once the burst is over.
        assert!(runs.len() <= 2, "recompositions kept coming: {runs:?}");
        assert!(runs.iter().all(|&t| t < 60_000 + COOLDOWN_MS + MAX_WAIT_MS));
    }

    /// The loop of 18/12 in isolation: one notification, and each bounce echoes
    /// back. Before, that was a recomposition every ~720 ms forever.
    #[test]
    fn the_recomposition_does_not_restart_itself() {
        let runs = simulate(&[(0, LAYOUT)], 2, 30 * 60_000);
        assert_eq!(runs.len(), 1, "{runs:?}");
    }

    /// An echo inside the cooldown is dropped outright: no timer, no line.
    #[test]
    fn an_echo_is_suppressed_without_a_timer() {
        let mut g = RecomposeGate::new();
        let GateVerdict::Schedule { at_ms } = g.on_notification(0, LAYOUT, Notice::Screen) else { panic!() };
        assert!(matches!(g.fire(at_ms), FireVerdict::Recompose { coalesced: 1, suppressed: 0 }));
        assert_eq!(g.on_notification(at_ms + 1, LAYOUT, Notice::Screen), GateVerdict::Suppressed);
        assert_eq!(g.on_notification(at_ms + 121, LAYOUT, Notice::Screen), GateVerdict::Suppressed);
    }

    /// A real display change (different layout) right after a recomposition is
    /// not an echo: it is scheduled, though no sooner than the cooldown allows.
    #[test]
    fn a_new_layout_inside_the_cooldown_is_scheduled_after_it() {
        let mut g = RecomposeGate::new();
        let GateVerdict::Schedule { at_ms } = g.on_notification(0, LAYOUT, Notice::Screen) else { panic!() };
        assert!(matches!(g.fire(at_ms), FireVerdict::Recompose { .. }));
        let GateVerdict::Schedule { at_ms: next } = g.on_notification(at_ms + 5_000, LAYOUT + 1, Notice::Screen) else {
            panic!("a new layout must be scheduled")
        };
        assert_eq!(next, at_ms + COOLDOWN_MS);
    }

    /// @covers RECOMPOSE-01
    /// A burst of five screen notifications is one bounce, after it settles.
    #[test]
    fn a_burst_bounces_once() {
        let burst: Vec<(u64, u64)> = (0..5).map(|k| (k * 100, LAYOUT)).collect();
        assert_eq!(simulate(&burst, 0, 60_000), vec![400 + SETTLE_MS]);
    }

    /// A single, isolated notification still bounces: the repaint after a real
    /// display change or wake is the reason this code exists.
    #[test]
    fn a_lone_notification_still_bounces() {
        assert_eq!(simulate(&[(1_000, LAYOUT)], 0, 60_000), vec![1_000 + SETTLE_MS]);
    }

    /// A wake long after the last recomposition, same screens, still repaints.
    #[test]
    fn a_wake_after_the_cooldown_repaints() {
        let runs = simulate(&[(0, LAYOUT), (2 * 3_600_000, LAYOUT)], 0, 3 * 3_600_000);
        assert_eq!(runs.len(), 2);
    }

    /// A wake 30 s after a recomposition, same screens: not an echo, so it is
    /// scheduled (when the cooldown ends) instead of being dropped.
    #[test]
    fn a_wake_inside_the_cooldown_is_not_an_echo() {
        let mut g = RecomposeGate::new();
        let GateVerdict::Schedule { at_ms } = g.on_notification(0, LAYOUT, Notice::Screen) else { panic!() };
        assert!(matches!(g.fire(at_ms), FireVerdict::Recompose { .. }));
        let GateVerdict::Schedule { at_ms: next } = g.on_notification(at_ms + 30_000, LAYOUT, Notice::Wake) else {
            panic!("a wake must be scheduled")
        };
        assert_eq!(next, at_ms + COOLDOWN_MS);
        assert!(matches!(g.fire(next), FireVerdict::Recompose { coalesced: 1, .. }));
    }

    /// A wall clock that jumps backwards never suppresses.
    #[test]
    fn a_clock_that_goes_back_does_not_suppress() {
        let mut g = RecomposeGate::new();
        let GateVerdict::Schedule { at_ms } = g.on_notification(1_000_000, LAYOUT, Notice::Screen) else { panic!() };
        assert!(matches!(g.fire(at_ms), FireVerdict::Recompose { .. }));
        assert!(matches!(g.on_notification(10, LAYOUT, Notice::Screen), GateVerdict::Schedule { .. }));
    }

    /// A wall clock that jumps back an hour while a burst is pending does not
    /// hold the repaint (and every notification after it) for that hour.
    #[test]
    fn a_clock_that_goes_back_while_pending_does_not_stall() {
        let mut g = RecomposeGate::new();
        let start = 10 * 3_600_000;
        assert!(matches!(g.on_notification(start, LAYOUT, Notice::Screen), GateVerdict::Schedule { .. }));
        let back = start - 3_600_000;
        assert!(matches!(g.fire(back), FireVerdict::Recompose { coalesced: 1, .. }));
        // And the gate keeps working on the corrected clock.
        let GateVerdict::Schedule { at_ms } = g.on_notification(back + 1_000, LAYOUT + 1, Notice::Screen) else {
            panic!("a new layout must be scheduled")
        };
        assert!(at_ms <= back + 1_000 + COOLDOWN_MS);
    }

    #[test]
    fn the_fingerprint_ignores_order_and_sees_a_change() {
        let a = (0.0, 0.0, 1512.0, 982.0, 2.0);
        let b = (1512.0, -400.0, 3440.0, 1440.0, 1.0);
        assert_eq!(layout_fingerprint(&[a, b]), layout_fingerprint(&[b, a]));
        assert_ne!(layout_fingerprint(&[a, b]), layout_fingerprint(&[a]));
        assert_ne!(layout_fingerprint(&[a]), layout_fingerprint(&[(0.0, 0.0, 1512.0, 982.0, 1.0)]));
    }
}
