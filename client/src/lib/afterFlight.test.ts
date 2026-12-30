/**
 * What a card downloads for itself waits for the cards to land.
 *
 * @covers KANBAN-108
 */
import { expect, test } from 'bun:test';
import { afterFlight, setFlying } from './afterFlight';

test('at once with nothing flying; at the landing otherwise, unless cancelled', () => {
  const ran: string[] = [];
  afterFlight(() => ran.push('still'));
  expect(ran).toEqual(['still']);
  setFlying(true);
  afterFlight(() => ran.push('waited'));
  const cancel = afterFlight(() => ran.push('gone'));
  cancel();
  expect(ran).toEqual(['still']);
  setFlying(false);
  expect(ran).toEqual(['still', 'waited']);
  setFlying(false);
  expect(ran).toHaveLength(2);
});
