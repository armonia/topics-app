/** @covers LAYOUT-49 */
import { expect, test } from 'bun:test';
import { orderNotices } from './notices';

test('the gravest notice is the one in sight', () => {
  const ids = orderNotices([{ id: 'build', tone: 'info' }, { id: 'heat', tone: 'wait' }, { id: 'hold', tone: 'wait' }, { id: 'link', tone: 'danger' }]).map((n) => n.id);
  expect(ids).toEqual(['link', 'hold', 'heat', 'build']);
});
