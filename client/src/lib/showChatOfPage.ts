/**
 * A page that needs the person (a login wall) lives in the window of its chat:
 * if that chat is not on screen, raising the app shows nothing. Open the chat
 * first (TOPIC-BROWSER-06).
 *
 * Pure over injected effects, so it is tested without a DOM.
 */
export interface ShowChatEffects {
  refresh(): Promise<void>;
  /** The chat whose window holds the page, `prefer` asked first. */
  owner(contextId: string, prefer?: string): string | null;
  onScreen(topicId: string): boolean;
  /** Another window shows that chat, or this one is not the one that opens it. */
  elsewhere(topicId: string): boolean;
  open(topicId: string): void;
  onDoor(listener: (topicId: string) => void): () => void;
}

/** How long the chat has to mount before the page is focused anyway. */
export const CHAT_MOUNT_TIMEOUT_MS = 5000;

export async function showChatOfPage(contextId: string, topicId: string | undefined, fx: ShowChatEffects): Promise<void> {
  if (!fx.owner(contextId, topicId)) await fx.refresh();
  const owner = fx.owner(contextId, topicId);
  if (!owner || fx.onScreen(owner) || fx.elsewhere(owner)) return;
  await new Promise<void>((resolve) => {
    const done = () => { clearTimeout(timer); stop(); resolve(); };
    const stop = fx.onDoor((id) => { if (id === owner) done(); });
    const timer = setTimeout(done, CHAT_MOUNT_TIMEOUT_MS);
    fx.open(owner);
  });
}
