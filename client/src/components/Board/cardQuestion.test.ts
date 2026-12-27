/** @covers ASK-16 */
import { describe, expect, test } from 'bun:test';
import { LAND_ACTION_LABEL, PLAN_APPROVE_LABEL, PUBLISH_ACTION_LABEL } from '../../../../shared/board';
import { cardConsent } from './cardQuestion';

describe('cardConsent', () => {
  test('a plan, a landing and a publication are never a plain Enter', () => {
    for (const label of [PLAN_APPROVE_LABEL, LAND_ACTION_LABEL, PUBLISH_ACTION_LABEL]) {
      expect(cardConsent({ humanAskClass: null }, ['Later', label])).toBe(true);
    }
  });

  test('the class of the ask says it too, whatever the options', () => {
    expect(cardConsent({ humanAskClass: 'money' }, [])).toBe(true);
    expect(cardConsent({ humanAskClass: 'decision' }, ['Yes', 'No'])).toBe(false);
  });
});
