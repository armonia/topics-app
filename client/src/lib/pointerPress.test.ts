/** @covers CHAT-FIELD-03 */
import { afterAll, beforeAll, expect, test } from 'bun:test';

// The module listens from its import, so the window has to be there first; both are put back for the next file.
const before = Object.getOwnPropertyDescriptor(globalThis, 'window');
const fake = new EventTarget();
let press: typeof import('./pointerPress');

beforeAll(async () => {
  Object.defineProperty(globalThis, 'window', { value: fake, configurable: true, writable: true });
  press = await import(`./pointerPress.ts?fresh=${Date.now()}`);
});
afterAll(() => {
  if (before) Object.defineProperty(globalThis, 'window', before);
  else delete (globalThis as { window?: unknown }).window;
});

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const send = (type: string) => { fake.dispatchEvent(new Event(type)); };

test('a press that began before anyone asked is seen', () => {
  send('pointerdown');
  expect(press.pressed()).toBe(true);
  send('pointerup');
  expect(press.pressed()).toBe(false);
});

test('what waits for the release runs a task after it, not before its click', async () => {
  const said: string[] = [];
  send('pointerdown');
  press.afterPress(() => said.push('grown'));
  await tick();
  expect(said).toEqual([]);
  send('pointerup');
  said.push('click');
  await tick();
  expect(said).toEqual(['click', 'grown']);
});

test('called off while still held, it never runs', async () => {
  const said: string[] = [];
  send('pointerdown');
  press.afterPress(() => said.push('grown'))();
  send('pointercancel');
  await tick();
  expect(said).toEqual([]);
});

test('with nothing down it only waits its time', async () => {
  const said: string[] = [];
  press.afterPress(() => said.push('grown'));
  await tick();
  expect(said).toEqual(['grown']);
});
