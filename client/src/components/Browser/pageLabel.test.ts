/** @covers TOPIC-BROWSER-01 */
import { expect, test } from 'bun:test';
import { pageLabel } from './pageLabel';

const media = (path: string) => `/api/media?path=${encodeURIComponent(path)}`;

test('a file of this machine is named by its file, never by the transport', () => {
  expect(pageLabel('media (1440×900)', media('/tmp/foto/prima 1.png'))).toBe('prima 1.png');
  expect(pageLabel('media 1440×900 pixels', `http://127.0.0.1:13333${media('/tmp/dopo.png')}`)).toBe('dopo.png');
  expect(pageLabel('', media('/tmp/clip.webm'))).toBe('clip.webm');
});
test('a page that says its title keeps it, one without shows its address', () => {
  expect(pageLabel('Listino', media('/tmp/listino.html'))).toBe('Listino');
  expect(pageLabel('Media kit', 'https://example.com/kit')).toBe('Media kit');
  expect(pageLabel(null, 'https://example.com/kit')).toBe('example.com/kit');
  expect(pageLabel(null, null)).toBe('');
});
