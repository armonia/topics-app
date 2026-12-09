import type { Plugin } from 'vite';

/**
 * THE STREAMED ROW GROWING IS NOT THE ROWS ABOVE MOVING.
 *
 * react-virtuoso keeps the view still while the reader scrolls UP by watching
 * the list's total height: rows mounting above the viewport are measured,
 * their real size differs from the estimate, the total changes, and the
 * difference is scrolled away ("Upward scrolling compensation"). It cannot
 * tell that change from the LAST row growing, which in a chat is the answer
 * being streamed. So a reader dragging the transcript down mid-answer had the
 * content slide under the finger by every streamed line, and on an iPhone,
 * where Virtuoso parks the correction in a list offset until the scroll ends
 * (its iOS branch), the whole sum landed in one step when the finger lifted:
 * 8 corrections of 11-31 px, 169 px committed at once, CLS 0.24 on a 402x874
 * phone (reported 09/12 on the iPhone 16 Pro PWA).
 *
 * The fix is the one line of that diff, in the scan that computes the amount:
 * when the list's last item is rendered before and after, its own change of
 * size is taken out. Nothing sits below it, so its growth moves no row the
 * reader can see from above. Rows above re-measuring are still compensated.
 *
 * A transform of the dependency at bundle time rather than a patched
 * `node_modules`: the lockfile stays as it is, and an upgrade that changes
 * the code fails the build here, loudly, instead of losing the fix in silence.
 * The version is pinned exactly in package.json for that reason: 4.18.24
 * already minifies the scan differently. The same plugin serves dev, build and the unit test (`react-virtuoso` is
 * kept out of the dev pre-bundle so the transform sees it).
 */

/** The scan's signature in react-virtuoso 4.18 (minified names captured). */
const SCAN = /\(\[, (\w+), (\w+), (\w+)\], \[\{ bottom: (\w+), items: (\w+), offsetBottom: (\w+), totalCount: (\w+) \}, (\w+)\]\) => \{\n(\s*)const (\w+) = \4 \+ \6;\n\s*let (\w+) = 0;\n\s*return \2 === \7 && \1\.length > 0 && \5\.length > 0 && \(\5\[0\]\.originalIndex === 0 && \1\[0\]\.originalIndex === 0 \|\| \(\11 = \10 - \3, /;

const HELPER = 'lastRowGrowthOutOfUpwardFix';

/** How much of a total-height change is the last item's own growth (0 unless it is rendered in both states). */
export function lastRowGrowth(
  before: readonly { originalIndex?: number; size: number }[],
  after: readonly { originalIndex?: number; size: number }[],
  totalCount: number,
): number {
  const a = before[before.length - 1];
  const b = after[after.length - 1];
  return a && b && a.originalIndex === totalCount - 1 && b.originalIndex === totalCount - 1 ? b.size - a.size : 0;
}

/** Rewrites Virtuoso's upward-fix scan; throws when the code it expects is not there exactly once. */
export function patchVirtuosoUpwardFix(code: string): string {
  const matches = code.match(new RegExp(SCAN.source, 'g')) ?? [];
  if (matches.length !== 1) {
    throw new Error(`virtuosoLastRowGrowth: expected Virtuoso's upward scroll scan once, found it ${matches.length} times. Re-check the fix against the new version.`);
  }
  const patched = code.replace(SCAN, (whole, prev: string, _count: string, _height: string, _bottom: string, items: string, _offsetBottom: string, total: string) =>
    whole.replace(/ - (\w+), $/, ` - $1 - ${HELPER}(${prev}, ${items}, ${total}), `));
  return `${patched}\nfunction ${HELPER}(before, after, totalCount) { return (${lastRowGrowth.toString()})(before, after, totalCount); }\n`;
}

export function virtuosoLastRowGrowth(): Plugin {
  return {
    name: 'virtuoso-last-row-growth',
    enforce: 'pre',
    config: () => ({ optimizeDeps: { exclude: ['react-virtuoso'] } }),
    transform(code, id) {
      if (!/react-virtuoso[\\/]dist[\\/]index\.mjs/.test(id)) return null;
      return { code: patchVirtuosoUpwardFix(code), map: null };
    },
  };
}
