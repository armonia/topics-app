/**
 * A native pane for an agent's card tab that nobody is showing.
 *
 * Without one the call runs on the server's headless Chromium, which some sites
 * refuse, and the only way to get WKWebView was to open the tab on the person's
 * screen and leave it there. Before such a call the server asks the desktop app
 * of THIS machine (macOS only) to mount the page in the background, and waits
 * for it to register as the context's executor. Nothing answering means the
 * headless page, as before.
 */
import type { NativeDelegateRegistry } from "./browser-native-delegate";

export interface BackgroundHostSocket {
  readyState: number;
  data: { desktopShell?: boolean };
  send(payload: string): unknown;
}

export interface BackgroundHostDeps {
  registry: Pick<NativeDelegateRegistry, "isDelegated" | "paneState">;
  /** The app's main WebSockets (`/ws`). */
  sockets: () => Iterable<BackgroundHostSocket>;
  platform: string;
  /** Where the tab is now, for the page to open on. */
  urlFor: (contextId: string) => string;
  waitMs?: number;
  pollMs?: number;
  /** After a request nobody answered (an older app), do not wait again for this long. */
  retryAfterMs?: number;
  now?: () => number;
}

/** Null when there is nothing to wait for, so the call goes on in the same tick. */
export type EnsureBackgroundPane = (contextId: string) => Promise<void> | null;

export function createBackgroundPaneRequester(deps: BackgroundHostDeps): EnsureBackgroundPane {
  const waitMs = deps.waitMs ?? 8_000;
  const pollMs = deps.pollMs ?? 100;
  const retryAfterMs = deps.retryAfterMs ?? 60_000;
  const now = deps.now ?? Date.now;
  let silentUntil = 0;
  const asking = new Map<string, Promise<void>>();

  async function ask(contextId: string): Promise<void> {
    const shells = [...deps.sockets()].filter((s) => s.data.desktopShell && s.readyState === 1);
    if (shells.length === 0) return;
    const frame = JSON.stringify({ type: "browser:host-background", contextId, url: deps.urlFor(contextId) });
    for (const shell of shells) {
      try { shell.send(frame); } catch { /* a dying socket: the others still hear it */ }
    }
    const deadline = now() + waitMs;
    while (now() < deadline) {
      if (deps.registry.isDelegated(contextId)) return;
      await new Promise((r) => setTimeout(r, pollMs));
    }
    silentUntil = now() + retryAfterMs;
    console.warn(`[browser] no background native pane for ${contextId}: using the headless page`);
  }

  return (contextId) => {
    // Card tabs only. A pane that just dropped is waited for by the recovery.
    if (deps.platform !== "darwin" || !contextId.startsWith("task-")) return null;
    if (deps.registry.isDelegated(contextId) || deps.registry.paneState(contextId) === "dropped") return null;
    if (now() < silentUntil) return null;
    let pending = asking.get(contextId);
    if (!pending) {
      pending = ask(contextId).finally(() => asking.delete(contextId));
      asking.set(contextId, pending);
    }
    return pending;
  };
}

let requester: EnsureBackgroundPane | null = null;

/** Wired at boot; unset (tests, builds without it) the dispatcher does nothing. */
export function setBackgroundPaneRequester(next: EnsureBackgroundPane | null): void {
  requester = next;
}

export function ensureBackgroundPane(contextId: string): Promise<void> | null {
  return requester ? requester(contextId) : null;
}
