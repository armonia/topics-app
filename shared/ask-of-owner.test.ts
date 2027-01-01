/** @covers HOLD-31, HUBBR-06 */
import { describe, expect, test } from 'bun:test';
import CASES from './ask-of-owner.cases.json';
import { askOfOwner } from './ask-of-owner';
import type { CloseState } from './close-state';

describe('a chat that waits for the person by name, on the cases the server reads too', () => {
  test.each(CASES.cases.map((c) => [c.name, c] as const))('%s', (_, c) => {
    expect(askOfOwner({ waits: c.waits } as unknown as Pick<CloseState, 'waits'>, c.owner)).toBe(c.ask);
  });
});
