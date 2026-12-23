/**
 * A native pane drops whenever the window that hosts it stops running its
 * JavaScript (NATIVE-HOST-07), and reconnects by itself seconds later. Without
 * this, every tool call in between answered 502 or silently drove a headless
 * page instead (NATDEL-05).
 */
import { nativeDelegateRegistry as panes } from "./browser-native-delegate";
import { READ_ONLY_BROWSER_ENDPOINTS, toolNameToEndpoint } from "./browser-tool-spec";

const NOTES = {
  returned: "The native pane dropped and reconnected by itself. Check the page with browser_observe before relying on it.",
  gone: "The native pane did not come back: this ran on the server's headless browser, which is another page (login and typed input are not there).",
};

const CANCELLED = "cancelled: the request was stopped, nothing was sent to the page";
const LOST = "the native pane did not come back, so this action was NOT run: the server's headless browser is another page. Reopen the pane with open_browser_pane, then retry.";
const PENDING = "the native pane is still reconnecting: nothing was run, retry in a moment.";

/** Past the drop's own wait, so only a call that started long before it gives up first. */
const CALL_MARGIN_MS = 5_000;

export async function withPaneRecovery(
  toolName: string,
  contextId: string,
  signal: AbortSignal | undefined,
  run: () => Promise<unknown>,
): Promise<unknown> {
  const reads = READ_ONLY_BROWSER_ENDPOINTS.has(toolNameToEndpoint(toolName));
  // Opening a page is the one action that needs no page to be there already.
  const opens = toolName === "browser_open";
  const deadline = Date.now() + panes.returnTimeoutMs + CALL_MARGIN_MS;
  let returned = false;

  /** Wait for the pane, and say why the call must not go on, if it must not. */
  async function refusal(): Promise<{ error: string } | null> {
    const state = await panes.awaitReturn(contextId, { signal, timeoutMs: deadline - Date.now() });
    if (signal?.aborted) return { error: CANCELLED };
    if (state === "pending") return { error: PENDING };
    if (state === "returned") returned = true;
    if (!reads && !opens && panes.paneState(contextId) === "lost") return { error: LOST };
    return null;
  }

  const refused = await refusal();
  if (refused) return refused;
  const wasLost = panes.paneState(contextId) === "lost";
  const drops = panes.dropCount(contextId);
  let result = await run();
  const error = (result as { error?: unknown } | null)?.error;
  if (typeof error === "string" && panes.dropCount(contextId) > drops) {
    // Looking twice is free; clicking twice is a click nobody asked for.
    if (!reads) {
      return {
        error: `${error}. The pane reconnects by itself: this action may or may not have run, check with browser_observe before repeating it.`,
      };
    }
    const stopped = await refusal();
    if (stopped) return stopped;
    // Back already, before the failed op was read: nobody waited for it.
    returned ||= !panes.paneState(contextId);
    result = await run();
  }
  const unheard = panes.takeReturnNotice(contextId);
  if (!result || typeof result !== "object") return result;
  const failed = "error" in result;
  if (opens && wasLost && !failed) panes.forgetLost(contextId);
  if (wasLost || panes.paneState(contextId) === "lost") return { ...result, pane_note: NOTES.gone };
  return returned || unheard ? { ...result, pane_note: NOTES.returned } : result;
}
