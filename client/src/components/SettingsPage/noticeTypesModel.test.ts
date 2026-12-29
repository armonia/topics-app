/**
 * The choices of a notice type as the page reads and writes them.
 *
 * @covers NOTIF-ROUTE-04
 */
import { describe, expect, test } from 'bun:test';
import { NOTICE_TYPES } from '../../../../shared/notice-routing';
import EN from '../../lib/i18n-en';
import { NOTICE_TYPE_WORDS, NO_SOUND, soundChoice, soundPatch } from './noticeTypesModel';

const preference = (on: boolean) => ({ type: 'finished' as const, mac: true, phone: true, sound: { on, id: 'low' as const, volume: 50, repeat: 1 } });

describe('NOTIF-ROUTE-04: the sound of a notice type', () => {
  test('a sound switched off reads as none, an active one by its name', () => {
    expect(soundChoice(preference(false))).toBe(NO_SOUND);
    expect(soundChoice(preference(true))).toBe('low');
  });

  test('none switches the sound off and leaves the one picked before', () => {
    expect(soundPatch(NO_SOUND)).toEqual({ on: false });
    expect(soundPatch('rise')).toEqual({ on: true, id: 'rise' });
  });

  test('every type is named as the bell names it', () => {
    for (const type of NOTICE_TYPES) expect((EN as Record<string, string>)[NOTICE_TYPE_WORDS[type]]).toBeTruthy();
  });
});
