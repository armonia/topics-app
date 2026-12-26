/**
 * @covers NAV-TRAIL-01
 */
import { describe, expect, test } from 'bun:test';
import { EMPTY_TRAIL, parseTrail, reachable, renamePane, visit, type Place, type Trail } from './navTrail';

const p = (paneId: string, inner?: string): Place => (inner ? { paneId, inner } : { paneId });
const walk = (...ids: (string | Place)[]): Trail => ids.reduce<Trail>((t, id) => visit(t, typeof id === 'string' ? p(id) : id), EMPTY_TRAIL);
const all = () => true;
const names = (t: Trail, way: 'back' | 'forward', open: (p: Place) => boolean = all) => reachable(t, way, open).map((r) => r.place.inner ?? r.place.paneId);

describe('the places visited', () => {
  test('back is the nearest first, forward is empty at the end', () => {
    expect(names(walk('a', 'b', 'c'), 'back')).toEqual(['b', 'a']);
    expect(names(walk('a', 'b', 'c'), 'forward')).toEqual([]);
    expect(names(EMPTY_TRAIL, 'back')).toEqual([]);
  });
  test('a closed tab is stepped over, and is there again once reopened', () => {
    const t = walk('a', 'b', 'c');
    expect(names(t, 'back', (x) => x.paneId !== 'b')).toEqual(['a']);
    expect(names(t, 'back')).toEqual(['b', 'a']);
  });
  test('past a closed tab one never lands where one already is', () => {
    expect(names(walk('a', 'b', 'a'), 'back', (x) => x.paneId !== 'b')).toEqual([]);
  });
  test('going somewhere new from the middle drops what was ahead', () => {
    const t = visit({ ...walk('a', 'b', 'c'), at: 0 }, p('d'));
    expect(t.places.map((x) => x.paneId)).toEqual(['a', 'd']);
  });
  test('each place once in the list', () => {
    expect(names(walk('a', 'b', 'a', 'b', 'c'), 'back')).toEqual(['b', 'a']);
  });
  test('the tab a project was left on, seen in passing, is not a place', () => {
    let t = walk('a');
    t = visit(t, p('project:x', 'chat:old'));
    t = visit(t, p('project:x', 'chat:new'), 30);
    expect(names(t, 'back')).toEqual(['a']);
    // Between two tabs of the same project, however fast, both were chosen.
    t = visit(t, p('project:x', 'chat:third'), 30);
    t = visit(t, p('project:x', 'chat:fourth'), 30);
    expect(names(t, 'back')).toEqual(['chat:third', 'chat:new', 'a']);
  });
  test('a project not drawn yet takes its tab when it is', () => {
    const t = visit(visit(walk('a'), p('project:x')), p('project:x', 'chat:1'), 5_000);
    expect(t.places).toEqual([p('a'), p('project:x', 'chat:1')]);
  });
  test('a draft that became a chat is the same place', () => {
    expect(names(renamePane(walk('draft:1', 'b'), 'draft:1', 't1'), 'back')).toEqual(['t1']);
  });
  test('it does not grow for ever', () => {
    const t = walk(...Array.from({ length: 80 }, (_, i) => `t${i}`));
    expect(t.places).toHaveLength(50);
    expect(t.at).toBe(49);
  });
  test('what a reload finds, or nothing', () => {
    const t = walk('a', 'b');
    expect(parseTrail(JSON.stringify(t))).toEqual(t);
    for (const bad of [null, '', '{}', '{"places":[],"at":3}', '{"places":[1],"at":0}']) expect(parseTrail(bad)).toEqual(EMPTY_TRAIL);
  });
});
