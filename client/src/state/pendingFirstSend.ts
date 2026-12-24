/**
 * The first message of a new chat, kept on disk while its topic is being made.
 *
 * Sending clears the composer, and clearing the composer erases the saved
 * draft text. From then until the server answers `POST /api/topics` the message
 * lived only in memory (the staged bubble): an app restart in that window lost
 * it. So `promoteDraft` writes it here BEFORE the request and removes it once
 * the topic exists. If the app restarts in between, the draft pane reads it
 * back into its field (`takePendingFirstSend`), and the person sends again.
 *
 * While the request is out in THIS page the message is in the conversation,
 * and the pane, which may be drawn only now, must not put it in the field too.
 */
import { draftTextKey, setDraftDirty } from './draftPane';
import { firstSendsInFlight as inFlight } from './firstSendsInFlight';

const pendingKey = (draftId: string): string => `first-send:${draftId}`;

export function savePendingFirstSend(draftId: string, text: string): void {
  inFlight.add(draftId);
  try { localStorage.setItem(pendingKey(draftId), text); } catch { /* storage refused: same loss as before this existed */ }
}

export function clearPendingFirstSend(draftId: string): void {
  inFlight.delete(draftId);
  try { localStorage.removeItem(pendingKey(draftId)); } catch { /* nothing stored */ }
}

/**
 * The chat was not born: the text goes back to the draft's field. On disk
 * first, under the key the field is drawn from: a refusal can land before the
 * pane exists, when nobody hears the event yet.
 */
export function returnFirstSend(draftId: string, text: string): void {
  let kept = false;
  try { localStorage.setItem(draftTextKey(draftId), text); kept = true; } catch { /* storage refused: the event below is all there is */ }
  if (kept) clearPendingFirstSend(draftId);
  else inFlight.delete(draftId);
  setDraftDirty(draftId, true);
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('topics:seed-composer', { detail: { topicId: draftId, text } }));
}

/** The unsent first message of a draft, removed from storage as it is read (the draft text key takes over). */
export function takePendingFirstSend(draftId: string): string {
  if (inFlight.has(draftId)) return '';
  try {
    const text = localStorage.getItem(pendingKey(draftId)) ?? '';
    if (text) localStorage.removeItem(pendingKey(draftId));
    return text;
  } catch {
    return '';
  }
}
