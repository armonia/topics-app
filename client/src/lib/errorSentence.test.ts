/**
 * @covers UPDATER-04
 *
 * A refusal reaches the sidebar as a sentence, never as JSON.
 */
import { describe, expect, test } from 'bun:test';
import { t } from './i18n';
import { errorSentence, reasonOf } from './errorSentence';
import { readErrorBody } from './apiBase';

const tr = (key: string, vars?: Record<string, string | number>) => t(key, 'it', vars);

describe('errorSentence', () => {
  test('a plain sentence passes untouched', () => {
    expect(errorSentence('hub answered 502', tr)).toBe('hub answered 502');
  });
  test('an envelope string becomes its sentence', () => {
    expect(errorSentence('{"error":"Hub non raggiungibile"}', tr)).toBe('Hub non raggiungibile');
    expect(errorSentence('{"error":{"code":"x","message":"Riavvio in corso"}}', tr)).toBe('Riavvio in corso');
  });
  test('JSON without a sentence becomes the generic Italian line', () => {
    const out = errorSentence('{"ok":false,"code":503}', tr);
    expect(out).toBe('Qualcosa non ha funzionato. Riprova tra poco.');
    expect(out).not.toContain('{');
  });
  test('truncated JSON never leaks either', () => {
    expect(errorSentence('{"error":{"code":"x","stack":"at', tr)).not.toContain('{');
  });
});

describe('reasonOf / readErrorBody', () => {
  test('nested envelope gives its message', () => {
    expect(reasonOf({ error: { message: 'Server in avvio' } })).toBe('Server in avvio');
    expect(reasonOf({ ok: false })).toBeNull();
  });
  test('readErrorBody opens a non-string error', () => {
    expect(readErrorBody('{"error":{"message":"Server in avvio"}}', 'x').message).toBe('Server in avvio');
  });
});
