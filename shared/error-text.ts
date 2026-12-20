/**
 * Turns a provider error line that carries a raw JSON body into one readable
 * Italian sentence (card 3b1f876c).
 *
 * Providers answer errors as `API 429: {"type":"error","error":{"message":"…"}}`
 * and that text used to be stored and shown as is (sidebar row preview). The
 * server applies this where the error is written and where the preview is cut;
 * the client applies it to the live frames. The sentence depends on the HTTP
 * status only, so the English detail and the JSON never reach the person.
 * Pure and idempotent: a text that is not such a line comes back untouched.
 */

/** An error line of a failed turn: `API 429: {…}`, with or without the warning sign. */
const API_ERROR_LINE = /^\s*(⚠️\s*)?API (\d{3}):/;

/** Italian chat text written by the server, like the other turn notices. */
function sentenceFor(status: number): string {
  if (status === 429) return "Troppe richieste al servizio: riprova tra poco."; // allow-italian: chat text written by the server
  if (status === 401 || status === 403) return "Accesso al servizio non autorizzato."; // allow-italian: chat text written by the server
  if (status === 529 || status >= 500) return "Il servizio non risponde: riprova tra poco."; // allow-italian: chat text written by the server
  return "Il servizio ha risposto con un errore."; // allow-italian: chat text written by the server
}

export function readableErrorText(raw: string): string {
  const line = API_ERROR_LINE.exec(raw);
  // Only the error lines, and only when they carry a JSON body: a normal message may hold inline JSON on purpose.
  if (!line || !raw.includes("{")) return raw;
  return `${line[1] ? "⚠️ " : ""}${sentenceFor(Number(line[2]))}`;
}
