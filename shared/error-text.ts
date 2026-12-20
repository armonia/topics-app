/**
 * Turns an error text that carries a raw JSON body into a readable line.
 *
 * Providers answer errors as `API 429: {"type":"error","error":{"message":"…"}}`
 * and that text used to be stored and shown as is (sidebar row preview, card
 * 3b1f876c). The server applies this where the error is written and where the
 * preview is cut; the client applies it to the live frames. Pure and
 * idempotent: a text with no JSON object comes back untouched.
 */

const FALLBACK = "errore del servizio"; // allow-italian: chat text written by the server, like the other turn notices

/** The human sentence inside a parsed error body, or null when it has none. */
function sentenceOf(value: unknown, depth = 0): string | null {
  if (typeof value === "string") return value.trim() || null;
  if (!value || typeof value !== "object" || depth > 3) return null;
  const fields = value as Record<string, unknown>;
  for (const key of ["message", "detail", "error", "reason"]) {
    const found = sentenceOf(fields[key], depth + 1);
    if (found) return found;
  }
  return null;
}

/** End index (exclusive) of the balanced `{…}` starting at `start`, or -1 if it never closes. */
function closingBrace(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i + 1;
  }
  return -1;
}

/** The line chat-finalize writes for a failed turn: `⚠️ API 429: {…}`. Nothing else is touched. */
const API_ERROR_LINE = /^\s*⚠️\s*API \d{3}:/;

export function readableErrorText(raw: string): string {
  // Only the error lines: a normal message may carry inline JSON on purpose.
  if (!API_ERROR_LINE.test(raw)) return raw;
  let out = "";
  let at = 0;
  for (;;) {
    const open = raw.indexOf('{"', at);
    if (open < 0) break;
    out += raw.slice(at, open);
    const end = closingBrace(raw, open);
    if (end < 0) {
      // Cut short (a preview is clipped): what is left is JSON noise.
      out += FALLBACK;
      return out.trim();
    }
    let sentence: string | null = null;
    try { sentence = sentenceOf(JSON.parse(raw.slice(open, end))); } catch { /* not JSON */ }
    out += sentence ?? FALLBACK;
    at = end;
  }
  return (out + raw.slice(at)).trim();
}
