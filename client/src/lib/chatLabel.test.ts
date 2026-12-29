/**
 * A chat without a name reads in the person's language, and the value the
 * servers compare stays what it was.
 *
 * @covers I18N-06
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { UNNAMED_CHAT } from '../../../shared/chat-name';
import { chatLabel } from './chatLabel';
import { ensureLocaleLoaded, t } from './i18n';

const italian = (key: string) => t(key, 'it');
const english = (key: string) => t(key, 'en');

describe('chatLabel', () => {
  beforeAll(() => ensureLocaleLoaded('en'));

  test('the placeholder is translated when it is drawn', () => {
    expect(chatLabel(UNNAMED_CHAT, italian)).toBe('Nuova chat');
    expect(chatLabel(UNNAMED_CHAT, english)).toBe('New Chat');
    expect(chatLabel('', italian)).toBe('Nuova chat');
    expect(chatLabel(undefined, italian)).toBe('Nuova chat');
  });

  test('a real name is left alone', () => {
    expect(chatLabel('Preventivi del magazzino', italian)).toBe('Preventivi del magazzino');
  });

  test('the stored value is the one both servers compare to name a chat', () => {
    // server/routes/topics.ts, routes.rs and autoname.rs hold this literal.
    expect(UNNAMED_CHAT).toBe('New Chat');
  });
});
