P = 'desktop-tauri/src-tauri/src/window_flight.rs'
s = open(P).read()

def rep(a, b):
    global s
    assert a in s, a[:90]
    s = s.replace(a, b, 1)

def cut(start, end, new):
    global s
    a = s.index(start)
    b = s.index(end, a)
    s = s[:a] + new + s[b:]

rep('''//! NOTHING WAITS FOR IT. The tab is asked back first, as it always was. Whatever is
//! missing here (the picture, the answer of the page) only means no flight.
''', '''//! ONLY THE PICTURE COMES FIRST, for 60 ms at most: taken after the tab is asked
//! back it would be of a window that has let go of it. Whatever is missing after
//! that (the picture, the answer of the page) only means no flight.
''')
cut('/// The picture lies still over its window', '/// A window left see-through', '''/// The tab waits this long for the picture to be taken. A picture that comes later
/// is still used: the window it covers has not gone anywhere.
const PICTURE_FIRST: Duration = Duration::from_millis(60);
/// The picture lies still over its window this long at most, waiting to be told
/// where the tab went; a window waits this long at most for its picture to close.
const LANDING_LIMIT: Duration = Duration::from_millis(700);
/// Two frames: the picture is on the screen before its window goes from under it.
const COVERED: Duration = Duration::from_millis(34);
''')
rep('''/// The name of the next flight, asked for at''', '''/// What the window that gives the tab back knows.
#[derive(serde::Deserialize, Debug, Clone, Copy)]
pub(crate) struct Asked {
    /// When the person asked, in ms since 1970.
    pub pressed: f64,
    /// It was its last tab: the window goes with the picture.
    pub last: bool,
}

/// The name of the next flight, asked for at''')
cut('/// Lay the picture of the window `from` over it.', '/// The picture can still be on its way', '''/// The window whose picture is not there yet: it must not close before.
static UNCOVERED: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// A picture being taken of a window.
pub(crate) struct Shot {
    #[cfg(target_os = "macos")]
    source: usize,
    #[cfg(target_os = "macos")]
    number: u32,
    #[cfg(target_os = "macos")]
    photo: std::sync::mpsc::Receiver<usize>,
    #[cfg(target_os = "macos")]
    ready: Option<usize>,
}

/// Take the picture of `from`, on the main thread, before anybody is told that the
/// tab goes. `None`: a window that cannot fly.
pub(crate) fn shoot(from: &tauri::Window, flight: u64) -> Option<Shot> {
    #[cfg(target_os = "macos")]
    {
        let source = from.ns_window().ok()? as usize;
        let number = super::no_abort("window_flight_shoot", || Ok(unsafe { picture::number_of(source) })).ok().flatten();
        let Some(number) = number else {
            GONE.store(flight, Ordering::SeqCst);
            diary::close(flight, "no flight: the window is not on the screen, or fills it");
            return None;
        };
        let (tx, photo) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let taken = unsafe { picture::photo_of(number) };
            diary::note(flight, "photo");
            // Nobody listens any more: the picture is thrown away here.
            if let Err(unread) = tx.send(taken) {
                unsafe { picture::throw_away(unread.0) };
            }
        });
        let ready = photo.recv_timeout(PICTURE_FIRST).ok();
        Some(Shot { source, number, photo, ready })
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (from, flight, PICTURE_FIRST);
        None
    }
}

/// Lay the picture over its window, on the main thread and before the main window is
/// raised, or the torn-off one would sink under it and come back up. A picture that
/// is late is laid when it comes, and its window is kept above until then.
pub(crate) fn cover(app: &tauri::AppHandle, shot: Shot, flight: u64, last: bool) {
    #[cfg(target_os = "macos")]
    {
        let Shot { source, number: _, photo, ready } = shot;
        let app = app.clone();
        if let Some(ready) = ready {
            laid_over(&app, source, ready, flight, last);
        } else {
            let level = super::no_abort("window_flight_above", || Ok(unsafe { picture::keep_above(source) })).unwrap_or(0);
            UNCOVERED.store(source, Ordering::SeqCst);
            let app = app.clone();
            std::thread::spawn(move || {
                let late = photo.recv_timeout(LANDING_LIMIT).unwrap_or(0);
                let on_main = app.clone();
                let _ = app.run_on_main_thread(move || {
                    laid_over(&on_main, source, late, flight, last);
                    let _ = super::no_abort("window_flight_level", || {
                        unsafe { picture::back_to_level(source, level) };
                        Ok(())
                    });
                    let _ = UNCOVERED.compare_exchange(source, 0, Ordering::SeqCst, Ordering::SeqCst);
                });
            });
        }
        std::thread::spawn(move || {
            std::thread::sleep(LANDING_LIMIT);
            let _ = app.run_on_main_thread(move || {
                let _ = super::no_abort("window_flight_limit", || {
                    if unsafe { picture::remove_unflown(flight) } {
                        diary::close(flight, "no flight: nobody said in time where the tab is");
                    }
                    Ok(())
                });
            });
        });
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, shot, flight, last, LANDING_LIMIT, COVERED, &READY, &GONE);
}

#[cfg(target_os = "macos")]
fn laid_over(app: &tauri::AppHandle, source: usize, photo: usize, flight: u64, last: bool) {
    let laid = super::no_abort("window_flight_lay", || Ok(unsafe { picture::lay(source, photo, flight) })).unwrap_or(false);
    diary::note(flight, "covered");
    if !laid {
        GONE.store(flight, Ordering::SeqCst);
        diary::close(flight, "no flight: no picture");
        return;
    }
    READY.store(flight, Ordering::SeqCst);
    if last {
        go_out_of_sight(app, source, flight);
    }
}

/// See-through and not hidden: its page has still to let go of the tab and close the
/// window, and WebKit slows a hidden page down. A window still there long after is
/// shown again.
#[cfg(target_os = "macos")]
fn go_out_of_sight(app: &tauri::AppHandle, source: usize, flight: u64) {
    let app = app.clone();
    std::thread::spawn(move || {
        for (after, away) in [(COVERED, true), (LEFT_BEHIND, false)] {
            std::thread::sleep(after);
            let _ = app.run_on_main_thread(move || {
                let _ = super::no_abort("window_flight_sight", || {
                    unsafe { picture::see_through(source, away) };
                    if away {
                        diary::note(flight, "window away");
                    }
                    Ok(())
                });
            });
        }
    });
}

/// Called by a window about to close, off the main thread: its picture first.
pub(crate) fn wait_until_covered(source: usize) {
    let asked = std::time::Instant::now();
    while source != 0 && UNCOVERED.load(Ordering::SeqCst) == source && asked.elapsed() < LANDING_LIMIT {
        std::thread::sleep(Duration::from_millis(4));
    }
}

/// Is the picture of this window still to come?
pub(crate) fn is_uncovered(source: usize) -> bool {
    source != 0 && UNCOVERED.load(Ordering::SeqCst) == source
}

''')
rep('''/// `empties`: it was the last tab of the window it came from. `false`: no flight,
/// the page shows its tab as it is.''', '''/// `false`: no flight, the page shows its tab as it is.''')
s = s.replace('to: Landing, empties: bool, motion: Motion', 'to: Landing, motion: Motion')
s = s.replace('fly(&app, &window, flight, to, empties, motion)', 'fly(&app, &window, flight, to, motion)')
rep('(window, flight, empties, landing', '(window, flight, landing')
rep('''    let Some(source) = picture::fly(flight, place, motion) else { return false };
''', '''    if !picture::fly(flight, place, motion) {
        return false;
    }
''')
cut('    if empties {\n', '    let app = app.clone();\n', '')
cut('        if empties {\n', '    });\n    true\n}', '')

# the drawing
cut('    /// Above the main window that is about to come forward.', '    pub unsafe fn back_to_level', '''    /// Its number for the window server. `None` for a window nobody sees, and in full
    /// screen (1 << 14): there the system slides the whole display away, which is the
    /// movement, and a second one over it would fight it.
    pub unsafe fn number_of(window: usize) -> Option<u32> {
        clear(&mut laid());
        let window = window as id;
        let visible: bool = msg_send![window, isVisible];
        let away: bool = msg_send![window, isMiniaturized];
        let number: isize = msg_send![window, windowNumber];
        let style: usize = msg_send![window, styleMask];
        (visible && !away && number > 0 && style & (1 << 14) == 0).then_some(number as u32)
    }

    pub unsafe fn throw_away(photo: usize) {
        if photo != 0 {
            CGImageRelease(photo as *mut CgImage);
        }
    }

    /// Above the main window that is about to come forward. The level it had.
    pub unsafe fn keep_above(window: usize) -> isize {
        let window = window as id;
        let level: isize = msg_send![window, level];
        // 3: floating.
        let _: () = msg_send![window, setLevel: level.max(3)];
        level
    }

''')
rep('''    /// Off it goes. The window it is the picture of, or `None` without a picture.
    pub unsafe fn fly(flight: u64, to: Rect, motion: Motion) -> Option<usize> {
        let mut slot = laid();
        let laid = slot.as_mut().filter(|l| l.flight == flight && !l.flying && !l.panels.is_empty())?;
''', '''    /// Off it goes. `false`: there is no picture to send.
    pub unsafe fn fly(flight: u64, to: Rect, motion: Motion) -> bool {
        let mut slot = laid();
        let Some(laid) = slot.as_mut().filter(|l| l.flight == flight && !l.flying && !l.panels.is_empty()) else { return false };
''')
rep('''        Some(laid.source)
''', '''        true
''')
rep('''        flight: u64,
        panels: Vec<(usize, NSRect)>,
        source: usize,
''', '''        flight: u64,
        panels: Vec<(usize, NSRect)>,
''')
rep('Laid { flight, panels, source, from,', 'Laid { flight, panels, from,')
rep('''        let _: () = msg_send![window as id, setAlphaValue: if on''', '''        if on {
            // No closing animation of the system's own, of a window already gone.
            let _: () = msg_send![window as id, setAnimationBehavior: 2isize];
        }
        let _: () = msg_send![window as id, setAlphaValue: if on''')
open(P, 'w').write(s)

def ch(p, pairs):
    t = open(p).read()
    for a, b in pairs:
        assert a in t, (p, a[:90])
        t = t.replace(a, b, 1)
    open(p, 'w').write(t)

ch('desktop-tauri/src-tauri/src/window_spaces.rs', [
    ('/// `flight`: show the way from the window that asks (WINDOW-10); when the person\n/// asked, in ms since 1970.', '/// `flight`: show the way from the window that asks (WINDOW-10).'),
    ('flight: Option<f64>', 'flight: Option<window_flight::Asked>'),
    ('''        let flight = flight.map(window_flight::announce);
''', '''        // Its picture before anybody hears of it, or it would be of a window without the tab.
        let last = flight.is_some_and(|asked| asked.last);
        let flight = flight.map(|asked| window_flight::announce(asked.pressed));
        let shot = flight.and_then(|flight| window_flight::shoot(&window, flight));
'''),
    ('''        // The tab is already on its way: the picture never holds it back.
        if let Some(flight) = flight {
            window_flight::prepare(&app, &window, flight);
        }
''', '''        if let (Some(flight), Some(shot)) = (flight, shot) {
            window_flight::cover(&app, shot, flight, last);
        }
'''),
    ('''    use tauri::Manager;
    // Gone from the screen at once: the rest takes a few frames.
''', '''    use tauri::Manager;
    // Its picture is about to fly from here: the window goes from under it, never before.
    #[cfg(target_os = "macos")]
    if let Some(source) = app.get_window(label).and_then(|w| w.ns_window().ok()).map(|w| w as usize).filter(|w| window_flight::is_uncovered(*w)) {
        let (app, space, label) = (app.clone(), space.to_string(), label.to_string());
        std::thread::spawn(move || {
            window_flight::wait_until_covered(source);
            let on_main = app.clone();
            let _ = app.run_on_main_thread(move || close(&on_main, &space, &label));
        });
        return;
    }
    // Gone from the screen at once: the rest takes a few frames.
'''),
])
print('ok')
