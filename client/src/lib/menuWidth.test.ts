/**
 * THE RAIL OF MENU-01: a menu takes its width from the one scale (`MENU_WIDTH`)
 * and no call site writes a number again.
 *
 * Read on the SOURCE: the props of every tag that opens a menu carry no
 * `minWidth`/`maxWidth`, no width class and no literal, and the wide roles stay
 * with the surfaces they were declared for.
 *
 * @covers MENU-01
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MENU_WIDTH, POPOVER_MARGIN, menuWidthCss, menuWidthPx } from './popoverStyles';

const SRC = join(import.meta.dir, '..');
const MENU_TAG = /<(Menu|ContextMenuPortal|DropdownPortal|SubmenuItem|PresencePopover|Select)(?=[\s>])/g;

/** Who may take a role that is not a menu's. */
const EXCEPTIONS: Array<{ role: RegExp; owner: string }> = [
  { role: /\bwidth=["{']+table\b/, owner: 'components/Board/KanbanBoardPane.tsx' },
  { role: /\bwidth=["{']+sheet\b/, owner: 'components/Settings/HomePanel.tsx' },
  { role: /\bwidth=["{']+viewer\b/, owner: 'components/Board/TaskFiles.tsx' },
  { role: /\bwidth=\{[^}]*(\{\s*anchor\b|\bsize\b)/, owner: 'components/Shared/Select.tsx' },
  { role: /\bwidth=\{[^}]*\{\s*field:/, owner: 'components/Shared/SuggestionMenu.tsx' },
  { role: /\bwidth=\{\{\s*card\b/, owner: 'components/Board/SessionPeek.tsx' },
  { role: /\bwidth=\{\{\s*sidebar\b/, owner: 'components/System/SystemNoticeBar.tsx' },
];

/** The end of the opening tag at `from`, skipping `>` inside braces. */
function tagEnd(code: string, from: number): number {
  let depth = 0;
  for (let i = from; i < code.length; i++) {
    if (code[i] === '{') depth++;
    else if (code[i] === '}') depth--;
    else if (code[i] === '>' && depth === 0) return i;
  }
  return code.length;
}

/** The tag's own props: what sits in a nested element (`tail={<span …>}`) is not the menu's. */
function ownProps(tag: string): string {
  return tag[0] + tag.slice(1).replace(/<\w[\s\S]*?>/g, '');
}

function widthViolations(file: string, code: string): string[] {
  const found: string[] = [];
  for (const m of code.matchAll(MENU_TAG)) {
    const tag = ownProps(code.slice(m.index, tagEnd(code, m.index + m[0].length)));
    const at = `${file}:${code.slice(0, m.index).split('\n').length} <${m[1]}>`;
    if (/\b(min|max)Width=/.test(tag)) found.push(`${at} writes minWidth/maxWidth`);
    if (/\bwidth=(\{\s*\d|"\d)/.test(tag)) found.push(`${at} writes a number`);
    // A `Select` puts its className on the trigger, which is a field of a form.
    if (m[1] !== 'Select' && /className=[^\n]*[\s"'`](min-|max-)?w-[\d[]/.test(tag)) found.push(`${at} writes a width class`);
    for (const { role, owner } of EXCEPTIONS) {
      if (file !== owner && role.test(tag)) found.push(`${at} takes the role of ${owner}`);
    }
  }
  return found;
}

const files = (readdirSync(SRC, { recursive: true }) as string[])
  .map((f) => f.replaceAll('\\', '/'))
  .filter((f) => f.endsWith('.tsx') && !f.includes('.test.'));

describe('MENU-01: one scale of menu widths', () => {
  test('no menu in the app writes its own width', () => {
    expect(files.length).toBeGreaterThan(300);
    expect(files.flatMap((f) => widthViolations(f, readFileSync(join(SRC, f), 'utf8')))).toEqual([]);
  });

  test('every menu a row of the sidebar opens has the one width of a row', () => {
    const cursor = files.filter((f) => f.startsWith('components/Sidebar/') || f === 'components/Modals/ContextMenu.tsx');
    const others = cursor.flatMap((f) => {
      const code = readFileSync(join(SRC, f), 'utf8');
      return [...code.matchAll(/<ContextMenuPortal(?=[\s>])/g)]
        .filter((m) => !/\bwidth="row"/.test(code.slice(m.index, tagEnd(code, m.index + m[0].length))))
        .map((m) => `${f}:${code.slice(0, m.index).split('\n').length}`);
    });
    expect(others).toEqual([]);
  });

  test('the rail sees each way of writing one', () => {
    expect(widthViolations('a.tsx', '<Menu open minWidth={230}>')).toHaveLength(1);
    expect(widthViolations('a.tsx', '<ContextMenuPortal x={1} width={250}>')).toHaveLength(1);
    expect(widthViolations('a.tsx', '<Menu open\n className="max-h-2 w-96">')).toHaveLength(1);
    expect(widthViolations('a.tsx', '<Menu width="table">')).toHaveLength(1);
    expect(widthViolations('a.tsx', '<Menu width={{ anchor: 300, longest: 0 }}>')).toHaveLength(1);
    expect(widthViolations('a.tsx', '<SubmenuItem width="panel" tail={<span className="w-4">x</span>} label="b">')).toEqual([]);
  });

  test('a trigger is followed only inside its bounds, and the window is the ceiling', () => {
    expect(menuWidthPx({ anchor: 40, longest: 3 })).toBe(160);
    expect(menuWidthPx({ anchor: 233.4, longest: 100 })).toBe(248);
    expect(menuWidthPx({ anchor: 900, longest: 200 })).toBe(320);
    // The longest choice stays on one line even from a short trigger, up to a panel.
    expect(menuWidthPx({ anchor: 90, longest: 149.5 })).toBe(201);
    expect(menuWidthPx({ anchor: 90, longest: 900 })).toBe(MENU_WIDTH.panel);
    expect(menuWidthPx({ anchor: 600, longest: 563 })).toBe(614);
    expect(menuWidthPx('menu')).toBe(MENU_WIDTH.menu);
    // The user menu: as wide as the column's rows, never under a list.
    expect(menuWidthPx({ sidebar: 244 })).toBe(MENU_WIDTH.list);
    expect(menuWidthPx({ sidebar: 388.2 })).toBe(388);
    expect(menuWidthCss('panel')).toBe(`min(420px, calc(100vw - ${2 * POPOVER_MARGIN}px))`);
  });
});
