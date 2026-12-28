/** @covers BROWSER-GROUND-01 */
import { describe, expect, test } from 'bun:test';
import { firstPageArrived, firstPageNext, firstPageStart } from './firstPage';

describe('firstPageArrived', () => {
  test('a pane that has not been seen loading yet is still waiting', () => {
    expect(firstPageArrived(false, false, '')).toBe(false);
  });
  test('a load under way is not a page', () => {
    expect(firstPageArrived(true, true, '')).toBe(false);
  });
  test('a load that ended is, title or not', () => {
    expect(firstPageArrived(true, false, '')).toBe(true);
  });
  test('a page too quick to be seen loading says its title', () => {
    expect(firstPageArrived(false, false, 'Example')).toBe(true);
  });
});

describe('what the pane hears of its view', () => {
  const born = { viewId: 'a', loading: false, title: '' };
  test('waits, loads, arrives, and later loads do not make it wait again', () => {
    let state = firstPageStart(born);
    expect(state.arrived).toBe(false);
    state = firstPageNext(state, { ...born, loading: true });
    expect(state.arrived).toBe(false);
    state = firstPageNext(state, born);
    expect(state.arrived).toBe(true);
    state = firstPageNext(state, { ...born, loading: true });
    expect(state.arrived).toBe(true);
  });
  test('a pane drawn again over a page that is there does not wait', () => {
    expect(firstPageStart({ ...born, title: 'Example' }).arrived).toBe(true);
  });
  test('a new view waits again, whatever title the old one left', () => {
    const there = firstPageStart({ ...born, title: 'Example' });
    expect(firstPageNext(there, { viewId: 'b', loading: false, title: 'Example' }).arrived).toBe(false);
  });
  test('nothing new is the same state', () => {
    const state = firstPageStart(born);
    expect(firstPageNext(state, { ...born })).toBe(state);
  });
});
