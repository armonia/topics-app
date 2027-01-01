/** @covers SETPAGE-01, SETPAGE-02 */
import { describe, expect, test } from 'bun:test';
import { settingsHash } from './settingsNav';
import { SETTINGS_SECTIONS, SETTINGS, searchSettings, settingsPlaceFromHash } from './settingsIndex';
import SETTINGS_IT from '../../lib/i18n-settings-page-it';
import SETTINGS_EN from '../../lib/i18n-settings-page-en';

const it = (key: string) => SETTINGS_IT[key] ?? key;
const en = (key: string) => SETTINGS_EN[key] ?? key;

describe('SETPAGE-01: every setting has an address', () => {
  test('SETPAGE-01b: a hash round-trips to the same section and setting', () => {
    for (const s of SETTINGS) {
      expect(settingsPlaceFromHash(settingsHash(s.section, s.id))).toEqual({ section: s.section, setting: s.id });
    }
  });

  test('SETPAGE-01c: a setting that is not of the section, or does not exist, opens the section alone', () => {
    expect(settingsPlaceFromHash('#impostazioni/appearance/tabs')).toEqual({ section: 'appearance', setting: null });
    expect(settingsPlaceFromHash('#impostazioni/agents/nothing')).toEqual({ section: 'agents', setting: null });
  });

  test('SETPAGE-01d: a hash of another page, or a broken one, is not an address of this page', () => {
    expect(settingsPlaceFromHash('#sistema/health')).toBeNull();
    expect(settingsPlaceFromHash('#impostazioninuove/agents')).toBeNull();
    expect(settingsPlaceFromHash('#impostazioni/%E0%A4%A')).toBeNull();
    expect(settingsPlaceFromHash('')).toBeNull();
  });

  test('SETPAGE-01e: ids are unique, and every section has at least one setting', () => {
    expect(new Set(SETTINGS.map((s) => s.id)).size).toBe(SETTINGS.length);
    for (const section of SETTINGS_SECTIONS) expect(SETTINGS.some((s) => s.section === section)).toBe(true);
  });
});

describe('SETPAGE-02: the search finds a setting by what the person wants', () => {
  test('SETPAGE-02b: «buio» leads to the theme and says which word matched', () => {
    const [first] = searchSettings('buio', it);
    expect(first).toMatchObject({ id: 'theme', section: 'appearance', word: 'buio' });
  });

  test('SETPAGE-02c: «dark» leads to the theme in English', () => {
    expect(searchSettings('dark', en)[0]).toMatchObject({ id: 'theme' });
  });

  test('SETPAGE-02d: accents and case do not matter, and a name wins over a synonym', () => {
    const [first] = searchSettings('DENSITA', it);
    expect(first.id).toBe('density');
    expect(first.word).toBeNull();
  });

  test('SETPAGE-02h: people and devices are found like any other setting', () => {
    expect(searchSettings('amici', it)[0]).toMatchObject({ id: 'friends', section: 'people' });
    expect(searchSettings('membri', it)[0]).toMatchObject({ id: 'organizations', word: 'membri' });
    expect(searchSettings('rubato', it)[0]).toMatchObject({ id: 'devices', word: 'rubato' });
  });

  test('SETPAGE-02e: every word has to match, and nothing typed finds nothing', () => {
    expect(searchSettings('buio zzz', it)).toEqual([]);
    expect(searchSettings('   ', it)).toEqual([]);
  });

  test('SETPAGE-02f: the old name of the page still finds the providers', () => {
    expect(it('settingsPage.section.agents')).toBe('Modelli e account');
    expect(searchSettings('agenti', it).map((h) => h.id)).toContain('providers');
    expect(searchSettings('agents', en).map((h) => h.id)).toContain('providers');
  });

  test('SETPAGE-02g: both languages name every setting and its synonyms', () => {
    for (const s of SETTINGS) {
      for (const catalogue of [SETTINGS_IT, SETTINGS_EN]) {
        expect(catalogue[`settingsPage.item.${s.id}`]).toBeTruthy();
        expect(catalogue[`settingsPage.words.${s.id}`]).toBeTruthy();
      }
    }
  });
});

test('an entry this installation has not is not a result', () => {
  const tr = (key: string) => (key.startsWith('settingsPage.words.') ? 'memoria' : key);
  expect(searchSettings('processes', tr).map((h) => h.id)).toContain('processes');
  expect(searchSettings('processes', tr, ['processes']).map((h) => h.id)).not.toContain('processes');
});
