/**
 * A row that is not drawn again keeps the handler it was given: it must stay the
 * same one, and do what the list would do now.
 *
 * @covers FEEDCOST-11
 */
import { describe, expect, test } from 'bun:test';
import { useEffect, useState } from 'react';
import { mount } from '../test/reactHarness';
import { HandlerCells, useStableHandlers } from './useStableHandlers';

describe('the handlers of a row drawn in a loop', () => {
  test('the list renders again: same function, newest action', () => {
    const given = new Set<() => number>();
    let set: (n: number) => void = () => {};
    function List(): null {
      const [n, setN] = useState(1);
      const press = useStableHandlers().keep('row:press', () => n);
      given.add(press);
      useEffect(() => { set = setN; }, []);
      return null;
    }
    const list = mount(<List />);
    try {
      const [press] = given;
      expect(press!()).toBe(1);
      set(2);
      expect(given.size).toBe(1);
      expect(press!()).toBe(2);
    } finally { list.unmount(); }
  });

  test('two rows never share one, and a handler that goes leaves nothing to press', () => {
    const cells = new HandlerCells();
    const a = cells.begin().keep('a', () => 'a');
    const b = cells.keep('b', () => 'b');
    expect([a(), b()]).toEqual(['a', 'b']);
    expect(cells.begin().keep('a', undefined as (() => string) | undefined)).toBeUndefined();
  });

  test('a row that left is let go, with the render its handler was holding', () => {
    const cells = new HandlerCells();
    const gone = cells.begin().keep('gone', (): number => 1);
    cells.begin();
    cells.begin();
    expect(cells.keep('gone', (): number => 1)).not.toBe(gone);
  });

  test('a body unrolled after the list was drawn finds the same function', () => {
    const cells = new HandlerCells();
    const first = cells.begin().keep('late', (): number => 1);
    cells.begin();
    expect(cells.keep('late', (): number => 2)).toBe(first);
    expect(first()).toBe(2);
  });
});
