/** @covers ASK-16 */
import { describe, expect, test } from 'bun:test';
import { LAND_ACTION_LABEL, PLAN_APPROVE_LABEL, PUBLISH_ACTION_LABEL } from '../../../../shared/board';
import { askClassLine } from '../../../../shared/ask-class';
import { CONFIRM_LABEL } from '../../../../shared/outbound-confirm';
import { cardConsent } from './cardQuestion';

describe('cardConsent', () => {
  test('a plan, a landing and a publication are never a plain Enter', () => {
    for (const label of [PLAN_APPROVE_LABEL, LAND_ACTION_LABEL, PUBLISH_ACTION_LABEL]) {
      expect(cardConsent({ humanAskClass: null }, ['Later', label], 'Shall I?')).toBe(true);
    }
  });

  test('the class of the ask says it too, whatever the options', () => {
    expect(cardConsent({ humanAskClass: 'money' }, [], null)).toBe(true);
    expect(cardConsent({ humanAskClass: 'decision' }, ['Yes', 'No'], null)).toBe(false);
  });

  test('the confirmation of a send, which reaches the card as two plain options', () => {
    expect(cardConsent({ humanAskClass: null }, [CONFIRM_LABEL, 'No'], 'Send this mail?')).toBe(true);
  });

  test('a question of a chat carried to its card keeps its class in its last line', () => {
    const asked = (cls: Parameters<typeof askClassLine>[0]) => `Buy the yearly plan?\n\n${askClassLine(cls)}`;
    for (const cls of ['money', 'public', 'people', 'irreversible'] as const) {
      expect(cardConsent({ humanAskClass: null }, ['Buy', 'Wait'], asked(cls))).toBe(true);
    }
    for (const cls of ['visual', 'decision'] as const) {
      expect(cardConsent({ humanAskClass: null }, ['Buy', 'Wait'], asked(cls))).toBe(false);
    }
  });
});
