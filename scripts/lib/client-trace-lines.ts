/** The log lines of a client trace batch: bounded, printable, one per event. */

const MAX_EVENTS = 50;
const MAX_EVENT_CHARS = 80;
const MAX_FIELDS_CHARS = 600;

/**
 * What a log line can carry. Cut to `max` characters first, so the work is
 * bounded whatever came in. Then printable ASCII stays as it is, and any other
 * character becomes a `\uXXXX` escape, so an accented path stays readable. The
 * ones that could split a line or change its colours (C0 and C1 controls,
 * U+007F, U+0085, U+2028, U+2029: newline, CR and ANSI among them) become "?".
 */
function printable(value: string, max: number): string {
  const cut = value.length > max ? value.slice(0, max) : value;
  let out = "";
  for (let i = 0; i < cut.length; i++) {
    const c = cut.charCodeAt(i);
    if (c >= 0x20 && c < 0x7f) out += cut[i];
    else if (c < 0x20 || c === 0x7f || (c >= 0x80 && c <= 0x9f) || c === 0x2028 || c === 0x2029) out += "?";
    else out += `\\u${c.toString(16).padStart(4, "0")}`;
  }
  return cut.length < value.length ? `${out}...` : out;
}

/**
 * The log lines of one batch, or null when the body is not a batch.
 *
 * `clientId` is the tab id the client sends as `X-Client-Id`, so the lines of
 * one window can be told apart from another's. `at` is the client's clock,
 * printed as such: a batch that waited out a server restart arrives late, and
 * the order that matters is the one on the client.
 */
export function formatClientTraceLines(body: unknown, clientId: string | null): string[] | null {
  const events = (body as { events?: unknown } | null)?.events;
  if (!Array.isArray(events) || events.length === 0 || events.length > MAX_EVENTS) return null;
  const who = clientId ? printable(clientId, 16) : "?";
  const lines: string[] = [];
  for (const raw of events) {
    const e = raw as { at?: unknown; event?: unknown; fields?: unknown } | null;
    if (!e || typeof e.event !== "string" || typeof e.at !== "number" || !Number.isFinite(e.at)) return null;
    let fields = "";
    if (e.fields !== undefined) {
      try {
        fields = printable(JSON.stringify(e.fields) ?? "", MAX_FIELDS_CHARS);
      } catch {
        fields = "(unserializable)";
      }
    }
    const at = new Date(e.at);
    const when = Number.isNaN(at.getTime()) ? "?" : at.toISOString();
    lines.push(`[client-trace] ${when} ${who} pane-attach ${printable(e.event, MAX_EVENT_CHARS)} ${fields}`.trimEnd());
  }
  return lines;
}
