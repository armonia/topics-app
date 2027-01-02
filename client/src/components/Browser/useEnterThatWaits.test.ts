/** @covers ARCHIVE-BOOT-01 */
import { expect, test } from 'bun:test';
import { createElement } from 'react';
import { mount } from '../../test/reactHarness';
import { useEnterThatWaits } from './useEnterThatWaits';

const settle = () => new Promise((resolve) => { setTimeout(resolve, 5); });

test('an Enter on the way of the closed chats runs once, when they are in, and writing on takes it back', async () => {
  let pending = true;
  let runs = 0;
  let enter: ReturnType<typeof useEnterThatWaits> = null as never;
  const keep = (next: ReturnType<typeof useEnterThatWaits>) => { enter = next; };
  const h = mount(createElement(function Probe(): null { keep(useEnterThatWaits(pending, () => { runs++; })); return null; }));
  enter.hold();
  await settle();
  expect(runs).toBe(0);
  enter.takeBack();
  await settle();
  pending = false;
  h.rerender();
  await settle();
  expect(runs).toBe(0);
  pending = true;
  h.rerender();
  enter.hold();
  await settle();
  pending = false;
  h.rerender();
  await settle();
  expect(runs).toBe(1);
  // Done is done: the next archive on its way does not press it again.
  pending = true;
  h.rerender();
  await settle();
  pending = false;
  h.rerender();
  await settle();
  expect(runs).toBe(1);
  h.unmount();
});
