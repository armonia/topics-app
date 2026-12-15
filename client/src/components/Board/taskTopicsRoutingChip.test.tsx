/** @covers AICTRL-01, MSEL-06 */
import { afterAll, describe, expect, test, mock } from 'bun:test';
import type { ComponentProps } from 'react';
import { readFileSync } from 'node:fs';
import { DndContext } from '@dnd-kit/core';
import { renderToStaticMarkup } from 'react-dom/server';
import { mount, type HostNode } from '../../test/reactHarness';
import type { BoardSettings, BoardTask } from '../../lib/board';
import type { ProvidersSnapshot } from '../../types';

const {
  getProvidersSnapshotState,
  subscribeProvidersSnapshot,
  refreshProvidersSnapshot,
  reloadProvidersSnapshot,
} = await import('../../lib/providersSnapshotStore');
const realProvidersSnapshotStore = {
  getProvidersSnapshotState,
  subscribeProvidersSnapshot,
  refreshProvidersSnapshot,
  reloadProvidersSnapshot,
};

const {
  POPOVER_MARGIN,
  Z_POPOVER,
  Z_CONTEXT_MENU,
  Z_POPOVER_SCRIM,
  Z_MODAL,
  POPOVER_SURFACE,
  POPOVER_PANEL,
  POPOVER_ITEM,
  DANGER_TEXT,
  WARNING_TEXT,
  SUCCESS_TEXT,
  ACTIVE_TEXT,
  POPOVER_ITEM_DANGER,
  POPOVER_DIVIDER,
  POPOVER_SHEET,
} = await import('../../lib/popoverStyles');
const realPopoverStyles = {
  POPOVER_MARGIN,
  Z_POPOVER,
  Z_CONTEXT_MENU,
  Z_POPOVER_SCRIM,
  Z_MODAL,
  POPOVER_SURFACE,
  POPOVER_PANEL,
  POPOVER_ITEM,
  DANGER_TEXT,
  WARNING_TEXT,
  SUCCESS_TEXT,
  ACTIVE_TEXT,
  POPOVER_ITEM_DANGER,
  POPOVER_DIVIDER,
  POPOVER_SHEET,
};

const realExitGhost = await import('../../lib/exitGhost');
const realPopoverPosition = await import('../../lib/popoverPosition');
const realFixedFrame = await import('../../lib/fixedFrame');
const realContextMenuOrigin = await import('../../lib/contextMenuOrigin');

// Bun starts from the repo root and does not load the client tsconfig `@/*` paths:
// register the real modules first, so the captured component never sees the fakes.
mock.module('@/lib/popoverStyles', () => realPopoverStyles);
mock.module('@/lib/exitGhost', () => realExitGhost);
mock.module('@/lib/popoverPosition', () => realPopoverPosition);
mock.module('@/lib/fixedFrame', () => realFixedFrame);
mock.module('@/lib/contextMenuOrigin', () => realContextMenuOrigin);

const { ContextMenuPortal } = await import('../Shared/ContextMenuPortal');
const realContextMenuPortal = { ContextMenuPortal };

const snapshot: ProvidersSnapshot = {
  providers: [
    { name: 'topics', label: 'Topics', status: 'ready', isDefault: false, models: ['claude-sonnet-5'], requirements: [], fetchedAt: '2026-10-25T00:00:00Z' },
    { name: 'claude-code', label: 'Claude Code', status: 'ready', isDefault: true, models: ['claude-sonnet-5'], requirements: [], fetchedAt: '2026-10-25T00:00:00Z' },
  ],
  defaultProvider: 'claude-code',
  generatedAt: '2026-10-25T00:00:00Z',
};

mock.module('../../lib/providersSnapshotStore', () => ({
  ...realProvidersSnapshotStore,
  getProvidersSnapshotState: () => ({ snapshot, error: null }),
  subscribeProvidersSnapshot: () => () => {},
}));
mock.module('@/lib/popoverStyles', () => ({
  ...realPopoverStyles,
  POPOVER_DIVIDER: 'my-1 h-px',
  POPOVER_ITEM: 'w-full',
  POPOVER_ITEM_DANGER: 'w-full text-red-600',
}));
mock.module('../../lib/popoverStyles', () => ({
  ...realPopoverStyles,
  POPOVER_DIVIDER: 'my-1 h-px',
  POPOVER_ITEM: 'w-full',
  POPOVER_ITEM_DANGER: 'w-full text-red-600',
}));
mock.module('../Shared/ContextMenuPortal', () => ({
  ...realContextMenuPortal,
  ContextMenuPortal: () => null,
}));

afterAll(() => {
  mock.module('../../lib/providersSnapshotStore', () => realProvidersSnapshotStore);
  mock.module('@/lib/popoverStyles', () => realPopoverStyles);
  mock.module('@/lib/exitGhost', () => realExitGhost);
  mock.module('@/lib/popoverPosition', () => realPopoverPosition);
  mock.module('@/lib/fixedFrame', () => realFixedFrame);
  mock.module('@/lib/contextMenuOrigin', () => realContextMenuOrigin);
  mock.module('../../lib/popoverStyles', () => realPopoverStyles);
  mock.module('../Shared/ContextMenuPortal', () => realContextMenuPortal);
});

const { Column } = await import('./Card');

const task = {
  id: 'route-chip-card',
  projectId: 'board-1',
  text: 'Check the Topics routing chip',
  status: 'review',
  priority: 0,
  kanbanOrder: 0,
  assignedTo: null,
  createdAt: '2026-10-25T00:00:00Z',
  updatedAt: '2026-10-25T00:00:00Z',
  assignedTopicId: null,
  dispatchState: null,
  dispatchAttempts: 0,
  dispatchError: null,
  dispatchDeferredUntil: null,
  waitStreak: 0,
  waitReason: null,
  waitSince: null,
  parentTaskId: null,
  urlProbeStatus: null,
  previewImage: null,
  previewRetiredAt: null,
  previewRetiredReason: null,
  planFirst: false,
  agentMs: 0,
  agentTokens: 0,
  agentCacheReadTokens: 0,
  agentCostCents: 0,
  subtaskCount: 0,
  subtaskDoneCount: 0,
  userCommentCount: 0,
  labels: [],
  model: 'claude-code:claude-sonnet-5',
  topicsRouting: null,
  machineId: null,
  blockedByTaskId: null,
  blockedBy: null,
  subtaskWork: null,
  waitingOnCount: 0,
} as unknown as BoardTask;

const settings = { dispatchTopicsRouting: false } as BoardSettings;
const props = {
  status: 'review',
  tasks: [task],
  onOpen: () => {},
  onCreate: () => {},
  canCreate: false,
  showProject: false,
  onRefetch: () => {},
  cardError: null,
  onCardError: () => {},
  paneBoardId: 'board-1',
  paneSettings: settings,
  tasksById: new Map([[task.id, task]]),
  projectPathById: new Map(),
  liveById: new Map(),
  awaitingHuman: new Set(),
  justMoved: new Map(),
  justCreated: new Set(),
} satisfies ComponentProps<typeof Column>;

describe('the card routing chip in its board column', () => {
  test('renders the direct Claude Code route from the board OFF default', () => {
    const paneSource = readFileSync(new URL('./KanbanBoardPane.tsx', import.meta.url), 'utf8');
    // Every board column, flat or in a project lane, is drawn by `renderColumn`.
    const columnsStart = paneSource.indexOf('const renderColumn = (');
    expect(columnsStart).toBeGreaterThan(-1);
    const columnsEnd = paneSource.indexOf('\n  );\n', columnsStart);
    expect(columnsEnd).toBeGreaterThan(columnsStart);
    const columns = paneSource.slice(columnsStart, columnsEnd);
    expect(columns).toMatch(/paneBoardId=\{projectId\}[\s\S]{0,80}paneSettings=\{settings\}/);

    const html = renderToStaticMarkup(
      <DndContext>
        <Column {...props} />
      </DndContext>,
    );
    expect(html).toContain('Sonnet 5 · via Claude Code');
    expect(html).not.toContain('Sonnet 5 · via Topics');
  });

  test('renders an untouched pre-cutoff card as direct with an unset board default', () => {
    const legacyTask = { ...task, createdAt: '2026-09-15T00:00:00Z' };
    const html = renderToStaticMarkup(
      <DndContext>
        <Column
          {...props}
          tasks={[legacyTask]}
          paneSettings={{ dispatchTopicsRouting: null } as BoardSettings}
          tasksById={new Map([[legacyTask.id, legacyTask]])}
        />
      </DndContext>,
    );
    expect(html).toContain('Sonnet 5 · via Claude Code');
    expect(html).not.toContain('Sonnet 5 · via Topics');
  });
});

describe('the Done column with closed cards left on the server', () => {
  // A capped read (`useBoardFeed`): 120 closed cards on hand, 180 more on the server.
  const closed = Array.from({ length: 120 }, (_, i) => ({ ...task, id: `closed-${i}`, status: 'done' }) as BoardTask);
  const doneProps = { ...props, status: 'done', tasks: closed, tasksById: new Map(closed.map((t) => [t.id, t])) } satisfies ComponentProps<typeof Column>;
  const host = (h: ReturnType<typeof mount>, id: string) => h.last().hosts.find((n) => n.props['data-testid'] === id);
  const text = (node: HostNode | undefined): string => {
    const walk = (c: unknown): string => (Array.isArray(c) ? c.map(walk).join('') : typeof c === 'string' || typeof c === 'number' ? String(c) : '');
    return walk(node?.props.children);
  };

  test('the header counts them and "show more" offers them', () => {
    const html = renderToStaticMarkup(<DndContext><Column {...doneProps} unloaded={180} /></DndContext>);
    expect(html).toMatch(/data-testid="kanban-column-count-done"[^>]*>300</);
    const more = /data-testid="kanban-column-more-done"[^>]*>([^<]*)</.exec(html)?.[1] ?? '';
    expect(more).toContain('275');
  });

  test('a page past the loaded rows keeps the row, with what the server still holds', () => {
    // No DndContext: the harness has no `useReducer`, and the droppable reads the context's default.
    // The cards' effects reach for a browser: the least of one, for this mount only.
    const g = globalThis as Record<string, unknown>;
    const noop = () => {};
    const media = () => ({ matches: false, addEventListener: noop, removeEventListener: noop, addListener: noop, removeListener: noop });
    g.window = { addEventListener: noop, removeEventListener: noop, setInterval: () => 0, clearInterval: noop, setTimeout: () => 0, clearTimeout: noop, matchMedia: media, innerWidth: 1600, innerHeight: 900 };
    g.getComputedStyle = () => ({ getPropertyValue: () => '' });
    g.document = { documentElement: {}, addEventListener: noop, removeEventListener: noop, visibilityState: 'visible' };
    const h = mount(<Column {...doneProps} unloaded={180} />);
    try {
      const click = () => h.batch(() => (host(h, 'kanban-column-more-done')!.props.onClick as () => void)());
      // Pages 2 to 4 are on hand (25 to 100 of 120).
      for (let i = 0; i < 3; i++) click();
      expect(text(host(h, 'kanban-column-more-done'))).toContain(String(300 - 100));
      click();
      // Every loaded row is drawn and the row still says what the server holds, until the full read lands.
      expect(h.last().hosts.filter((n) => n.props['data-task-card'] !== undefined).length).toBe(120);
      expect(text(host(h, 'kanban-column-more-done'))).toContain('180');
    } finally {
      h.unmount();
      delete g.window; delete g.getComputedStyle; delete g.document;
    }
  });
});
