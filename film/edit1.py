import re
def ch(p, pairs):
    s = open(p).read()
    for a, b in pairs:
        assert a in s, (p, a[:80])
        s = s.replace(a, b, 1)
    open(p, 'w').write(s)

ch('desktop-tauri/src-tauri/src/window_recompose.rs', [('fn trace(line: &str) {', 'pub(crate) fn trace(line: &str) {')])
ch('desktop-tauri/src-tauri/src/lib.rs', [('mod window_flight;\n', 'mod window_flight;\nuse window_recompose::trace as window_trace;\n')])
ch('desktop-tauri/src-tauri/src/window_spaces.rs', [
    ('/// `flight`: show the way from the window that asks (WINDOW-10).', '/// `flight`: show the way from the window that asks (WINDOW-10); when the person\n/// asked, in ms since 1970.'),
    ('flight: Option<bool>', 'flight: Option<f64>'),
    ('flight.unwrap_or(false).then(window_flight::announce)', 'flight.map(window_flight::announce)'),
])
ch('client/src/lib/windowTabs.ts', [
    ('data: Pane | ProjectRequest | null = null, flight = false)', 'data: Pane | ProjectRequest | null = null, flight: number | null = null)'),
    ("null, !prefersReducedMotion())", "null, prefersReducedMotion() ? null : Date.now())"),
])
s = open('client/src/lib/windowTabs.ts').read()
s = s.replace('`flight`: show the way there; an app that cannot takes no notice.', '`flight`: show the way there, and when it was asked; an app that cannot\n *  takes no notice.')
open('client/src/lib/windowTabs.ts', 'w').write(s)

ch('client/src/lib/tabFlight.ts', [
    ("  const asked = performance.now();\n", "  const asked = performance.now();\n  /** For the shell's line about this flight: when each thing was seen, in ms since 1970. */\n  const seen: Record<string, number> = { told: Date.now() };\n"),
    ("  watcher.disconnect();\n", "  watcher.disconnect();\n  if (tab) seen.tab = Date.now();\n"),
    ("    empties,\n    motion:", "    empties,\n    seen,\n    motion:"),
])

ch('desktop-tauri/src-tauri/src/window_flight.rs', [
    ('''/// The name of the next flight. It retires the one in the air.
pub(crate) fn announce() -> u64 {
    CURRENT.fetch_add(1, Ordering::SeqCst) + 1
}
''', '''/// The name of the next flight, asked for at `pressed` (ms since 1970). It retires
/// the one in the air.
pub(crate) fn announce(pressed: f64) -> u64 {
    let flight = CURRENT.fetch_add(1, Ordering::SeqCst) + 1;
    diary::open(flight, pressed);
    flight
}

/// One line per flight in `topics-window.log`: how long after the click each step
/// came, and why there was no flight. Kept in memory until the end: writing a file
/// at every step would slow what it times.
pub(crate) mod diary {
    use std::sync::Mutex;

    struct Page {
        flight: u64,
        pressed: f64,
        steps: Vec<String>,
    }
    static PAGE: Mutex<Option<Page>> = Mutex::new(None);

    pub(crate) fn now() -> f64 {
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_secs_f64() * 1000.0)
    }
    pub(crate) fn open(flight: u64, pressed: f64) {
        *PAGE.lock().unwrap_or_else(|e| e.into_inner()) = Some(Page { flight, pressed, steps: Vec::new() });
        note(flight, "shell");
    }
    pub(crate) fn note(flight: u64, what: &str) {
        note_at(flight, what, now());
    }
    pub(crate) fn note_at(flight: u64, what: &str, at: f64) {
        if let Some(page) = PAGE.lock().unwrap_or_else(|e| e.into_inner()).as_mut().filter(|p| p.flight == flight) {
            let after = at - page.pressed;
            page.steps.push(format!("{what} {after:.0}"));
        }
    }
    /// The last word on a flight; whatever comes after it is not written.
    pub(crate) fn close(flight: u64, how: &str) {
        let mut slot = PAGE.lock().unwrap_or_else(|e| e.into_inner());
        if slot.as_ref().is_some_and(|p| p.flight == flight) {
            if let Some(page) = slot.take() {
                drop(slot);
                super::super::window_trace(&format!("[flight {flight}] {how} | ms after the click: {}", page.steps.join(", ")));
            }
        }
    }
}
'''),
    ('''        let Some((number, level)) = kept else {
            GONE.store(flight, Ordering::SeqCst);
''', '''        diary::note(flight, "above");
        let Some((number, level)) = kept else {
            GONE.store(flight, Ordering::SeqCst);
            diary::close(flight, "no flight: the window is not on the screen, or fills it");
'''),
    ('''            let photo = unsafe { picture::photo_of(number) };
            let _ = app.run_on_main_thread(move || {
                let laid =''', '''            diary::note(flight, "camera");
            let photo = unsafe { picture::photo_of(number) };
            diary::note(flight, "photo");
            let _ = app.run_on_main_thread(move || {
                diary::note(flight, "main thread");
                let laid ='''),
    ('''                let in_time = asked.elapsed() < TOO_LATE;
''', '''                let in_time = asked.elapsed() < TOO_LATE;
                diary::note(flight, "laid");
                if !laid || !in_time {
                    diary::close(flight, if laid { "no flight: the picture came too late" } else { "no flight: no picture" });
                }
'''),
    ('''                    unsafe { picture::remove_unflown(flight) };
                    Ok(())
                });
            });
        });
    }
    #[cfg(not''', '''                    if unsafe { picture::remove_unflown(flight) } {
                        diary::close(flight, "no flight: the page did not say where the tab is");
                    }
                    Ok(())
                });
            });
        });
    }
    #[cfg(not'''),
    ('empties: bool, motion: Motion) -> bool {\n    #[cfg(target_os = "macos")]\n    {\n', 'empties: bool, motion: Motion, seen: std::collections::BTreeMap<String, f64>) -> bool {\n    let mut seen: Vec<_> = seen.into_iter().collect();\n    seen.sort_by(|a, b| a.1.total_cmp(&b.1));\n    diary::note(flight, "asked");\n    for (what, at) in seen {\n        diary::note_at(flight, &format!("page {what}"), at);\n    }\n    #[cfg(target_os = "macos")]\n    {\n'),
    ('''        picture::remove_unflown(flight);
        return false;
    };
    if picture::bend''', '''        picture::remove_unflown(flight);
        diary::close(flight, "no flight: the tab is out of sight");
        return false;
    };
    if picture::bend'''),
    ('''    if empties {
        // See-through''', '''    diary::note(flight, "off");
    if empties {
        // See-through'''),
    ('''                unsafe { picture::remove(flight) };
                Ok(())''', '''                unsafe { picture::remove(flight) };
                diary::note(flight, "over");
                diary::close(flight, "flew");
                Ok(())'''),
    ('''    pub unsafe fn remove_unflown(flight: u64) {
        let mut slot = laid();
        if slot.as_ref().is_some_and(|l| l.flight == flight && !l.flying) {
            clear(&mut slot);
        }
    }''', '''    pub unsafe fn remove_unflown(flight: u64) -> bool {
        let mut slot = laid();
        let waiting = slot.as_ref().is_some_and(|l| l.flight == flight && !l.flying);
        if waiting {
            clear(&mut slot);
        }
        waiting
    }'''),
])
s = open('desktop-tauri/src-tauri/src/window_flight.rs').read()
s = s.replace('unsafe { picture::remove_unflown(flight) };\n                        Ok(())', 'unsafe { picture::remove_unflown(flight) };\n                        Ok(())')
open('desktop-tauri/src-tauri/src/window_flight.rs', 'w').write(s)
ch('desktop-tauri/src-tauri/examples/window_flight.rs', [
    ('fn no_abort<T>', 'fn window_trace(line: &str) {\n    println!("{line}");\n}\n#[cfg(target_os = "macos")]\nfn no_abort<T>'),
    ('window_flight::announce()', 'window_flight::announce(window_flight::diary::now())'),
])
print('ok')
