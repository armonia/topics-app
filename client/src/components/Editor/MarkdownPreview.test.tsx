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
  const render = (content: string) => renderToStaticMarkup(<MarkdownPreview content={content} baseDir="/repo" findPaneId={null} />);
  const html = () => render(README);

  test('no element that runs code or loads a document reaches the page', () => {
    for (const tag of ['<iframe', '<script', '<object', '<embed']) expect(html()).not.toContain(tag);
  });

  test('an element nobody listed stays out: custom, MathML, SVG', () => {
    const page = render([
      '<x-foo ongesturestart="window.fromTheFile=1">x</x-foo>',
      '<math><mtext href="about:blank">x</mtext></math>',
      '<svg><a xlink:href="https://example.test"><text>x</text></a></svg>',
    ].join('\n\n'));
    for (const tag of ['<x-foo', '<math', '<mtext', '<svg']) expect(page).not.toContain(tag);
  });

  test('an element of the list loses every `on…` attribute', () => {
    const tags = ['div', 'span', 'a', 'td', 'details', 'button', 'input', 'img', 'video'];
    const page = render(tags.map((t) => `<${t} is="x-y" ongesturestart="f()" onclick="f()" onfocusin="f()" onerror="f()">x</${t}>`).join('\n\n'));
    expect(page).toContain('<button');
    expect(page).not.toMatch(/\son[a-z]+=/i);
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

  test('a footnote and an anchor lead to their place in the file', () => {
    const page = render('Text[^1] and [below](#below)\n\n<a name="below"></a>\n\n[^1]: note\n');
    for (const place of ['user-content-fn-1', 'user-content-fnref-1']) {
      expect(page).toMatch(new RegExp(`<a [^>]*href="#${place}"`));
      expect(page).toContain(`id="${place}"`);
    }
    expect(page).toMatch(/<a [^>]*href="#below"/);
    expect(page).toContain('name="below"');
  });

  test('a link emptied by the renderer stays text: an empty `href` reloads the app', () => {
    expect(render('[call](tel:+390000)')).not.toContain('<a');
  });

  test('a web link keeps its title', () => {
    expect(render('[site](https://example.test "the site")')).toContain('title="the site"');
  });
});
