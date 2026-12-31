/**
 * The choices of a notice type as the page reads and writes them.
 *
 * @covers NOTIF-ROUTE-04
 */
import { describe, expect, test } from 'bun:test';
import { NOTICE_SOUND_IDS, NOTICE_TYPES, noticeSoundIdOf } from '../../../../shared/notice-routing';
import EN from '../../lib/i18n-en';
import PAGE_EN from '../../lib/i18n-settings-page-en';
import PAGE_IT from '../../lib/i18n-settings-page-it';
import { NOTICE_TYPE_WORDS, NO_SOUND, soundCards, soundChoice, soundName, soundPatch } from './noticeTypesModel';

const preference = (on: boolean) => ({ type: 'finished' as const, mac: true, phone: true, sound: { on, id: 'beacon' as const, volume: 50, repeat: 1 } });

describe('NOTIF-ROUTE-04: the sound of a notice type', () => {
  test('a sound switched off reads as none, an active one by its name', () => {
    expect(soundChoice(preference(false))).toBe(NO_SOUND);
    expect(soundChoice(preference(true))).toBe('beacon');
  });

  test('none switches the sound off and leaves the one picked before', () => {
    expect(soundPatch(NO_SOUND)).toEqual({ on: false });
    expect(soundPatch('chime')).toEqual({ on: true, id: 'chime' });
  });

  test('the cards are the nine, then none, then the own file once there is one', () => {
    expect(soundCards(null)).toEqual([...NOTICE_SOUND_IDS, NO_SOUND]);
    expect(soundCards('My bell')).toEqual([...NOTICE_SOUND_IDS, NO_SOUND, 'own']);
  });

  test('every card has a name and a line about it, in both languages', () => {
    for (const words of [PAGE_EN, PAGE_IT] as Record<string, string>[]) {
      for (const id of soundCards('My bell')) {
        expect(words[`settingsPage.sound.${id}`], id).toBeTruthy();
        expect(words[`settingsPage.sound.${id}.about`], id).toBeTruthy();
      }
    }
    expect(soundName('own', 'My bell', (key) => key)).toBe('My bell');
    expect(soundName('glow', 'My bell', (key) => key)).toBe('settingsPage.sound.glow');
  });

  test('the sounds of before stand for the nearest ones', () => {
    expect(['classic', 'rise', 'low', 'own', 'gong', 'toString', 3].map(noticeSoundIdOf)).toEqual(['classic', 'chime', 'beacon', 'own', null, null, null]);
  });

  test('every type is named as the bell names it', () => {
    for (const type of NOTICE_TYPES) expect((EN as Record<string, string>)[NOTICE_TYPE_WORDS[type]]).toBeTruthy();
  });
});
