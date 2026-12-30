P = 'desktop-tauri/src-tauri/src/window_flight.rs'
s = open(P).read()
def rep(a, b, n=1):
    global s
    assert a in s, a[:90]
    s = s.replace(a, b, n)
def cut(start, end, new):
    global s
    a = s.index(start); b = s.index(end, a)
    s = s[:a] + new + s[b:]

rep('const LEFT_BEHIND: Duration = Duration::from_millis(2500);', 'const LEFT_BEHIND: Duration = Duration::from_millis(4000);')
rep('''/// where the tab went; a window waits this long at most for its picture to close.
''', '''/// where the tab went.
''')
rep('''/// Two frames: the picture''', '''/// A window whose picture is flying waits this long at most to close.
const CLOSE_LIMIT: Duration = Duration::from_millis(2000);
/// The first panel an app makes costs its main thread 270 to 450 ms (measured), the
/// next ones 10 to 25. The first is made this long after a window is torn off, when
/// it has settled, and not at the click that brings it back.
const REHEARSE_AFTER: Duration = Duration::from_millis(1500);
/// Two frames: the picture''')
cut('/// The window whose picture is not there yet: it must not close before.', '/// A picture being taken of a window.', '''/// The window whose picture is being taken or is on its way. Its page has nothing
/// left and asks to close it, and closing keeps the main thread busy just while the
/// picture flies: the main window could not draw the chat under it.
#[cfg(target_os = "macos")]
static HELD: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

#[cfg(target_os = "macos")]
fn let_go() {
    HELD.store(0, Ordering::SeqCst);
}

/// A window has been torn off: make the first panel now, seen by nobody.
pub(crate) fn rehearse(app: &tauri::AppHandle) {
    #[cfg(target_os = "macos")]
    {
        static DONE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
        if DONE.swap(true, Ordering::SeqCst) {
            return;
        }
        let app = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(REHEARSE_AFTER);
            let _ = app.run_on_main_thread(|| {
                let _ = super::no_abort("window_flight_rehearse", || {
                    unsafe { picture::rehearse() };
                    Ok(())
                });
            });
        });
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, REHEARSE_AFTER, CLOSE_LIMIT);
}

''')
rep('pub(crate) fn shoot(from: &tauri::Window, flight: u64) -> Option<Shot> {', 'pub(crate) fn shoot(from: &tauri::Window, flight: u64, last: bool) -> Option<Shot> {')
rep('''        let (tx, photo) = std::sync::mpsc::channel();
''', '''        HELD.store(if last { source } else { 0 }, Ordering::SeqCst);
        let (tx, photo) = std::sync::mpsc::channel();
''')
rep('let _ = (from, flight, PICTURE_FIRST);', 'let _ = (from, flight, last, PICTURE_FIRST);')
rep('            UNCOVERED.store(source, Ordering::SeqCst);\n', '')
rep('                    let _ = UNCOVERED.compare_exchange(source, 0, Ordering::SeqCst, Ordering::SeqCst);\n', '')
rep('''                    if unsafe { picture::remove_unflown(flight) } {
                        diary''', '''                    if unsafe { picture::remove_unflown(flight) } {
                        let_go();
                        diary''')
rep('''    if !laid {
        GONE.store(flight, Ordering::SeqCst);
''', '''    if !laid {
        let_go();
        GONE.store(flight, Ordering::SeqCst);
''')
cut('/// Called by a window about to close, off the main thread', '/// The picture can still be on its way', '''/// Is this window waiting for its picture to be over?
#[cfg(target_os = "macos")]
pub(crate) fn is_held(source: usize) -> bool {
    source != 0 && HELD.load(Ordering::SeqCst) == source
}

/// Off the main thread, before closing a held window.
#[cfg(target_os = "macos")]
pub(crate) fn wait_for_flight(source: usize) {
    let asked = std::time::Instant::now();
    while is_held(source) {
        if asked.elapsed() > CLOSE_LIMIT {
            let_go();
        }
        std::thread::sleep(Duration::from_millis(8));
    }
}

''')
rep('''        picture::remove_unflown(flight);
        diary::close(flight, "no flight: the tab is out of sight");
''', '''        picture::remove_unflown(flight);
        let_go();
        diary::close(flight, "no flight: the tab is out of sight");
''')
rep('''                unsafe { picture::remove(flight) };
''', '''                unsafe { picture::remove(flight) };
                let_go();
''')
rep('''    /// This flight is over. A newer one''', '''    pub unsafe fn rehearse() {
        let away = NSRect::new(NSPoint::new(-20000.0, -20000.0), NSSize::new(64.0, 64.0));
        let panel = new_panel(away);
        if panel == nil {
            return;
        }
        let _: () = msg_send![panel, setAlphaValue: 0.0f64];
        let _: () = msg_send![panel, orderFrontRegardless];
        let _: () = msg_send![class!(CATransaction), flush];
        let _: () = msg_send![panel, orderOut: nil];
        let _: () = msg_send![panel, close];
        let _: () = msg_send![panel, release];
    }

    /// This flight is over. A newer one''')
open(P, 'w').write(s)

def ch(p, pairs):
    t = open(p).read()
    for a, b in pairs:
        assert a in t, (p, a[:90])
        t = t.replace(a, b, 1)
    open(p, 'w').write(t)
ch('desktop-tauri/src-tauri/src/window_spaces.rs', [
    ('window_flight::shoot(&window, flight)', 'window_flight::shoot(&window, flight, last)'),
    ('    // Its picture is about to fly from here: the window goes from under it, never before.\n', '    // Its picture is flying, and it is out of sight already: closing it can wait.\n'),
    ('window_flight::is_uncovered(*w)', 'window_flight::is_held(*w)'),
    ('window_flight::wait_until_covered(source)', 'window_flight::wait_for_flight(source)'),
])
t = open('desktop-tauri/src-tauri/src/window_chrome.rs').read()
i = t.index('                register_ui_webview(&win, &label);', t.index('pub(crate) async fn window_detach_space'))
line = '                register_ui_webview(&win, &label);\n'
t = t[:i] + line + '                window_flight::rehearse(&app_for_main);\n' + t[i + len(line):]
open('desktop-tauri/src-tauri/src/window_chrome.rs', 'w').write(t)
ch('client/src/lib/tabFlight.ts', [('const CONTENT_WAIT_MS = 350;', 'const CONTENT_WAIT_MS = 450;')])
ch('openspec/specs/layout/WINDOW-10.md', [
    ('of an opening chat, for 350 ms at most', 'of an opening chat, for 450 ms at most'),
    ('''  sets off, and SHALL NOT be drawn empty;
''', '''  sets off, SHALL NOT be drawn empty, and SHALL close when the flight is over: closing it
  meanwhile kept the main window from drawing the chat;
'''),
])
print('ok')
