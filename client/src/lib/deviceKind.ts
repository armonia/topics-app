/** What a device is, from the user agent it showed: «Safari, iOS», «App, macOS». One reader, so the two servers only keep the text. */

/** The system, or null when the text names none. An iPad that asks for desktop pages says it is a Mac: nothing in the text tells. */
export function systemOf(ua: string): string | null {
  if (/iPhone|iPad|iPod/.test(ua)) return 'iOS';
  if (/Android/.test(ua)) return 'Android';
  if (/Mac OS X|Macintosh/.test(ua)) return 'macOS';
  if (/Windows/.test(ua)) return 'Windows';
  if (/CrOS/.test(ua)) return 'ChromeOS';
  return /Linux/.test(ua) ? 'Linux' : null;
}

// The order matters: Edge, Opera and the browsers of iOS also say Chrome or Safari.
const BROWSERS: ReadonlyArray<[RegExp, string]> = [
  [/Edg(e|A|iOS)?\//, 'Edge'], [/OPR\/|Opera/, 'Opera'], [/FxiOS|Firefox\//, 'Firefox'], [/SamsungBrowser/, 'Samsung Internet'],
  [/CriOS|Chrome\//, 'Chrome'], [/Safari\//, 'Safari'],
];

/** `app` is the word for Topics itself: on Apple's engine it is the one that does not call itself Safari. */
export function deviceKind(ua: string | null | undefined, app: string): string | null {
  if (!ua || ua.startsWith('Topics/')) return null;
  const system = systemOf(ua);
  const browser = BROWSERS.find(([mark]) => mark.test(ua))?.[1] ?? (/AppleWebKit/.test(ua) && (system === 'macOS' || system === 'iOS') ? app : null);
  return [browser, system].filter(Boolean).join(', ') || null;
}
