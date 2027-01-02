/**
 * Whether a chat waits for the person of this app by name: one definition for the page and for the server's badge
 * (`native/server-attention/src/attention/named.rs`), held together by `ask-of-owner.cases.json`.
 */
import type { CloseState } from './close-state';

/**
 * What the chat waits for from the person of this app, in its own words, or null.
 * A person it waits for is written «who: what»: with their name it is their turn,
 * with anybody else's (a colleague, another chat) it is a wait like the others.
 */
export function askOfOwner(state: Pick<CloseState, 'waits'> | null | undefined, owner: string | null): string | null {
  const first = owner?.trim().split(/\s+/)[0]?.toLocaleLowerCase();
  if (!state || !first) return null;
  for (const w of state.waits) {
    if (w.kind !== 'person') continue;
    const at = w.label.indexOf(':');
    const who = (at < 0 ? w.label : w.label.slice(0, at)).toLocaleLowerCase();
    if (who.split(/[^\p{L}\p{N}]+/u)[0] === first) return at < 0 ? '' : w.label.slice(at + 1).trim();
  }
  return null;
}
