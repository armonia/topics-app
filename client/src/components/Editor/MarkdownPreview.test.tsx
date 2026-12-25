/**
 * THE PREVIEW OF A FILE FROM THE DISK FOLLOWS THE SAME RULE AS A DELIVERED ONE.
 *
 * `UnifiedDiff.test.tsx` holds the rule for a delivery (DIFFPV-03). Here the props
 * are the ones `FilePane` passes: the owner's disk holds repositories written by
 * others.
 * @covers BROWSER-PERM-01
 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import MarkdownPreview from './MarkdownPreview';

const README = [
  '# Title',
  '',
  '<iframe srcdoc="<p>framed</p>"></iframe>',
  '',
  '<script>window.fromTheFile=1</script>',
  '',
  '<object data="x.html"></object><embed src="x.html">',
  '',
  '<details><summary>More</summary>kept</details>',
  '',
  '[contributing](CONTRIBUTING.md) and [the site](https://example.test/docs)',
  '',
].join('\n');

describe('the preview of a .md from the disk', () => {
  const html = () => renderToStaticMarkup(<MarkdownPreview content={README} baseDir="/repo" findPaneId={null} />);

  test('no element that runs code or loads a document reaches the page', () => {
    for (const tag of ['<iframe', '<script', '<object', '<embed']) expect(html()).not.toContain(tag);
  });

  test('what a README is made of stays', () => {
    expect(html()).toMatch(/<h1[^>]*>Title<\/h1>/);
    expect(html()).toContain('<details><summary>More</summary>kept</details>');
  });

  test('a web link is a link, a relative one stays text', () => {
    expect(html()).toMatch(/<a [^>]*href="https:\/\/example\.test\/docs"/);
    expect(html()).not.toMatch(/<a [^>]*href="CONTRIBUTING\.md"/);
    expect(html()).toContain('contributing');
  });
});
