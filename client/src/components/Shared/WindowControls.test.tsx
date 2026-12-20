/**
 * The three Windows window commands: WHERE they come out and IN WHICH ORDER.
 *
 * Reported from a Windows build (board card 7aff3fd9): the window commands
 * "should come out of the Topics button like on the Mac and not there", "there"
 * being the far end of the same row, next to search and "+". Two systems, two
 * places, and whoever moves between them has to relearn where a window closes.
 *
 * What no compiler checks, and what a reader of the diff would call cosmetic:
 * 1. THE ORDER IS THE MAC'S: close, minimise, maximise. Under the Mac's anchor,
 *    the Windows 11 order would put close exactly where the Mac minimises.
 * 2. THEY ARE OUT OF THE FLOW. The chrome row is `h-10` and derives its height
 *    from its own buttons: three cells in the flow can push the title, make the
 *    row taller, or (measured, and it is why they were moved once already)
 *    reserve their width while switched off and push the bell underneath.
 * 3. THEY ARE MOUNTED ON THE TOPICS BUTTON. The component can be perfect and
 *    mounted in the wrong place, which is precisely the defect being fixed.
 *
 * @covers WINCTL-01
 *
 * Geometry in pixels (that 12px is really 12px on screen) needs layout, and
 * layout needs a browser: it belongs to the Windows harness in
 * `tests/manual/ui12-windows.js`, not here.
 */
import { describe, test, expect, beforeAll, afterAll, mock } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readTauriShellSource } from '../../../../tests/helpers/tauri-shell-source';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ComponentType } from 'react';
import {
  TRAFFIC_LIGHTS_WIDTH_PX, TRAFFIC_LIGHT_DOT_PX, TRAFFIC_LIGHT_GAP_PX, WINDOW_CONTROLS_INSET_PX, CONTENT_CHROME_INSET_PX, CONTENT_CHROME_INSET_PROPERTY,
} from '../../lib/shell/windowControlsGeometry';
import { CHROME_BAR_H, CHROME_BAR_PHONE_H, CHROME_ROW_SIDE_PX, ROW_INSET } from '../../lib/selectionStyles';

// ONE EXPORT IS OVERRIDDEN, and the rest of the facade is left ALONE. Faking the
// host is not enough: `isTauriWindows` is a module CONSTANT, computed the first
// time `lib/shell` is evaluated, and in a full `test:unit` run four other files
// import that module before this one (`windowAwake`, `useRemoteBrowser.leak`,
// `useTauriBrowser.polls`, `notificationPermission`). By then the constant is
// already `false` and the component renders nothing: the file passed on its own
// and failed in the suite, which is how it reached CI green-here-red-there twice.
//
// The spread is not decoration. `mock.module` REPLACES the module, so stubbing it
// with a single key made every other importer fail with «Export named 'isTauri'
// not found» - measured, four reds in the same run. Only the one export this file
// needs to lie about is overridden.
// The exports NAMED ONE BY ONE, and taken BEFORE the mock. Not a namespace
// spread: an `import()` whose result does not land in a destructuring is OPAQUE
// to knip, which from there on calls every export of that module used - and
// `check:deadcode-blindspots` refuses exactly that. Naming all five is also what
// lets the `afterAll` put the WHOLE module back: whatever is missing here would
// come back `undefined` for every file that runs after.
const { detectShell, shellKind, isTauri, isDesktop, isTauriWindows } = await import('../../lib/shell');
const realShell = { detectShell, shellKind, isTauri, isDesktop, isTauriWindows };
mock.module('../../lib/shell', () => ({ ...realShell, isTauriWindows: true }));

let WindowControls: ComponentType<{ visible: boolean }>;

beforeAll(async () => {
  // Destructured on purpose: `(await import(…)).member` makes the module OPAQUE
  // to knip, which then reports every export of it as used - exactly the blind
  // spot `check:deadcode-blindspots` refuses.
  const { WindowControls: Loaded } = await import('./WindowControls');
  WindowControls = Loaded;
});

// `mock.module` is process-wide, so the override would follow this file into
// every later one. `shortcutLabel.ts` reads the same export, and its test is on
// its way in: leaving `isTauriWindows` stuck on `true` would make that file pass
// or fail depending on which order bun happened to pick.
// `mock.restore()` ALONE is not enough: it takes back spies, not a
// `mock.module`. Measured on another pair of files - the second one was still
// being handed the first one's fake module. The real undo is rewriting the
// registry with the real one.
afterAll(() => {
  mock.module('../../lib/shell', () => realShell);
  mock.restore();
});

const order = (html: string) =>
  (html.match(/data-testid="win-(close|minimize|maximize)"/g) || [])
    .map((m) => m.replace(/.*win-/, '').replace('"', ''));

describe('WindowControls on Windows', () => {
  test('same items as the Mac, in the same order: close, minimise, maximise', () => {
    expect(order(renderToStaticMarkup(<WindowControls visible />))).toEqual([
      'close',
      'minimize',
      'maximize',
    ]);
  });

  test('out of the flow, anchored 6px into the Topics button', () => {
    const html = renderToStaticMarkup(<WindowControls visible />);
    const root = html.slice(0, html.indexOf('<button'));
    expect(root).toContain('absolute');
    expect(root).toContain('left-1.5');
    // `w-0` was the old dodge for a group that DID take part in the flow. An
    // absolute box reserves nothing, so if that class comes back it means the
    // group is back in the row.
    expect(root).not.toContain('w-0');
  });

  test('switched off it is invisible, unclickable and out of the Tab order', () => {
    const html = renderToStaticMarkup(<WindowControls visible={false} />);
    expect(html).toContain('opacity-0');
    expect(html).toContain('pointer-events-none');
    expect(html).toContain('aria-hidden="true"');
    expect(html).not.toContain('tabindex="0"');
  });
});

describe('where they are mounted', () => {
  const app = () => readFileSync(join(import.meta.dir, '..', '..', 'app', 'SidebarHeader.tsx'), 'utf8');

  test('inside the Topics button wrapper, which is the positioning context', () => {
    const s = app();
    const wrapper = s.indexOf('ref={topicsMenuRef}');
    const mount = s.indexOf('<WindowControls visible />');
    expect(wrapper).toBeGreaterThan(-1);
    expect(mount).toBeGreaterThan(wrapper);
    // The wrapper closes right after the mount: no other block between them, so
    // the commands cannot drift back to the end of the row unnoticed.
    expect(s.slice(mount).indexOf('</div>')).toBeLessThan(200);
    // THE THREE CLASSES, one at a time and not as one literal string: pinning
    // the whole `className` made this test fail on a class ADDED next to them,
    // which is not what it is here to catch. Each one is load-bearing and each
    // is the kind a tidy-up drops — `app-no-drag` (the row is a drag region,
    // this island is not), `relative` (the commands are absolute inside it) and
    // `min-w-0`, without which this flex child never goes below its content:
    // the label stops truncating, the left group grows past its share and, the
    // row being `justify-between`, it runs INTO the notification bell. Measured
    // on CI 2026-08-31: bell at 113-141 with the Search button painted over it
    // at 127-184, so a click on the bell opened Search.
    const tag = s.slice(s.lastIndexOf('<div', wrapper), wrapper);
    for (const c of ['app-no-drag', 'relative', 'min-w-0']) expect(tag).toContain(c);
  });

  test('the "Topics" label sits next to them, with the inset of its own system', () => {
    expect(app()).toContain(
      "windowChrome === 'mac' ? TITLE_INSET_WITH_CONTROLS_MAC : windowChrome === 'windows' ? TITLE_INSET_WITH_CONTROLS_WINDOWS",
    );
  });
});

/**
 * THE ROOM BETWEEN THE TWO GROUPS, which is a number and not an impression.
 *
 * The commands are absolute on Windows and native on the Mac: they reserve
 * nothing, so what keeps them off the word is an inset DECLARED per system.
 * These facts are what the declaration is computed from: change a cell size,
 * a dot, a gap or the anchor and the arithmetic has to be redone here first.
 * The Mac's anchor and pitch are ALSO pinned in Rust (`LEFT_INSET`, `PITCH` in
 * `desktop-tauri/src-tauri/src/lib.rs`), which is why the numbers are asserted
 * as literals and not only against each other.
 */
describe('the reserved room', () => {

  test('the Rust shell pins the same anchor and pitch', () => {
    const rs = readTauriShellSource();
    expect(rs).toContain(`const LEFT_INSET: f64 = ${WINDOW_CONTROLS_INSET_PX}.0;`);
    expect(rs).toContain(`const PITCH: f64 = ${TRAFFIC_LIGHT_DOT_PX + TRAFFIC_LIGHT_GAP_PX}.0;`);
  });

  // The lights centre on the client's top row, whose height the client sends
  // (`setTrafficLightsRow`). The shell's default is the row a client that
  // predates the argument draws, and both rows the client sends must pass the
  // shell's range check, or the lights stay on the wrong row with no error.
  test('the Rust shell centres on the rows the client draws', () => {
    const rs = readTauriShellSource();
    expect(rs).toContain(`static TRAFFIC_LIGHTS_ROW_PX: AtomicU32 = AtomicU32::new(${CHROME_BAR_H});`);
    expect(rs).toContain(`const TRAFFIC_LIGHT_DOT: f64 = ${TRAFFIC_LIGHT_DOT_PX}.0;`);
    const range = rs.match(/row\.filter\(\|px\| \((\d+)\.\.=(\d+)\)\.contains\(px\)\)/);
    expect(range).not.toBeNull();
    for (const row of [CHROME_BAR_H, CHROME_BAR_PHONE_H, CHROME_ROW_SIDE_PX]) {
      expect(row).toBeGreaterThanOrEqual(Number(range![1]));
      expect(row).toBeLessThanOrEqual(Number(range![2]));
    }
  });


  test('the title wrapper reserves it whenever the commands are on screen', () => {
    const s = readFileSync(join(import.meta.dir, '..', '..', 'app', 'SidebarHeader.tsx'), 'utf8');
    expect(s).toContain("windowChrome === 'mac' ? TITLE_INSET_WITH_CONTROLS_MAC");
    expect(s).toContain("windowChrome === 'windows' ? TITLE_INSET_WITH_CONTROLS_WINDOWS");
    // Not conditioned on a menu: the commands are permanent now, so is the room.
    expect(s).not.toContain('showTopicsMenu ? TITLE_INSET_WITH_CONTROLS');
  });
});

/**
 * THE CONTENT'S ROOM AND ITS CLOCK. When the sidebar collapses the content's
 * top bar slides under the native lights; it keeps 70px (lights + one
 * ROW_INSET) and eases that padding on the SAME 200ms ease as the slide. The
 * equality is the whole guarantee, and no compiler checks a CSS duration
 * against a TS constant: this does.
 */
describe('the room the content keeps under the lights', () => {
  const css = () => readFileSync(join(import.meta.dir, '..', '..', 'index.css'), 'utf8');
  const hook = () => readFileSync(join(import.meta.dir, '..', '..', 'hooks', 'useSidebarFlipPush.ts'), 'utf8');

  test('lights, anchor and one ROW_INSET of air: 70', () => {
    expect(CONTENT_CHROME_INSET_PX).toBe(WINDOW_CONTROLS_INSET_PX + TRAFFIC_LIGHTS_WIDTH_PX + ROW_INSET);
    expect(CONTENT_CHROME_INSET_PX).toBe(70);
  });

  test('the padding eases on the same clock as the slide', () => {
    const slideMs = Number(hook().match(/const SLIDE_MS = (\d+);/)?.[1]);
    expect(slideMs).toBe(200);
    const rule = css().match(/\.content-chrome-inset\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(rule).toContain(`padding-left ${slideMs}ms ease`);
    expect(rule).toContain(`left ${slideMs}ms ease`);
    expect(css()).toContain(`transition: width ${slideMs}ms ease, transform ${slideMs}ms ease`);
  });

  test('the property is set on #main-content and read only by the toggle cell', () => {
    const s = readFileSync(join(import.meta.dir, '..', '..', 'App.tsx'), 'utf8');
    expect(s).toContain(`[${'CONTENT_CHROME_INSET_PROPERTY'} as string]:`);
    expect(s).toContain("const contentChromeInset = windowChrome === 'mac' && sidebarCollapsed && !isMobile");
    // Twice on purpose: the floating toggle is a SIBLING of #main-content.
    expect(s.split('[CONTENT_CHROME_INSET_PROPERTY as string]: contentChromeInset').length - 1).toBe(2);
    const group = readFileSync(
      join(import.meta.dir, '..', 'Layout', 'StandaloneChatGroup.tsx'),
      'utf8',
    );
    expect(group).toContain("onToggleSidebar ? { paddingLeft: `var(${CONTENT_CHROME_INSET_PROPERTY}, 0px)` } : undefined");
    expect(CONTENT_CHROME_INSET_PROPERTY).toBe('--content-chrome-inset');
  });
});
