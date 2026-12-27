/**
 * A command in a line of text has to read as a link, and stay a button.
 * Its place in the Harness of a chat is checked in tests/e2e/context-layers.spec.ts.
 * @covers CTX-LAYERS-01
 */
import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { LinkButton } from '../../ui/primitives/Button';

test('it is underlined, and a button with no address', () => {
  const html = renderToStaticMarkup(<LinkButton testId="go" onClick={() => {}}>Tools</LinkButton>);
  expect(html).toMatch(/^<button type="button"/);
  expect(html).toMatch(/class="[^"]*\bunderline\b/);
  expect(html).not.toContain('href');
});
