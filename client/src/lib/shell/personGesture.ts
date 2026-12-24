// Who may be asked for the person's signature, decided in ONE place.
//
// The server refuses some writes with 403 `person_only`. What follows interrupts the person: the notice that
// offers to register a key, a Touch ID, a passkey prompt. A write the app sends by itself (a chat being born,
// a restore, a sync) must never do that: on 23/12 a new chat carried the last autonomy chosen elsewhere, the
// server refused it, and "Your signature is needed" flashed in front of someone who had only opened a chat.
//
// So asking is OPT-IN: the call that carries out something the person just chose says `personGesture: true`,
// and everything else gets its refusal back untouched. A user activation is not a substitute for the mark:
// the Enter that sends the first message is one, and the writes it drags along were not chosen by it.

/** A `fetch` init that can say "the person just asked for this". `fetch` itself ignores the extra key. */
export interface GestureInit extends RequestInit {
  personGesture?: true;
}

/** The same mark, for the API helpers that build their init themselves. */
export type GestureOptions = Pick<GestureInit, 'personGesture'>;

async function isPersonOnly(res: Response): Promise<boolean> {
  if (res.status !== 403) return false;
  try {
    return ((await res.clone().json()) as { code?: unknown }).code === 'person_only';
  } catch {
    return false;
  }
}

/** Was this write refused for want of the person's signature, and did the person ask for it? */
export async function mayAskThePerson(res: Response, init: GestureInit | undefined): Promise<boolean> {
  return init?.personGesture === true && isPersonOnly(res);
}
