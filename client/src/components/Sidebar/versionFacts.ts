/** Small facts about the running build, said the same way by the menu and the Settings page. */
import '../../lib/i18n-settings-words';
import { isDesktop } from '../../lib/shell';

export function platformLabel(): string {
  // The desktop shell exposes no native platform field: it is read off the user
  // agent so a mac, win or linux build is not labelled «Web».
  if (isDesktop) {
    const ua = navigator.userAgent;
    if (/Mac/i.test(ua)) return 'macOS';
    if (/Win/i.test(ua)) return 'Windows';
    if (/Linux/i.test(ua)) return 'Linux';
  }
  return 'Web';
}

/** How long ago the bundle was built, in words; `null` when the date cannot be read. */
export function buildAge(buildDate: string, now: number, tr: (key: string, params?: Record<string, number>) => string): string | null {
  const t = Date.parse(buildDate);
  if (!Number.isFinite(t)) return null;
  const min = Math.floor((now - t) / 60_000);
  if (min < 1) return tr('version.agoNow');
  if (min < 60) return tr('version.agoMin', { n: min });
  const h = Math.floor(min / 60);
  if (h < 24) return tr('version.agoHours', { n: h });
  return tr('version.agoDays', { n: Math.floor(h / 24) });
}
