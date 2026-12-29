P = 'desktop-tauri/src-tauri/src/window_flight.rs'
s = open(P).read()
def rep(a, b):
    global s
    assert a in s, a[:90]
    s = s.replace(a, b, 1)
def cut(start, end, new):
    global s
    a = s.index(start); b = s.index(end, a)
    s = s[:a] + new + s[b:]

cut('/// The tab waits this long for the picture to be taken.', '/// The picture lies still over', '''/// The tab waits this long for the picture to be taken. One that comes later is
/// still used.
const PICTURE_FIRST: Duration = Duration::from_millis(60);
/// The main window comes forward once the picture is laid, or after this. Raising it
/// keeps the main thread busy for up to 500 ms (measured), and the picture laid after
/// that was the reason of the flights that never were.
const RAISE_LIMIT: Duration = Duration::from_millis(250);
''')
rep('const LANDING_LIMIT: Duration = Duration::from_millis(700);', 'const LANDING_LIMIT: Duration = Duration::from_millis(1000);')
rep('''/// Lay the picture over its window, on the main thread and before the main window is
/// raised, or the torn-off one would sink under it and come back up. A picture that
/// is late is laid when it comes, and its window is kept above until then.
pub(crate) fn cover(app: &tauri::AppHandle, shot: Shot, flight: u64, last: bool) {''', '''/// Lay the picture over its window, then `raise` the main one: the other way round the
/// torn-off window would sink under it and come back up. On the main thread; a picture
/// that is late is laid when it comes, and only the raising waits for it.
pub(crate) fn cover(app: &tauri::AppHandle, shot: Shot, flight: u64, last: bool, raise: impl FnOnce() + Send + 'static) {''')
cut('            laid_over(&app, source, ready, flight, last);\n        } else {', '        std::thread::spawn(move || {\n            std::thread::sleep(LANDING_LIMIT);', '''            laid_over(&app, source, ready, flight, last);
            raise();
            diary::note(flight, "main window up");
        } else {
            UNCOVERED.store(source, Ordering::SeqCst);
            let app = app.clone();
            std::thread::spawn(move || {
                let late = photo.recv_timeout(RAISE_LIMIT).unwrap_or(0);
                let on_main = app.clone();
                let _ = app.run_on_main_thread(move || {
                    laid_over(&on_main, source, late, flight, last);
                    let _ = UNCOVERED.compare_exchange(source, 0, Ordering::SeqCst, Ordering::SeqCst);
                    raise();
                    diary::note(flight, "main window up");
                });
            });
        }
''')
rep('let _ = (app, shot, flight, last, LANDING_LIMIT, COVERED, &READY, &GONE);', '{\n        let _ = (app, shot, flight, last, RAISE_LIMIT, LANDING_LIMIT, COVERED, &READY, &GONE);\n        raise();\n    }')
cut('    /// Above the main window that is about to come forward.', '    /// Lay `photo` exactly over', '')
open(P, 'w').write(s)

def ch(p, pairs):
    t = open(p).read()
    for a, b in pairs:
        assert a in t, (p, a[:90])
        t = t.replace(a, b, 1)
    open(p, 'w').write(t)
ch('desktop-tauri/src-tauri/src/window_spaces.rs', [('''        if let (Some(flight), Some(shot)) = (flight, shot) {
            window_flight::cover(&app, shot, flight, last);
        }
        ensure_window_visible(&win);
''', '''        match (flight, shot) {
            (Some(flight), Some(shot)) => window_flight::cover(&app, shot, flight, last, move || ensure_window_visible(&win)),
            _ => ensure_window_visible(&win),
        }
''')])
ch('client/src/lib/tabFlight.ts', [
    ('const TAB_WAIT_MS = 300;', 'const TAB_WAIT_MS = 500;'),
    ('const HIDDEN_MAX_MS = 900;', 'const HIDDEN_MAX_MS = 1200;'),
])
ch('openspec/specs/layout/WINDOW-10.md', [
    ('- the picture SHALL wait for the tab 700 ms at most, then leave;\n', '- the main window SHALL come forward once the picture is laid, 250 ms after the click at\n  most: raising it first kept the shell busy, and the picture was laid too late to fly;\n- the picture SHALL wait for the tab 1000 ms at most, then leave;\n'),
    ('out of sight 900 ms at most', 'out of sight 1200 ms at most'),
    ('its tab in sight within 900 ms', 'its tab in sight within 1200 ms'),
])
ch('film/tool.swift', [('case "move":', '''case "mode":
  // The largest screen this machine can show, up to 1920 wide.
  let d = CGMainDisplayID()
  let all = (CGDisplayCopyAllDisplayModes(d, nil) as? [CGDisplayMode]) ?? []
  for m in all { print("mode", m.width, m.height, m.refreshRate) }
  if let best = all.filter({ $0.width <= 1920 && $0.height <= 1200 && $0.width >= $0.height }).max(by: { $0.width * $0.height < $1.width * $1.height }) {
    print("set", best.width, best.height, CGDisplaySetDisplayMode(d, best, nil).rawValue)
    // The mode lasts as long as the program that asked for it: stay.
    if a.count > 2 { sleep(UInt32(a[2])!) }
  }
case "move":''')])
ch('film/film.mjs', [
    ("const [W, H, SCALE, HZ] =", "const stretch = spawn(TOOL, ['mode', '1500'], { stdio: ['ignore', 'inherit', 'inherit'] });\nawait sleep(4000);\nconst [W, H, SCALE, HZ] ="),
    ("const MAIN = { w: Math.min(1180, Math.round(W * 0.72))", "// Never under the app's own least width: below 768 it draws the phone's layout.\nconst MAIN = { w: Math.max(860, Math.min(1180, Math.round(W * 0.72)))"),
    ("process.exit(failed.length ? 1 : 0);", "stretch.kill();\nprocess.exit(failed.length ? 1 : 0);"),
])
print('ok')
