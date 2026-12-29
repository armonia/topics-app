/**
 * THE CLOCK OF AN IPAD LYING ON ITS SIDE LIES OVER THE APP.
 *
 * Opened from the Home screen, an iPad (27/12, 11-inch) told the page to keep
 * 32 points clear at the top when upright and 10 when lying down, under the
 * same status bar, 32 tall both ways: the time, the battery and the network
 * were drawn over the column's header and over the tabs. No status bar is that
 * short, so an inset under the shortest one there has been is the corner's
 * room and not the bar's, and the page keeps the bar's height itself.
 *
 * On the iOS 26.5 simulator the page starts below the bar and the inset is 0:
 * nothing to add there, and nothing is added.
 */

/** The status bar of an iPad since iPadOS 26. */
const STATUS_BAR_PX = 32;
/** The shortest status bar an iPad has had: 20, on the ones with a Home button. */
const MIN_BAR_PX = 20;

/** What the page has to keep clear at the top, or null to leave the system's own answer. */
export function statusBarInset({ tablet, standalone, inset }: { tablet: boolean; standalone: boolean; inset: number }): number | null {
  return tablet && standalone && inset > 0 && inset < MIN_BAR_PX ? STATUS_BAR_PX : null;
}

/** The system's own answer, without what this module wrote over it. */
function readInset(): number {
  document.documentElement.style.removeProperty('--sat');
  const probe = document.createElement('div');
  probe.style.cssText = 'position:fixed;visibility:hidden;padding-top:var(--sat, 0px)';
  document.body.append(probe);
  const inset = parseFloat(getComputedStyle(probe).paddingTop) || 0;
  probe.remove();
  return inset;
}

/** Keeps `--sat` true for as long as the page lives. Only an iPad opened from the Home screen listens. */
export function watchStatusBar(): void {
  // An iPad says it is a Mac, and a Mac has no touch.
  const tablet = /iPad/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  const standalone = (navigator as Navigator & { standalone?: boolean }).standalone === true;
  if (!tablet || !standalone) return;
  const apply = () => {
    const px = statusBarInset({ tablet, standalone, inset: readInset() });
    if (px !== null) document.documentElement.style.setProperty('--sat', `${px}px`);
  };
  apply();
  // The insets of a turned iPad arrive with its new size.
  window.addEventListener('resize', apply);
}
