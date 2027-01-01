/**
 * A turn that has nothing to say ends with a word of the protocol (`NO_REPLY`, `ANNOUNCE_SKIP`): never drawn, in the
 * chat, in the column or in the bell. It can be glued to the last sentence, where two blocks of a turn were joined.
 */
const TRAILING_MARKER = /(?<![A-Z_])(?:NO_REPLY|ANNOUNCE_SKIP)\s*$/;

export function stripSilentMarker(text: string): string {
  return text.replace(TRAILING_MARKER, '').trim();
}
