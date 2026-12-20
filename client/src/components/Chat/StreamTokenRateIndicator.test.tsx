/** @covers USAGE-23 */
import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { StreamTokenRateIndicator } from './StreamTokenRateIndicator';
import {
  beginStreamTokenRate,
  finishStreamTokenRate,
  forgetStreamTokenRate,
  recordStreamText,
  refreshStreamTokenRate,
} from '../../state/streamTokenRate';

const SESSION = 'indicator-test-session';

describe('StreamTokenRateIndicator', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    forgetStreamTokenRate(SESSION);
  });

  afterEach(() => {
    forgetStreamTokenRate(SESSION);
    jest.useRealTimers();
  });

  test('visually distinguishes the live estimate from final provider usage', () => {
    beginStreamTokenRate(SESSION);
    recordStreamText(SESSION, 'x'.repeat(40), 1_000);
    refreshStreamTokenRate(SESSION, 2_000);

    const live = renderToStaticMarkup(<StreamTokenRateIndicator sessionKey={SESSION} />);
    expect(live).toContain('data-rate-source="text-estimate"');
    expect(live).toContain('≈ ');
    expect(live).toContain('tok/s');

    finishStreamTokenRate(SESSION, 200, 3_000);
    const final = renderToStaticMarkup(<StreamTokenRateIndicator sessionKey={SESSION} />);
    expect(final).toContain('data-rate-source="usage"');
    expect(final).not.toContain('≈ ');
  });

  // The chat shows the turn's numbers without hovering (CHAT-LIVEBAR-01): a "0.0 tok/s"
  // while the model thinks or a tool works would read as a fault, so no rate is drawn.
  test('a rate that rounds to zero is not drawn', () => {
    beginStreamTokenRate(SESSION);
    recordStreamText(SESSION, 'x'.repeat(40), 1_000);
    refreshStreamTokenRate(SESSION, 600_000);
    expect(renderToStaticMarkup(<StreamTokenRateIndicator sessionKey={SESSION} />)).toBe('');
  });
});
