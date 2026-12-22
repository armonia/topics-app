/**
 * A native pane drops whenever the window that hosts it stops running its
 * JavaScript (NATIVE-HOST-07), and reconnects by itself seconds later. Without
 * this, every tool call in between answered 502 or silently drove a headless
 * page instead (NATDEL-05).
 */
import { nativeDelegateRegistry } from "./browser-native-delegate";
import { READ_ONLY_BROWSER_ENDPOINTS, toolNameToEndpoint } from "./browser-tool-spec";

const NOTES = {
  returned: "The native pane dropped and reconnected by itself. Check the page with browser_observe before relying on it.",
  gone: "The native pane did not come back: this ran on the server's headless browser and page state (login, typed input) may be lost.",
};

export async function withPaneRecovery(
  toolName: string,
  contextId: string,
  run: () => Promise<unknown>,
): Promise<unknown> {
  await nativeDelegateRegistry.awaitReturn(contextId);
  const before = nativeDelegateRegistry.dropCount(contextId);
  let result = await run();
  const error = (result as { error?: unknown } | null)?.error;
  if (typeof error === "string" && nativeDelegateRegistry.dropCount(contextId) > before) {
    // Looking twice is free; clicking twice is a click nobody asked for.
    if (READ_ONLY_BROWSER_ENDPOINTS.has(toolNameToEndpoint(toolName))) {
      await nativeDelegateRegistry.awaitReturn(contextId);
      result = await run();
    } else {
      return {
        error: `${error}. The pane reconnects by itself: this action may or may not have run, check with browser_observe before repeating it.`,
      };
    }
  }
  const notice = nativeDelegateRegistry.takeNotice(contextId);
  if (!notice || !result || typeof result !== "object") return result;
  return { ...result, pane_note: NOTES[notice] };
}
