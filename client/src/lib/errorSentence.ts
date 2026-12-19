/**
 * A refusal, read the way a person would read it: one sentence, never JSON.
 *
 * Two halves. `reasonOf` is the SOURCE: it opens an error envelope the server
 * (or a proxy in front of it) sent and returns its sentence, whatever shape the
 * envelope has (`{ error: "..." }`, `{ error: { message } }`, `{ message }`).
 * `errorSentence` is the RENDER: whatever string reaches a row, it is turned
 * into a sentence if it still looks like JSON, so a new endpoint with a new
 * envelope cannot put a wall of braces in the sidebar.
 */

type Translate = (key: string, vars?: Record<string, string | number>) => string;

const SENTENCE_KEYS = ['error', 'message', 'detail', 'reason'] as const;

function sentenceIn(value: unknown, depth = 0): string | null {
  if (typeof value === 'string') return value.trim() || null;
  if (!value || typeof value !== 'object' || depth > 2) return null;
  const record = value as Record<string, unknown>;
  for (const key of SENTENCE_KEYS) {
    const found = sentenceIn(record[key], depth + 1);
    if (found) return found;
  }
  return null;
}

/** True when the text is a JSON object or array written out, i.e. not a sentence. */
export function looksLikeJson(text: string): boolean {
  const t = text.trim();
  if (!/^[{[]/.test(t)) return false;
  try { JSON.parse(t); return true; } catch { return /"\s*:/.test(t); }
}

/** The sentence inside an already-parsed body, or null when it holds none. */
export function reasonOf(body: unknown): string | null {
  const found = sentenceIn(body);
  return found && !looksLikeJson(found) ? found : null;
}

/** Text meant for a person: a sentence passes, JSON becomes its sentence or the generic one. */
export function errorSentence(text: string, tr: Translate): string {
  if (!looksLikeJson(text)) return text;
  try {
    const inner = reasonOf(JSON.parse(text.trim()));
    if (inner) return inner;
  } catch { /* truncated JSON: fall through to the generic sentence */ }
  return tr('error.generic');
}
