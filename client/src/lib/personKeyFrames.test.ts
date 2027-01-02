import { describe, expect, test } from 'bun:test';
import { keepKeyFrames } from './personKeyFrames';
import { dispatchFrame } from './wsFrameBus';

/** @covers PERSONKEY-ALARM-01 */
describe('what the server says of the key before its notice is here', () => {
  const asked = { type: 'person-key:enroll-requested', fingerprint: '0123456789abcdef' };

  test('is handed over once, in order, and nothing else is kept', () => {
    const early = keepKeyFrames();
    early.listen();
    dispatchFrame({ type: 'person-key:changed', from: null, to: 'a' });
    dispatchFrame({ type: 'topic:updated' });
    dispatchFrame(asked);
    expect(early.take()).toEqual([{ type: 'person-key:changed', from: null, to: 'a' }, asked]);
    dispatchFrame(asked);
    expect(early.take()).toEqual([]);
  });

  test('a notice already here leaves nobody listening in its place', () => {
    const early = keepKeyFrames();
    early.take();
    early.listen();
    dispatchFrame(asked);
    expect(early.take()).toEqual([]);
  });
});
