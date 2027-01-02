/**
 * A chat filed directly in a folder is the sibling of the projects beside it: it takes the projects' step in, and its
 * own `rowIndent` lands on that edge. The drawn geometry is measured by `sidebar-project-folder.spec.ts`.
 *
 * @covers TOPIC-FOLDER-03, TOPIC-FOLDER-04
 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { ROW_INSET, SIDEBAR_INDENT_STEP, rowIndent } from '../../lib/selectionStyles';
import { buildFolderRows } from '../../lib/sidebarFolderRows';
import type { SidebarItem } from '../../lib/buildSidebarItems';
import { SidebarFolders } from './SidebarFolders';
import { ProjectShell } from './ProjectShell';

const row = (id: string, type: SidebarItem['type']): SidebarItem =>
  ({ id, type, name: id, icon: '', lastActivity: 0, notificationCount: 0, archived: false, ...(type === 'project' ? { projectPath: id, children: [] } : {}) }) as SidebarItem;

const folder = (id: string, parentId: string | null) => ({ id, name: id, color: null, icon: null, parentId, position: 9, open: true });

const items = [row('p1', 'project'), row('c1', 'chat'), row('p2', 'project'), row('c2', 'chat')];
const tree = {
  folders: [folder('top', null), folder('inner', 'top')],
  items: [['p1', 'top'], ['c1', 'top'], ['p2', 'top'], ['c2', 'inner']].map(([key, folderId], position) => ({ key: key!, folderId: folderId!, position })),
} as Parameters<typeof buildFolderRows>[1];

const { roots } = buildFolderRows(items, tree, { missing: () => null });
const html = renderToStaticMarkup(
  <SidebarFolders
    nodes={roots}
    renderRow={(item) => <i data-row={item.id} />}
    holdsFront={() => false}
    countsOf={() => ({ tier: null, working: 0, waits: 0, chats: [], cards: 0, cardsWaiting: 0, cardsWorking: 0, lastActivity: 0, totals: { working: 0, waiting: 0, wanting: [], agents: 0, cards: [], pages: 0, pageIds: [] } })}
    searching={false}
    pinned={new Set()}
  />,
);
/** The tag drawn right around a row. */
const around = (id: string) => html.match(new RegExp(`(<div[^>]*>)<i data-row="${id}"`))![1]!;

describe('the rows of a folder', () => {
  test('a chat takes the step in of a project, at both levels', () => {
    for (const chat of ['c1', 'c2']) {
      expect(around(chat)).toContain(`margin-left:${SIDEBAR_INDENT_STEP}px`);
      // The row's own first-level indent is that step again: the base takes it back.
      expect(around(chat)).toContain(`--row-base:${-SIDEBAR_INDENT_STEP}px`);
    }
    expect(rowIndent(1)).toBe(`calc(var(--row-base, ${ROW_INSET}px) + ${SIDEBAR_INDENT_STEP}px)`);
  });

  test('a project brings its own step: none is added around it', () => {
    for (const project of ['p1', 'p2']) expect(around(project)).not.toContain('margin-left');
  });
});

describe('LAYOUT-51: a shut folder says what is inside, drawn or not', () => {
  const shut = (counts: { working: number; waits: number }) => renderToStaticMarkup(
    <SidebarFolders
      nodes={buildFolderRows([row('c1', 'chat')], { folders: [{ ...folder('top', null), open: false }], items: [{ key: 'c1', folderId: 'top', position: 0 }] } as Parameters<typeof buildFolderRows>[1], { missing: () => null }).roots}
      renderRow={() => null}
      holdsFront={() => false}
      countsOf={() => ({ tier: null, ...counts, chats: [], cards: 0, cardsWaiting: 0, cardsWorking: 0, lastActivity: 0, totals: { working: 0, waiting: 0, wanting: [], agents: 0, cards: [], pages: 0, pageIds: [] } })}
      searching={false}
      pinned={new Set()}
    />,
  );
  test('a chat that only waits is a wait, one that works is work and comes first', () => {
    expect(shut({ working: 0, waits: 1 })).toContain('data-state="waiting"');
    expect(shut({ working: 1, waits: 1 })).toContain('data-state="working"');
    expect(shut({ working: 0, waits: 0 })).not.toContain('state-sign');
  });
});

describe('a card is grey unless the person picked its colour', () => {
  const shell = (props: object) => renderToStaticMarkup(<ProjectShell open {...props}><i /></ProjectShell>);
  const draw = (top: string | null, sub: string | null) => renderToStaticMarkup(
    <SidebarFolders
      nodes={buildFolderRows(items, { ...tree, folders: [{ ...folder('top', null), color: top }, { ...folder('inner', 'top'), color: sub }] } as typeof tree, { missing: () => null }).roots}
      renderRow={() => null}
      holdsFront={() => false}
      countsOf={() => ({ tier: null, working: 0, waits: 0, chats: [], cards: 0, cardsWaiting: 0, cardsWorking: 0, lastActivity: 0, totals: { working: 0, waiting: 0, wanting: [], agents: 0, cards: [], pages: 0, pageIds: [] } })}
      searching={false}
      pinned={new Set()}
    />,
  );
  const tints = (html: string) => [...html.matchAll(/--island-tint:(#\w+)/g)].map((m) => m[1]);

  test('a folder with none inside a green one takes nothing from it, and so the other way round', () => {
    expect(tints(draw('#10b981', null))).toEqual(['#10b981']);
    expect(tints(draw(null, '#8b5cf6'))).toEqual(['#8b5cf6']);
    expect(tints(draw(null, null))).toEqual([]);
  });

  test('inside a folder a folder and a project are a card with a ground of its own, shut and open', () => {
    expect(draw('#10b981', null)).toContain('data-nested-shell');
    for (const open of [true, false]) expect(shell({ member: true, open })).toContain('data-nested-shell');
    expect(shell({ member: true })).not.toContain('--island-tint');
  });
});
