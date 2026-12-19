/**
 * A sidebar panel that gets a JSON error answer says one Italian sentence.
 *
 * @covers UPDATER-04
 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { ErrorLine } from './ErrorLine';
import { readErrorBody } from '../../lib/apiBase';

describe('ErrorLine', () => {
  test('a JSON envelope shows its sentence, not braces', () => {
    const html = renderToStaticMarkup(<ErrorLine text={'{"error":"Server in avvio"}'} />);
    expect(html).toContain('Server in avvio');
    expect(html).not.toContain('{');
  });
  test('JSON with no sentence shows the generic Italian line', () => {
    const html = renderToStaticMarkup(<ErrorLine text={'{"ok":false,"status":"starting"}'} />);
    expect(html).toContain('Qualcosa non ha funzionato');
    expect(html).not.toContain('{');
  });
  test('the request door no longer hands JSON without a sentence to the panels', () => {
    expect(readErrorBody('{"ok":false,"status":"starting"}', 'Service Unavailable').message).toBe('Service Unavailable');
  });
});
