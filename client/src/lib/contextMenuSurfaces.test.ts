/**
 * THE RAIL OF CTXMENU-01: whoever takes the right-click away from the system
 * gives back the app's menu, built on the shared cursor menu.
 *
 * Taking the right-click is `preventDefault()` on a `contextmenu`. Done next to
 * an ad-hoc card, it buys a menu without the contract every other one has: no
 * flip at the edges (the file tree placed a GUESSED 200x320 box), no `role`
 * (the space menu was a loose div), no focus to go back to, and a right-click
 * on it opening the system menu on top. Four such menus were found by reading
 * the source; this file is what stops the fifth.
 *
 * The rule, read on the SOURCE with comments stripped: a file that takes the
 * gesture renders `<ContextMenuPortal` (components/Shared/ContextMenuPortal),
 * or names below the file that renders its menu (and that file must), or says
 * why it takes the gesture without opening a menu at all.
 *
 * "Takes the gesture" is any of:
 *  - an inline `onContextMenu={...}` whose body calls `preventDefault`;
 *  - a function whose name says context menu (`handleContextMenu`,
 *    `onContextMenu`, `handleTopicContextMenu`) and whose body does;
 *  - an `addEventListener('contextmenu', ...)` in a file that does.
 *
 * @covers CTXMENU-01 @covers TABSHEET-01 @covers CTXMENU-02
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC = join(import.meta.dir, '..');

const SHARED_MENU = /<ContextMenuPortal\b/;

/**
 * The tab sheet (`components/Shared/TabSheet`) is the shared menu of a TAB
 * (TABSHEET-01): it carries the same contract, and it is accepted for the three
 * surfaces whose tabs open it and for no other file. A hand-rolled menu next
 * to a `<TabSheet` anywhere else is still a hand-rolled menu, and the tabs of
 * the file editor keep the cursor menu.
 */
const TAB_SHEET = /<TabSheet\b/;
const TAB_SHEET_SURFACES = new Set([
  'components/Layout/PaneTabBar.tsx',
  'components/Browser/TopicBrowserWindow.tsx',
  'components/Layout/StandaloneChatGroup.tsx',
]);

/** Does `code`, the source of `file`, render a menu the rule accepts? */
function rendersSharedMenu(file: string, code: string, tabSheetSurfaces: ReadonlySet<string>): boolean {
  return SHARED_MENU.test(code) || (tabSheetSurfaces.has(file) && TAB_SHEET.test(code));
}

/** Files that take the gesture and whose menu is rendered by another file. */
const MENU_RENDERED_BY: Record<string, string> = {
  // The topic row's handler lives in the panel hook; the menu App mounts is this one.
  'hooks/usePanelLifecycle.ts': 'components/Modals/ContextMenu.tsx',
  // The script injected into the embedded page answers the page's right-click;
  // what it saw comes back to the chrome as this menu.
  'components/Browser/paneContextModel.ts': 'components/Browser/PaneContextMenu.tsx',
};

/** Files that take the gesture on purpose and open no menu. Each says why. */
const NO_MENU_ON_PURPOSE: Record<string, string> = {
  'components/Browser/DomCoBrowse.tsx':
    'the right-click is forwarded to the shared remote page, which opens its own',
  'hooks/useTalkGesture.ts':
    'press-and-hold to talk: a long press on touch would otherwise raise the system callout under the finger',
  'lib/contextMenuOrigin.ts':
    'the shared mechanism itself: keyboard opening and the guard on open panels',
};

/**
 * Files that take the gesture and open a menu that is NOT the cursor one. The
 * rail above exists so no ad-hoc menu is born without the shared contract
 * (flip at the edges, a role, focus, no system menu on top); a menu built on
 * the shared Menu primitive already has that contract, so it registers here
 * with its why instead of in the cursor menu's list.
 */
const MENU_NOT_CURSOR: Record<string, string> = {
  // The pencil door (mobile-chrome-feedback A6): the right-click — the mouse's
  // version of the long press — opens the whole add menu, which is the shared
  // Menu primitive (dropdown on desktop, sheet on the phone), not a cursor
  // menu and not an ad-hoc card.
  'components/Shared/PaneAddMenu.tsx': 'the shared add menu on the Menu primitive',
};

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
}

/** The text of the balanced `{...}` block that starts at `open` (an index of `{`). */
function block(code: string, open: number): string {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    const c = code[i];
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return code.slice(open, i + 1);
    }
  }
  return code.slice(open);
}

/** Does this source take the right-click away from the system? */
function takesTheRightClick(code: string): boolean {
  // Inline attribute handlers.
  for (const m of code.matchAll(/onContextMenu=\{/g)) {
    const handler = block(code, m.index! + 'onContextMenu='.length);
    if (handler.includes('=>') && /\bpreventDefault\s*\(/.test(handler)) return true;
  }
  // Named handlers.
  for (const m of code.matchAll(/(?:const|let|function)\s+(\w*[Cc]ontext[Mm]enu\w*)\b/g)) {
    const open = code.indexOf('{', m.index!);
    if (open >= 0 && /\bpreventDefault\s*\(/.test(block(code, open))) return true;
  }
  // DOM listeners.
  return /addEventListener\(\s*['"]contextmenu['"]/.test(code) && /\bpreventDefault\s*\(/.test(code);
}

interface Violation {
  file: string;
  rule: 'takes the right-click without the shared menu' | 'its menu file does not use the shared menu';
}

/** The rule on a set of sources. Pure, so the planted case below proves it bites. */
function rightClickViolations(
  files: Array<{ file: string; text: string }>,
  renderedBy: Record<string, string> = MENU_RENDERED_BY,
  noMenu: Record<string, string> = NO_MENU_ON_PURPOSE,
  tabSheetSurfaces: ReadonlySet<string> = TAB_SHEET_SURFACES,
  menuNotCursor: Record<string, string> = MENU_NOT_CURSOR,
): Violation[] {
  const byFile = new Map(files.map((f) => [f.file, stripComments(f.text)]));
  const out: Violation[] = [];
  for (const [file, code] of byFile) {
    if (!takesTheRightClick(code) || file in noMenu || file in menuNotCursor) continue;
    const menuFile = renderedBy[file];
    if (menuFile !== undefined) {
      if (!SHARED_MENU.test(byFile.get(menuFile) ?? '')) out.push({ file, rule: 'its menu file does not use the shared menu' });
      continue;
    }
    if (!rendersSharedMenu(file, code, tabSheetSurfaces)) out.push({ file, rule: 'takes the right-click without the shared menu' });
  }
  return out;
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' || e.name === 'test' ? [] : sources(path);
    return /\.tsx?$/.test(e.name) && !/\.(test|spec)\.tsx?$/.test(e.name) && !e.name.endsWith('.d.ts') ? [path] : [];
  });
}

function clientSources(): Array<{ file: string; text: string }> {
  // The preview layer (ui/, ui-gallery/) is a self-contained design layer with its own
  // primitives (Menu, Popover, Dialog, Toast, Spinner-like progress) and is held to
  // props-only by check:ui-isolation, so it cannot use the app's shared pieces. Card e12b765a.
  return sources(SRC).filter((path) => !/^ui(-gallery)?\//.test(relative(SRC, path))).map((path) => ({ file: relative(SRC, path), text: readFileSync(path, 'utf8') }));
}

describe('right-click surfaces (CTXMENU-01)', () => {
  test('every file that takes the right-click opens the shared cursor menu', () => {
    expect(rightClickViolations(clientSources())).toEqual([]);
  });

  test('every listed file still exists and still takes the gesture', () => {
    const byFile = new Map(clientSources().map((s) => [s.file, stripComments(s.text)]));
    for (const file of [...Object.keys(MENU_RENDERED_BY), ...Object.keys(NO_MENU_ON_PURPOSE), ...Object.keys(MENU_NOT_CURSOR)]) {
      const code = byFile.get(file);
      // An entry nobody needs is a hole for the next one.
      expect({ file, exists: code !== undefined, takes: takesTheRightClick(code ?? '') }).toEqual({ file, exists: true, takes: true });
    }
    for (const file of Object.keys(MENU_NOT_CURSOR)) {
      // The excuse of this list is the shared primitive: whoever stops
      // rendering it stops deserving the entry.
      expect({ file, primitive: /<Menu\b/.test(byFile.get(file) ?? '') }).toEqual({ file, primitive: true });
    }
    for (const menuFile of Object.values(MENU_RENDERED_BY)) {
      expect({ menuFile, exists: byFile.has(menuFile) }).toEqual({ menuFile, exists: true });
    }
  });

  test('the rule bites: hand-rolled menus are named, the shared one and the pass-through are not', () => {
    const planted = [
      {
        // An inline handler next to a hand-rolled card.
        file: 'components/Planted/InlineHandRolled.tsx',
        text: `export function R() { const [m, setM] = useState(null);
          return <div onContextMenu={(e) => { e.preventDefault(); setM({ x: e.clientX, y: e.clientY }); }}>
            {m && createPortal(<div role="menu" className="fixed glass-surface" />, document.body)}</div>; }`,
      },
      {
        // A named handler, the shape of the old file tree.
        file: 'components/Planted/NamedHandRolled.tsx',
        text: `const handleContextMenu = useCallback((e: React.MouseEvent, path: string) => {
            e.preventDefault(); setPos({ x: e.clientX, y: e.clientY }); }, []);
          export const T = () => <Row onContextMenu={e => handleContextMenu(e, 'a')} />;`,
      },
      {
        // A DOM listener.
        file: 'components/Planted/Listener.tsx',
        text: `useEffect(() => { el.addEventListener('contextmenu', (e) => { e.preventDefault(); open(e); }); }, []);`,
      },
      {
        // A comment naming the shared menu does not count as using it.
        file: 'components/Planted/Commented.tsx',
        text: `// <ContextMenuPortal open />\nexport const C = () => <div onContextMenu={(e) => { e.preventDefault(); show(); }} />;`,
      },
      {
        // Delegated to a menu file that is hand-rolled.
        file: 'hooks/usePlanted.ts',
        text: `const handlePlantedContextMenu = useCallback((e: React.MouseEvent) => { e.preventDefault(); set(e); }, []);`,
      },
      { file: 'components/Planted/PlantedMenu.tsx', text: `export const P = () => createPortal(<div role="menu" />, document.body);` },
      {
        file: 'components/Planted/Fine.tsx',
        text: `export function F() { return <div onContextMenu={(e) => { e.preventDefault(); setM({ x: e.clientX, y: e.clientY }); }}>
          {m && <ContextMenuPortal open x={m.x} y={m.y} onClose={close} />}</div>; }`,
      },
      {
        // Passes the event up without taking it: the native menu is not touched here.
        file: 'components/Planted/PassThrough.tsx',
        text: `export const P = ({ onContextMenu }) => <div onContextMenu={onContextMenu} />;`,
      },
    ];
    expect(rightClickViolations(planted, { 'hooks/usePlanted.ts': 'components/Planted/PlantedMenu.tsx' }, {})).toEqual([
      { file: 'components/Planted/InlineHandRolled.tsx', rule: 'takes the right-click without the shared menu' },
      { file: 'components/Planted/NamedHandRolled.tsx', rule: 'takes the right-click without the shared menu' },
      { file: 'components/Planted/Listener.tsx', rule: 'takes the right-click without the shared menu' },
      { file: 'components/Planted/Commented.tsx', rule: 'takes the right-click without the shared menu' },
      { file: 'hooks/usePlanted.ts', rule: 'its menu file does not use the shared menu' },
    ]);
  });

  test('the tab sheet counts only for the three tab surfaces (TABSHEET-01)', () => {
    const takes = `export function T() { return <div onContextMenu={(e) => { e.preventDefault(); openTabSheet(id, 'commands'); }}>
      <TabSheet sheetKey={id} target={target} /></div>; }`;
    const planted = [
      { file: 'components/Layout/PaneTabBar.tsx', text: takes },
      { file: 'components/Browser/TopicBrowserWindow.tsx', text: takes },
      { file: 'components/Layout/StandaloneChatGroup.tsx', text: takes },
      // Any other file, the file editor's tabs included, needs the cursor menu.
      { file: 'components/Project/EditorTabs.tsx', text: takes },
      { file: 'components/Planted/Elsewhere.tsx', text: takes },
    ];
    expect(rightClickViolations(planted, {}, {})).toEqual([
      { file: 'components/Project/EditorTabs.tsx', rule: 'takes the right-click without the shared menu' },
      { file: 'components/Planted/Elsewhere.tsx', rule: 'takes the right-click without the shared menu' },
    ]);
  });

  test('every tab-sheet surface still exists and still opens the tab sheet', () => {
    const byFile = new Map(clientSources().map((s) => [s.file, stripComments(s.text)]));
    for (const file of TAB_SHEET_SURFACES) {
      const code = byFile.get(file) ?? '';
      expect({ file, takes: takesTheRightClick(code), sheet: TAB_SHEET.test(code) }).toEqual({ file, takes: true, sheet: true });
    }
  });
});


/*
 * THE SECOND RAIL (CTXMENU-02): every OBJECT answers the right-click.
 *
 * 10/12, the owner: «the right button should always be handled well across
 * the whole app». The rail above stops a hand-rolled menu; it says nothing
 * about the ~40 surfaces where a right-click on a notification, a task card in
 * a chat, a device or a job opened the system menu (Back, Reload, Inspect)
 * over a thing that had its own verbs one click away.
 *
 * What is an object, read on the source, per ELEMENT (not per file: a file
 * that already had one menu hid the rows next to it):
 *  - an element with `role="treeitem"`, `role="tab"` or `role="option"`;
 *  - a CLICKABLE CARD: a `div`/`li`/`article`/`tr`/`section` with an
 *    `onClick` that says it is pressable (`role="button"` or `cursor-pointer`);
 *  - the elements of OBJECT_FILES below, the objects a scout found that are
 *    drawn as a plain `<button>` (a notification, a session, a task card), which
 *    no shape can tell from the button that only does one thing.
 * It has its menu when the element itself carries `onContextMenu=` or spreads
 * the shared object menu (`{...xxxMenu.target}` / `{...menuTarget}`,
 * `components/Shared/ObjectMenu`, `WithObjectMenu`). Anything else is either given a menu or
 * named in NOT_AN_OBJECT with the reason a right-click on it has nothing to say.
 */

/** Line-preserving comment strip, so a violation names the real line. */
function stripCommentsKeepLines(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1')
    .replace(/\{\s*\}/g, (m) => m.replace(/[^\n]/g, ' '));
}

interface OpeningTag { name: string; text: string; line: number }

/** The JSX opening tags of `code`, each up to its own `>` (braces balanced, `=>` skipped). */
function openingTags(code: string): OpeningTag[] {
  const out: OpeningTag[] = [];
  for (const m of code.matchAll(/<([a-zA-Z][\w.]*)\b/g)) {
    let depth = 0;
    let i = m.index! + m[0].length;
    for (; i < code.length; i++) {
      const c = code[i];
      if (c === '{') depth++;
      else if (c === '}') depth--;
      else if (c === '>' && depth === 0 && code[i - 1] !== '=') break;
    }
    out.push({ name: m[1], text: code.slice(m.index!, i + 1), line: code.slice(0, m.index!).split('\n').length });
  }
  return out;
}

type ObjectKind = 'treeitem' | 'tab' | 'option' | 'card' | 'object';

function objectKind(tag: OpeningTag): ObjectKind | null {
  const role = /\brole=["'](treeitem|tab|option)["']/.exec(tag.text)?.[1] as ObjectKind | undefined;
  if (role) return role;
  const pressable = /\bonClick=/.test(tag.text) && (/\brole=["']button["']/.test(tag.text) || /\bcursor-pointer\b/.test(tag.text));
  // A control that only looks pressable (a seek bar, a scrollbar) is not a thing.
  if (/\brole=["'](slider|scrollbar|separator)["']/.test(tag.text)) return null;
  return /^(div|li|article|tr|section)$/.test(tag.name) && pressable ? 'card' : null;
}

const HAS_MENU = /\bonContextMenu=|\{\s*\.\.\.(?:\w*[Mm]enu\w*\.target|menuTarget)\s*\}/;

/**
 * Objects drawn as a plain button (or a row of buttons): the file must give
 * at least one element a menu. The scout's list (card 7f4cb1af), by file.
 */
const OBJECT_FILES: Record<string, string> = {
  'components/Sidebar/TopSessionsSection.tsx': 'a heavy session: open, write, copy its id',
  'components/Sidebar/InboxPanel.tsx': 'a notification: open, mark read',
  'components/Sidebar/BellRows.tsx': 'a bell row: open, mark read',
  'components/Sidebar/BellHistory.tsx': 'a past notification: open, copy',
  'components/Sidebar/TopicsMenuItems.tsx': 'a topic in the topics menu: open, copy link',
  'components/Sidebar/DevicesLevel.tsx': 'a device: open, copy its name',
  'components/Sidebar/MachineSecurityMark.tsx': 'a machine row (this computer, a node): its checks, its name',
  'components/Sidebar/AgentsJobsLevel.tsx': 'an agent or a job: open, copy',
  'components/Automations/AutomationsPane.tsx': 'an automation: open, run',
  'components/Features/FeaturesPane.tsx': 'a feature: open, copy',
  'components/Chat/TaskCardStrip.tsx': 'the task of a chat: open task, copy link',
  'components/Chat/SubAgentResultCard.tsx': 'a sub-agent result: open, copy',
  'components/Settings/OrgProjectsSection.tsx': 'a project of the organization',
  'components/Context/ContextSourceRow.tsx': 'a context source',
};

/**
 * Elements that LOOK like objects to the shapes above and are not, keyed by
 * `file#kind`. Each says why a right-click on it has nothing to add.
 */
const NOT_AN_OBJECT: Record<string, string> = {
  // Choices inside a picker that is open: the picker IS the menu, and a choice has one verb, «pick».
  'components/Shared/Select.tsx#option': 'a choice in an open select',
  'components/Shared/CommandPalette.tsx#option': 'a result in the command palette: the palette is itself a list of verbs',
  'components/Board/ProjectPicker.tsx#option': 'a choice in the project picker',
  'components/Board/TaskMetadata.tsx#option': 'a choice in a metadata picker (owner, model, priority)',
  'components/Board/TaskHeader.tsx#option': 'a choice in a header picker',
  'components/Board/FloatingTaskComposer.tsx#option': 'a choice in the composer\'s picker',
  'components/Board/FilterTokenField.tsx#option': 'a suggestion while typing a filter',
  'components/Chat/ChatInput.tsx#option': 'a suggestion while typing a message',
  'components/Chat/FileMentionMenu.tsx#option': 'a file suggestion while typing @',
  'components/Chat/ResumePicker.tsx#option': 'a choice in the resume picker',
  // View switches: a tab of a segmented control is a filter on the pane, not a thing.
  'components/Agents/AgentDetail.tsx#tab': 'the view switch of the agent detail',
  'components/Automations/AutomationsPane.tsx#tab': 'the view switch of the automations pane',
  'components/Features/FeaturesPane.tsx#tab': 'the view switch of the features pane',
  'components/Sidebar/AgentsJobsLevel.tsx#tab': 'the view switch of agents and jobs',
  'components/Sidebar/InboxPanel.tsx#tab': 'the view switch of the inbox',
  // TABPOS-05 (feat/closed-row-archive-shift) moves these rows onto DoorRow,
  // which carries the column's shared menu; drop the three entries when it lands.
  'components/Sidebar/AgentsRow.tsx#treeitem': 'given its menu by DoorRow in TABPOS-05',
  'components/Sidebar/AutomationsRow.tsx#treeitem': 'given its menu by DoorRow in TABPOS-05',
  'components/Sidebar/SystemRow.tsx#treeitem': 'given its menu by DoorRow in TABPOS-05',
};

/** Listed entries that TABPOS-05 removes from main on its own: not checked for staleness. */
const LANDS_ELSEWHERE = new Set([
  'components/Sidebar/AgentsRow.tsx#treeitem',
  'components/Sidebar/AutomationsRow.tsx#treeitem',
  'components/Sidebar/SystemRow.tsx#treeitem',
]);

interface ObjectViolation { at: string; kind: ObjectKind }

/** The rule on a set of sources. Pure, so the planted case proves it bites. */
function objectsWithoutMenu(
  files: Array<{ file: string; text: string }>,
  objectFiles: Record<string, string> = OBJECT_FILES,
  notAnObject: Record<string, string> = NOT_AN_OBJECT,
): ObjectViolation[] {
  const out: ObjectViolation[] = [];
  for (const { file, text } of files) {
    if (!file.endsWith('.tsx')) continue;
    const tags = openingTags(stripCommentsKeepLines(text));
    for (const tag of tags) {
      const kind = objectKind(tag);
      if (!kind || HAS_MENU.test(tag.text) || `${file}#${kind}` in notAnObject) continue;
      out.push({ at: `${file}:${tag.line}`, kind });
    }
    if (file in objectFiles && !tags.some((t) => HAS_MENU.test(t.text))) out.push({ at: file, kind: 'object' });
  }
  return out;
}

describe('every object answers the right-click (CTXMENU-02)', () => {
  test('no object of the app is left with the system menu', () => {
    expect(objectsWithoutMenu(clientSources())).toEqual([]);
  });

  test('every exemption and every listed object file still means something', () => {
    const byFile = new Map(clientSources().map((s) => [s.file, stripCommentsKeepLines(s.text)]));
    for (const key of Object.keys(NOT_AN_OBJECT)) {
      if (LANDS_ELSEWHERE.has(key) && !byFile.has(key.split('#')[0])) continue;
      const [file, kind] = key.split('#');
      const kinds = openingTags(byFile.get(file) ?? '').map(objectKind);
      // An exemption nobody needs is a hole for the next object.
      expect({ key, matches: kinds.includes(kind as ObjectKind) }).toEqual({ key, matches: true });
    }
    for (const file of Object.keys(OBJECT_FILES)) {
      expect({ file, exists: byFile.has(file) }).toEqual({ file, exists: true });
    }
  });

  test('the rule bites: a row, a tab, a card and a listed button without a menu are named', () => {
    const planted = [
      { file: 'components/Planted/Row.tsx', text: `export const R = () => <div role="treeitem" onClick={open}>x</div>;` },
      { file: 'components/Planted/Tab.tsx', text: `export const T = () => <button role="tab" onClick={go}>x</button>;` },
      { file: 'components/Planted/Card.tsx', text: `export const C = () => (\n  <div role="button" onClick={(e) => { e.stopPropagation(); open(); }} className="rounded">x</div>);` },
      { file: 'components/Planted/Li.tsx', text: `export const L = () => <li onClick={() => open(i)} className="cursor-pointer">x</li>;` },
      { file: 'components/Planted/Listed.tsx', text: `export const B = () => <button onClick={open}>a session</button>;` },
      // A comment naming the menu does not give one.
      { file: 'components/Planted/Commented.tsx', text: `// {...rowMenu.target}\nexport const R = () => <div role="option" onClick={pick}>x</div>;` },
      // These are fine: their own handler, the shared object menu, the render-prop form, an exemption.
      { file: 'components/Planted/Own.tsx', text: `export const R = () => <div role="treeitem" onContextMenu={openMenu} onClick={open}>x</div>;` },
      { file: 'components/Planted/Shared.tsx', text: `export const R = () => <div role="button" {...cardMenu.target} onClick={open}>x{cardMenu.menu}</div>;` },
      { file: 'components/Planted/Prop.tsx', text: `export const R = () => <WithObjectMenu items={i} label="x">{(menuTarget) => <li {...menuTarget} role="option" onClick={pick}>x</li>}</WithObjectMenu>;` },
      { file: 'components/Planted/Picker.tsx', text: `export const P = () => <button role="option" onClick={pick}>x</button>;` },
      // A seek bar looks pressable and is a control, not a thing.
      { file: 'components/Planted/Seek.tsx', text: `export const S = () => <div role="slider" onClick={seek} className="cursor-pointer" />;` },
      // A plain button is not an object unless its file is listed.
      { file: 'components/Planted/Plain.tsx', text: `export const B = () => <button onClick={save}>Save</button>;` },
    ];
    expect(objectsWithoutMenu(planted, { 'components/Planted/Listed.tsx': 'a session' }, { 'components/Planted/Picker.tsx#option': 'a choice' })).toEqual([
      { at: 'components/Planted/Row.tsx:1', kind: 'treeitem' },
      { at: 'components/Planted/Tab.tsx:1', kind: 'tab' },
      { at: 'components/Planted/Card.tsx:2', kind: 'card' },
      { at: 'components/Planted/Li.tsx:1', kind: 'card' },
      { at: 'components/Planted/Listed.tsx', kind: 'object' },
      { at: 'components/Planted/Commented.tsx:2', kind: 'option' },
    ]);
  });
});
