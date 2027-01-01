import './i18n-live-words';

/**
 * An effort level in the person's words, never the engine's («xhigh»). With
 * provider Automatic no level is known: it says so instead of disappearing, so
 * the effort in force never needs a menu to be read (card 067a1f5b). A level
 * this catalogue does not know is shown as the engine calls it.
 */
export function effortBadgeLabel(tier: string | null | undefined, tr: (key: string) => string): string {
  const key = `effort.${tier || 'auto'}`;
  const said = tr(key);
  return said === key && tier ? tier : said;
}
