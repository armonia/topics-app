/**
 * The one place a project's shown name comes from.
 *
 * @covers PROJECT-NAME-01
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { folderName, getProjectLabel, registeredNameOfBoard, setProjectNames } from './projectLabel';
import { buildHistoryRows } from './historyRows';
import { buildSidebarItems } from './buildSidebarItems';
import { projectNameFromId } from './boardProjectsStore';
import { vociMisurate } from './featureUsage';

const PATH = '/work/folder-a';
const named = (name: string, path = PATH, projectId = 'folder-a-x1') => ({ projectId, name, path });

afterEach(() => setProjectNames([]));

describe('getProjectLabel', () => {
  test('a registered project reads with its name, with or without a trailing slash', () => {
    setProjectNames([named('Shown Name')]);
    expect(getProjectLabel(PATH)).toBe('Shown Name');
    expect(getProjectLabel(`${PATH}/`)).toBe('Shown Name');
    expect(registeredNameOfBoard('folder-a-x1')).toBe('Shown Name');
    expect(folderName(PATH)).toBe('folder-a');
  });

  test('no row: the folder name, also while the list has not arrived', () => {
    expect(getProjectLabel(PATH)).toBe('folder-a');
  });

  test('an unregistered folder keeps its name even when the index tells two apart by id', () => {
    setProjectNames([named('folder-a (folder-a-x1)')]);
    expect(getProjectLabel(PATH)).toBe('folder-a');
  });

  test('a later index replaces the names, so a rename and a removal both show', () => {
    setProjectNames([named('First')]);
    setProjectNames([named('Second')]);
    expect(getProjectLabel(PATH)).toBe('Second');
    setProjectNames([]);
    expect(getProjectLabel(PATH)).toBe('folder-a');
  });

  test('a folder inside the project keeps its own label', () => {
    setProjectNames([named('Shown Name')]);
    expect(getProjectLabel(`${PATH}/module`)).toBe('module');
  });

  test('a board id reads with the registered name, else with the one inside the id', () => {
    expect(projectNameFromId('folder-a-x1')).toBe('folder-a');
    setProjectNames([named('Shown Name')]);
    expect(projectNameFromId('folder-a-x1')).toBe('Shown Name');
  });

  test('the memory row of a project says the registered name', () => {
    setProjectNames([named('Shown Name')]);
    const rows = vociMisurate({
      sessioni: [{ sessionId: 's1', name: 'shell', memoryMB: 100, processCount: 1, projectPath: PATH, projectSource: 'topic' }],
      radici: [], browser: [], scriptsMB: 0, scriptsProcessCount: 0,
    } as never);
    expect(rows.find((r) => r.id === `fleet.project.${PATH}`)?.label).toBe('Shown Name');
  });

  test('the history rows and the sidebar row say the registered name', () => {
    setProjectNames([named('Shown Name')]);
    const rows = buildHistoryRows({
      closedTabs: [{ id: 'c1', closedAt: 1, projectPath: PATH, pane: { id: 'p', type: 'board', title: 'Board' } } as never],
    });
    expect(rows[0]!.detail).toBe('Shown Name');
    const items = buildSidebarItems({
      topics: [], workspaceProjects: [], terminalSessions: [], browserContexts: [], openPanels: [`project:${PATH}`],
      projectOpenPanes: {}, showArchived: false, attention: new Map(), pinnedIds: new Set(),
    } as never);
    expect(items.find((i) => i.type === 'project')?.name).toBe('Shown Name');
  });
});
