/** How a message reads its own words and its hour. */

// Detect emoji-only messages (1-5 emojis/symbols with no other text).
// ZWJ (\u200d) and VS16 (\ufe0f) are intentional allow-listed *filler*
// codepoints so emoji ZWJ sequences (\ud83d\udc68\u200d\ud83d\udc69\u200d\ud83d\udc67) and variation-selector emoji (\u270c\ufe0f)
// still pass \u2014 they are matched per-codepoint inside the quantified class, not
// as a single grapheme. The lint flag is a false positive for this usage.
// eslint-disable-next-line no-misleading-character-class
const SYMBOLS_ONLY = /^[\p{Emoji_Presentation}\p{Extended_Pictographic}\u200d\ufe0f\u2713\u2714\u2715\u2716\u2718\u2022\s]{1,10}$/u;
export const isSymbolsOnly = (content: string): boolean => {
  const trimmed = content.trim();
  if (trimmed.length === 0 || trimmed.length > 20) return false;
  return SYMBOLS_ONLY.test(trimmed) && !/[a-zA-Z0-9]/.test(trimmed);
};

export const formatTimestamp = (ts: string, tr: (key: string, vars?: Record<string, string | number>) => string, loc: string): string => {
  try {
    const date = new Date(ts);
    const now = new Date();
    const diffMs = now.getTime() - date.getTime();
    const diffMin = Math.floor(diffMs / 60000);
    if (diffMin < 1) return tr('chat.time.justNow');
    if (diffMin < 60) return tr('chat.time.minutesAgo', { n: diffMin });
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return date.toLocaleTimeString([loc], { hour: '2-digit', minute: '2-digit' });
    return date.toLocaleDateString([loc], { month: 'short', day: 'numeric' }) + ' ' + date.toLocaleTimeString([loc], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
};
