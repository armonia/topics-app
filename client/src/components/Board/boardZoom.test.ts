/**
 * The five stops of the board and the moves between them.
 *
 * @covers KANBAN-108
 */
import { describe, expect, test } from 'bun:test';
import { cellAt, adjacentZoom, openInPlace, parseOverview, zoomLevels, zoomOf, zoomOut, zoomTo, type ZoomState } from './boardZoom';

const cards: ZoomState = { overview: null, open: null, openLevel: 'title' };
const projects: ZoomState = { ...cards, overview: 'projects' };
const ALL = zoomLevels(true);

describe('the stops', () => {
  test('five in order; a single project has no «Projects»', () => {
    expect(ALL).toEqual(['projects', 'versions', 'title', 'compact', 'full']);
    expect(zoomLevels(false)).toEqual(['versions', 'title', 'compact', 'full']);
  });
  test('a stored stop the board cannot draw reads as the cards', () => {
    expect(parseOverview('projects', true)).toBe('projects');
    expect(parseOverview('projects', false)).toBeNull();
    expect(parseOverview('versions', false)).toBe('versions');
    expect(parseOverview('cards', true)).toBeNull();
    expect(parseOverview(null, true)).toBeNull();
  });
});

describe('moving', () => {
  test('to a density: the board draws its cards at it', () => {
    expect(zoomTo(projects, 'compact')).toEqual({ state: cards, density: 'compact' });
  });
  test('with a project open the stop is that project\'s, and the board keeps its own density', () => {
    const open = openInPlace(projects, 'a', 'title');
    const closer = zoomTo(open, 'full');
    expect(closer).toEqual({ state: { overview: 'projects', open: 'a', openLevel: 'full' } });
    expect(zoomOf(closer.state, 'compact')).toBe('full');
    expect(zoomTo(closer.state, 'versions').state.open).toBe('a');
  });
  test('«Projects» closes it', () => {
    expect(zoomTo(openInPlace(projects, 'a', 'title'), 'projects').state).toMatchObject({ overview: 'projects', open: null });
  });
  test('one step back: the open project first, then one stop at a time, then nothing', () => {
    const fromVersions = openInPlace({ ...cards, overview: 'versions' }, 'a', 'full');
    expect(zoomOut(fromVersions, 'full', ALL)?.state).toMatchObject({ overview: 'versions', open: null });
    expect(zoomOut(cards, 'full', ALL)?.density).toBe('compact');
    expect(zoomOut(cards, 'title', ALL)?.state.overview).toBe('versions');
    expect(zoomOut(projects, 'full', ALL)).toBeNull();
    expect(zoomOut({ ...cards, overview: 'versions' }, 'full', zoomLevels(false))).toBeNull();
  });
  test('neighbours stop at the ends', () => {
    expect(adjacentZoom('full', 1, ALL)).toBeNull();
    expect(adjacentZoom('versions', 1, ALL)).toBe('title');
  });
});

test('a pointer picks the whole cell it is on, and rests on the end past it', () => {
  const edges = [70, 140, 190];
  expect([-20, 0, 69, 70, 139, 189, 400].map((x) => cellAt(x, edges))).toEqual([0, 0, 0, 1, 1, 2, 2]);
});
