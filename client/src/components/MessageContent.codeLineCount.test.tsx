/**
 * The code block header counts its lines. A fence whose text ends with a newline
 * (the usual case) has one line per newline-free row, not one more.
 * @covers CHAT-RND-01
 */
import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MessageContent } from './MessageContent';

/** The number the header prints for the code block, in either language. */
function headerCount(markdown: string): number {
  const html = renderToStaticMarkup(createElement(MessageContent, { content: markdown, role: 'assistant' }));
  const match = html.match(/(\d+) (?:righe|riga|lines|line)\b/);
  if (!match) throw new Error(`no line count in header: ${html.slice(0, 300)}`);
  return Number(match[1]);
}

describe('code block header line count', () => {
  test('a fence with two lines and a closing newline counts two, not three', () => {
    expect(headerCount('```js\nalpha\nbeta\n```')).toBe(2);
  });

  test('a fence with one line counts one', () => {
    expect(headerCount('```js\nalpha\n```')).toBe(1);
  });

  test('a fence with a blank line inside keeps it', () => {
    expect(headerCount('```js\nalpha\n\nbeta\n```')).toBe(3);
  });
});
