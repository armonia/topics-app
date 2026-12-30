//! The windows that hold a group of tabs: what is remembered of them across a
//! restart, and what the pages are told when one closes (WINDOW-03, WINDOW-04).
//!
//! The tabs themselves live in the pane store. This file only remembers which
//! windows were open and where.

use super::*;
use std::collections::BTreeMap;
use std::sync::Mutex;

#[derive(serde::Serialize, serde::Deserialize, Debug, Clone, Copy, PartialEq)]
pub(crate) struct Frame {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    /// When the window last had the focus, in ms since 1970. The page opens only
    /// the last ones used again. 0 in a list written by an older version.
    #[serde(default)]
    pub used: u64,
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Moving a window, or opening it again at the start, is not using it.
fn kept_use(old: Option<&Frame>, now: u64) -> u64 {
    old.map_or(now, |f| f.used)
}

type Frames = BTreeMap<String, Frame>;

/// `None` until the file is read, once per run.
static FRAMES: Mutex<Option<Frames>> = Mutex::new(None);
static LAST_WRITE: Mutex<Option<std::time::Instant>> = Mutex::new(None);

fn file(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    use tauri::Manager;
    app.path().app_config_dir().ok().map(|d| d.join("topics-space-windows.json"))
}

pub(crate) fn parse(text: &str) -> Frames {
    let all: Frames = serde_json::from_str(text).unwrap_or_default();
    all.into_iter().filter(|(_, f)| f.w >= 200.0 && f.h >= 200.0 && f.x.is_finite() && f.y.is_finite()).collect()
}

fn with_frames<T>(app: &tauri::AppHandle, f: impl FnOnce(&mut Frames) -> T) -> T {
    let mut slot = FRAMES.lock().unwrap_or_else(|e| e.into_inner());
    let frames = slot.get_or_insert_with(|| {
        file(app).and_then(|p| std::fs::read_to_string(p).ok()).map(|t| parse(&t)).unwrap_or_default()
    });
    f(frames)
}

pub(crate) fn write(app: &tauri::AppHandle) {
    let text = with_frames(app, |f| serde_json::to_string(f).unwrap_or_default());
    if let Some(path) = file(app) {
        // Through a second file: a crash half way must not lose the list.
        let part = path.with_extension("json.part");
        if std::fs::write(&part, text).is_ok() {
            let _ = std::fs::rename(&part, &path);
        }
    }
    *LAST_WRITE.lock().unwrap_or_else(|e| e.into_inner()) = Some(std::time::Instant::now());
}

/// A window moved or changed size. Written at most twice a second; the exit
/// writes the last position.
pub(crate) fn remember(app: &tauri::AppHandle, space: &str, win: &tauri::Window) {
    if win.is_minimized().unwrap_or(false) {
        return;
    }
    let Some((pos, size)) = window_logical_geometry(win) else { return };
    with_frames(app, |f| {
        let used = kept_use(f.get(space), now_ms());
        f.insert(space.to_string(), Frame { x: pos.0 as f64, y: pos.1 as f64, w: size.0 as f64, h: size.1 as f64, used })
    });
    let recent = LAST_WRITE.lock().unwrap_or_else(|e| e.into_inner()).is_some_and(|t| t.elapsed() < GEOMETRY_SAVE_INTERVAL);
    if !recent {
        write(app);
    }
}

/// The window took the focus. Not while the app quits: each window that goes
/// hands the focus to the next one.
pub(crate) fn used(app: &tauri::AppHandle, space: &str) {
    if QUITTING.load(Ordering::Relaxed) {
        return;
    }
    if with_frames(app, |f| f.get_mut(space).map(|frame| frame.used = now_ms())).is_some() {
        write(app);
    }
}

/// The user closed the window. Its pages move to the main window first
/// (WINDOW-06), then the main page is told, and brings the tabs back. A quit
/// does not come through here: the window must be there next time.
pub(crate) fn close(app: &tauri::AppHandle, space: &str, label: &str) {
    use tauri::Manager;
    // Its picture is flying, and it is out of sight already: closing it can wait.
    #[cfg(target_os = "macos")]
    if let Some(source) = app.get_window(label).and_then(|w| w.ns_window().ok()).map(|w| w as usize).filter(|w| window_flight::is_held(*w)) {
        let (app, space, label) = (app.clone(), space.to_string(), label.to_string());
        std::thread::spawn(move || {
            window_flight::wait_for_flight(source);
            let on_main = app.clone();
            let _ = app.run_on_main_thread(move || close(&on_main, &space, &label));
        });
        return;
    }
    // Gone from the screen at once: the rest takes a few frames.
    if let Some(win) = app.get_window(label) {
        let _ = win.hide();
    }
    with_frames(app, |f| f.remove(space));
    write(app);
    let (space, from) = (space.to_string(), label.to_string());
    window_handoff::close_handing_over(app, label.to_string(), "main", |l| pane_id_from_label(l).is_some(), move |app, moved| {
        let pages: Vec<String> = moved.iter().filter_map(|l| pane_id_from_label(l)).map(str::to_string).collect();
        for id in &pages {
            forget_pane_geometry(id);
        }
        if let (Some(main), Ok(detail)) = (app.get_webview("main"), serde_json::to_string(&serde_json::json!({ "spaceId": space, "pages": pages }))) {
            let _ = main.eval(format!("window.dispatchEvent(new CustomEvent('topics:space-window-closed',{{detail:{detail}}}))"));
        }
        // Whatever did not move dies with the window, and gives its memory back.
        evict_panes_of_window(app, &from);
    });
}

/// Where to put a new window: the asked corner, or the nearest place that can
/// still be reached when that display is gone.
pub(crate) fn place(win: &tauri::Window, x: f64, y: f64, w: f64, h: f64) {
    let asked = (x.round() as i32, y.round() as i32);
    match clamp_position_to_monitors(asked, (w as u32, h as u32), &logical_monitors(win)) {
        Some((x, y)) => { let _ = win.set_position(tauri::LogicalPosition::new(x as f64, y as f64)); }
        None => { let _ = win.center(); }
    }
}

/// The windows that were open when the app last stopped, by group.
#[tauri::command]
pub(crate) fn window_spaces_saved(app: tauri::AppHandle) -> BTreeMap<String, Frame> {
    with_frames(&app, |f| f.clone())
}

/// Drop from the list a group that no longer exists.
#[tauri::command]
pub(crate) fn window_space_forget(app: tauri::AppHandle, space: String) {
    if with_frames(&app, |f| f.remove(&space)).is_some() {
        write(&app);
    }
}

/// What the page that gets the tab is told. The number of a flight only when there is
/// a picture to fly: waiting for one, it keeps its tab out of sight for up to 900 ms.
fn shown_pane(pane: &str, adopt: bool, data: Option<serde_json::Value>, flight: Option<u64>, pictured: bool) -> serde_json::Value {
    serde_json::json!({ "paneId": pane, "adopt": adopt, "pane": data, "flight": flight.filter(|_| pictured) })
}

/// Bring `label` to the front and show `pane` in it. `adopt` moves the tab into
/// that window's group first; `data` is the tab itself, for one the other page
/// cannot know (a project's terminal, file or browser). Called for a gesture of the user, never by itself.
/// `flight`: show the way from the window that asks (WINDOW-10).
/// `false`: no such window on this machine.
#[tauri::command]
pub(crate) fn window_show_pane(app: tauri::AppHandle, window: tauri::Window, label: String, pane: String, adopt: bool, data: Option<serde_json::Value>, flight: Option<window_flight::Asked>) -> bool {
    use tauri::Manager;
    no_abort("window_show_pane", || {
        let (Some(win), Some(page)) = (app.get_window(&label), app.get_webview(&label)) else { return Ok(false) };
        // Its picture before anybody hears of it, or it would be of a window without the tab.
        let last = flight.is_some_and(|asked| asked.last);
        let flight = flight.map(|asked| window_flight::announce(asked.pressed));
        let shot = flight.and_then(|flight| window_flight::shoot(&window, flight, last));
        let detail = shown_pane(&pane, adopt, data, flight, shot.is_some());
        page.eval(format!("window.dispatchEvent(new CustomEvent('topics:show-pane',{{detail:{detail}}}))"))
            .map_err(|e| e.to_string())?;
        match (flight, shot) {
            (Some(flight), Some(shot)) => window_flight::cover(&app, shot, flight, last, move || ensure_window_visible(&win)),
            _ => ensure_window_visible(&win),
        }
        Ok(true)
    })
    .unwrap_or(false)
}

/// Work handed to a main thread that can be busy for longer than the caller
/// waits: either it starts or the caller gives up, never both. Without this the
/// tab went back to its place and an empty window opened later.
#[derive(Default)]
pub(crate) struct Order(std::sync::atomic::AtomicU8);

impl Order {
    fn take(&self, as_what: u8) -> bool {
        use std::sync::atomic::Ordering::SeqCst;
        self.0.compare_exchange(0, as_what, SeqCst, SeqCst).is_ok()
    }
    /// `false`: nobody waits for it any more, do nothing.
    pub(crate) fn start(&self) -> bool {
        self.take(1)
    }
    /// `false`: it has started, its answer will come.
    pub(crate) fn give_up(&self) -> bool {
        self.take(2)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_window_nobody_waits_for_is_not_built_and_a_started_one_is_waited_for() {
        let late = Order::default();
        assert!(late.give_up());
        assert!(!late.start(), "the tab is back in its place: no empty window");
        let begun = Order::default();
        assert!(begun.start());
        assert!(!begun.give_up(), "the window is coming: the tab goes there");
    }

    #[test]
    fn a_page_waits_for_a_flight_only_when_there_is_a_picture() {
        assert_eq!(shown_pane("t", true, None, Some(7), true)["flight"], 7);
        assert!(shown_pane("t", true, None, Some(7), false)["flight"].is_null(), "from full screen: the tab shows at once");
    }

    #[test]
    fn a_damaged_list_reopens_nothing() {
        assert!(parse("").is_empty());
        assert!(parse("{\"space:a\":{\"x\":1").is_empty());
    }

    #[test]
    fn a_window_too_small_to_use_is_dropped() {
        let text = r#"{"a":{"x":-900.0,"y":10.0,"w":1100.0,"h":760.0},"b":{"x":0.0,"y":0.0,"w":10.0,"h":10.0}}"#;
        let frames = parse(text);
        assert_eq!(frames.len(), 1);
        assert_eq!(frames["a"], Frame { x: -900.0, y: 10.0, w: 1100.0, h: 760.0, used: 0 });
    }

    #[test]
    fn a_window_moved_or_opened_again_keeps_when_it_was_used() {
        let old = parse(r#"{"a":{"x":0.0,"y":0.0,"w":900.0,"h":700.0,"used":5}}"#);
        assert_eq!(kept_use(old.get("a"), 9), 5);
        assert_eq!(kept_use(None, 9), 9);
    }

    #[test]
    fn a_window_on_a_missing_display_comes_back_on_the_one_left() {
        let left = [(0, 0, 1440, 900)];
        let (x, y) = clamp_position_to_monitors((3000, 200), (1100, 760), &left).unwrap();
        assert!(x >= 0 && x + 1100 <= 1440 && y >= 0 && y + 760 <= 900);
    }
}
