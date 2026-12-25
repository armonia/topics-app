/**
 * The chat of a pane, as the keyboard reaches it: ⌥↑ and ⌥↓ walk through the
 * person's own messages (CHAT-MYPROMPTS-02). The key handler knows the pane,
 * the chat's `PromptNav` knows the messages.
 */
type Step = (dir: -1 | 1) => boolean;

const byPane = new Map<string, Step>();

export function registerPromptStep(paneId: string, step: Step): () => void {
  byPane.set(paneId, step);
  return () => { if (byPane.get(paneId) === step) byPane.delete(paneId); };
}

/** True when there was a message to go to. */
export function stepPrompt(paneId: string | null, dir: -1 | 1): boolean {
  return (paneId && byPane.get(paneId)?.(dir)) || false;
}
