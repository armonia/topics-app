/**
 * @covers HUBBR-06
 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { RowActions } from './BellRowActions';

const drawn = (main: React.ReactNode, ...others: React.ReactNode[]) => renderToStaticMarkup(<RowActions main={main}>{others}</RowActions>);

describe('the buttons of a bell row', () => {
  test('the main one is last, the others wait for the pointer on its left', () => {
    const html = drawn(<b key="m">Open</b>, <i key="j">Write</i>, null, <i key="d">Done</i>);
    expect(html).toMatch(/^<span class="hidden [^"]*group-hover\/bellrow:flex[^"]*"[^>]*><i>Write<\/i><i>Done<\/i><\/span><b>Open<\/b>$/);
  });
  test('with no main one the last stays in sight', () => {
    expect(drawn(null, <i key="j">Write</i>, <i key="d">Done</i>)).toMatch(/<\/span><i>Done<\/i>$/);
    expect(drawn(null, <i key="d">Done</i>)).toBe('<i>Done</i>');
  });
});
