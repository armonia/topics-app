//! Native browser views when the window that hosts them goes away (WINDOW-06).
//!
//! A view is a child of its window and dies with it, and with the view goes the
//! page: what was typed, the scroll, the state of its scripts. So before a
//! window closes its views are moved, alive, to the window that takes its tabs.

use tauri::Manager;

/// Move every pane view of `from` into `to`. The view stays hidden until a pane
/// of that window asks for it (`browser_open` reuses a live view, never reloads
/// it). Returns the labels that moved; the others are still in `from`.
pub(crate) fn hand_views_over(app: &tauri::AppHandle, from: &str, to: &str, is_pane: fn(&str) -> bool) -> Vec<String> {
    let Some(target) = app.get_window(to) else { return Vec::new() };
    let mut moved = Vec::new();
    for (label, view) in app.webviews() {
        if !is_pane(&label) || view.window().label() != from {
            continue;
        }
        // Hidden first: over there it would be painted at the bounds it had here.
        let _ = view.hide();
        match view.reparent(&target) {
            Ok(()) => moved.push(label),
            Err(e) => eprintln!("[handoff] {label}: from {from} to {to} failed: {e}"),
        }
    }
    moved
}

/// Close `from` after its views have moved to `to`.
///
/// For a `CloseRequested` that was prevented: inside that event the runtime is
/// already on its way to tear the window down. `after` runs between the move
/// and the end of the window, with the labels that moved. The window closes
/// whatever happened to the move.
pub(crate) fn close_handing_over(
    app: &tauri::AppHandle,
    from: String,
    to: &'static str,
    is_pane: fn(&str) -> bool,
    after: impl FnOnce(&tauri::AppHandle, Vec<String>) + Send + 'static,
) {
    let app = app.clone();
    // From another thread: on the main one the closure would run at once,
    // inside the event it has to come after.
    std::thread::spawn(move || {
        let on_main = app.clone();
        let _ = app.run_on_main_thread(move || {
            let done = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let moved = hand_views_over(&on_main, &from, to, is_pane);
                after(&on_main, moved);
            }));
            if done.is_err() {
                eprintln!("[handoff] {from}: the move panicked, the window closes anyway");
            }
            if let Some(window) = on_main.get_window(&from) {
                let _ = window.destroy();
            }
        });
    });
}
