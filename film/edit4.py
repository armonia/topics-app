def ch(p, pairs):
    t = open(p).read()
    for a, b in pairs:
        assert a in t, (p, a[:90])
        t = t.replace(a, b, 1)
    open(p, 'w').write(t)

P = 'desktop-tauri/src-tauri/src/window_flight.rs'
ch(P, [
    ("/// The window whose picture is not there yet: it must not close before.\n", "/// The window whose picture is not there yet: it must not close before.\n#[cfg(target_os = \"macos\")]\n"),
    ("    source: usize,\n    #[cfg(target_os = \"macos\")]\n    number: u32,\n", "    source: usize,\n"),
    ("Some(Shot { source, number, photo, ready })", "Some(Shot { source, photo, ready })"),
    ("let Shot { source, number: _, photo, ready } = shot;", "let Shot { source, photo, ready } = shot;"),
    ("pub(crate) fn wait_until_covered", "#[cfg(target_os = \"macos\")]\npub(crate) fn wait_until_covered"),
    ("pub(crate) fn is_uncovered", "#[cfg(target_os = \"macos\")]\npub(crate) fn is_uncovered"),
])

ch('client/src/lib/windowTabs.ts', [
    ("export const SHOW_PANE_EVENT", "/** What the shell needs to show the way back: when the person asked (ms since\n *  1970), and whether it was the last tab, so that its window goes with it. */\nexport interface FlightAsked { pressed: number; last: boolean }\n\nexport const SHOW_PANE_EVENT"),
    ("flight: number | null = null)", "flight: FlightAsked | null = null)"),
    ("show the way there, and when it was asked; an app that cannot\n *  takes no notice.", "show the way there; an app that cannot takes no notice."),
    ('''  beginNativeViewMovesToAnotherWindow();
  void showPaneInWindow('main', paneId, true, null, prefersReducedMotion() ? null : Date.now())''', '''  const pressed = Date.now();
  const { panes, spaces, groups } = usePaneStore.getState();
  const here = resolvePaneSpace(panes[paneId], spaces);
  const last = (groups['group:default']?.paneIds ?? []).every((id) => id === paneId || resolvePaneSpace(panes[id], spaces) !== here);
  beginNativeViewMovesToAnotherWindow();
  void showPaneInWindow('main', paneId, true, null, prefersReducedMotion() ? null : { pressed, last })'''),
])

ch('client/src/hooks/useWindowTabs.ts', [
    ('''        // Counted before the tab leaves its group, and answered once it is drawn.
        const from = resolvePaneSpace(s.panes[paneId], s.spaces);
        if (flight) void landFlight(flight, paneId, isWindowSpace(from) && membersOf(from).every((id) => id === paneId));
''', '''        // Answered once the tab is drawn.
        if (flight) void landFlight(flight, paneId);
'''),
])

s = open('client/src/lib/tabFlight.ts').read()
def rep(a, b):
    global s
    assert a in s, a[:80]
    s = s.replace(a, b, 1)
rep('''const LOOK_EVERY_MS = 15;
''', '''const LOOK_EVERY_MS = 15;
/** The picture waits this long for the conversation to take the place of the grey
 *  rows of an opening chat: it must come down on what is really there. */
const CONTENT_WAIT_MS = 350;
''')
rep('''/** The tab stays out of sight for this long at most, whatever the shell does. */
const HIDDEN_MAX_MS = 600;
''', '''/** The tab stays out of sight for this long at most, whatever the shell does. */
const HIDDEN_MAX_MS = 900;
''')
rep('''/** Not by frames:''', '''const isGrey = () => [...document.querySelectorAll('[data-testid="chat-skeleton"]')].some(inSight);

/** Not by frames:''')
rep('''/** `empties`: it was the last tab of the window it comes from. */
export async function landFlight(flight: number, paneId: string, empties: boolean)''', '''export async function landFlight(flight: number, paneId: string)''')
rep('''  if (tab) seen.tab = Date.now();
  tab ??= tabInFront();
''', '''  if (tab) seen.tab = Date.now();
  const drawn = performance.now();
  while (isGrey() && performance.now() - drawn < CONTENT_WAIT_MS) await pause(LOOK_EVERY_MS);
  seen[isGrey() ? 'still grey' : 'content'] = Date.now();
  tab = look() ?? tab ?? tabInFront();
''')
rep('''    empties,
    seen,''', '''    seen,''')
open('client/src/lib/tabFlight.ts', 'w').write(s)

ch('client/src/App.tsx', [
    ('''          openPanels={visiblePanels}
          focusedPanelId={focusedPanelId}''', '''          openPanels={shownPanels}
          focusedPanelId={focusedPanelId}'''),
    ('''  // ⌘T, ⌘N and the header's «+»: the field''', '''  // A torn-off window that has given up its last tab is about to close: it keeps
  // showing that tab until it does, never the welcome of an empty app (WINDOW-10).
  const lastPanels = useRef(visiblePanels);
  if (visiblePanels.length > 0) lastPanels.current = visiblePanels;
  const shownPanels = isWindowSpace(spaceWindowId()) ? lastPanels.current : visiblePanels;

  // ⌘T, ⌘N and the header's «+»: the field'''),
])

p = 'tests/e2e/window-reattach-flight.spec.ts'
ch(p, [
    ('flight?: boolean }', 'flight?: unknown }'),
    ('{ flight: number; empties: boolean; to:', '{ flight: number; to:'),
    ('async function expectLanding(main: Page, id: string, empties: boolean, slack = 2) {', 'async function expectLanding(main: Page, id: string, slack = 2) {'),
    ('const { flight, to, motion, empties: said } = told.at(-1)!;', 'const { flight, to, motion } = told.at(-1)!;'),
    ('expect({ flight, said, motion }).toEqual({ flight: FLIGHT, said: empties, motion:', 'expect({ flight, motion }).toEqual({ flight: FLIGHT, motion:'),
])
t = open(p).read()
t = t.replace('expectLanding(main, homeIds(kind), true, ', 'expectLanding(main, homeIds(kind), ').replace('expectLanding(main, id, true, 80)', 'expectLanding(main, id, 80)').replace('expectLanding(main, looseId, false)', 'expectLanding(main, looseId)')
open(p, 'w').write(t)
print('ok')
