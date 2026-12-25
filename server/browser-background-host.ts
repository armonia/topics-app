/**
 * A native page for an agent's card tab that nobody is showing.
 *
 * Without one the call runs on the server's headless Chromium, which some sites
 * refuse, and the only way to get WKWebView was to open the tab on the person's
 * screen and leave it there. Before such a call the server asks the desktop app
 * of THIS machine to mount the page in the background, and waits for it to
 * register as the context's executor. No answer means the headless page, as before.
 *
 * WHY NOT A WEBSOCKET FRAME. The app's page is suspended while the app is out of
 * sight, so it never handles one. The Rust shell is not: it keeps one request
 * open here (`GET /__daemon/background-browser`) and reads an order per line. It
 * keeps the app awake from `host` to `release`, and drops every hold when the
 * connection ends (desktop-tauri `browser_background.rs`).
 */
import type { NativeDelegateRegistry } from "./browser-native-delegate";
import type { BackgroundHostKind } from "../shared/browser-ws-messages";

export type BackgroundOrder =
  | { op: "host"; contextId: string; url: string; agentTopicId?: string }
  /** The page is mounted, but the app no longer knows it has to stay awake. */
  | { op: "hold"; contextId: string }
  | { op: "release"; contextId: string };

export interface BackgroundShellLink {
  /** The shell's request. One app at a time: a second one is refused while the first lives. */
  open(): Response;
  /** False when no app is listening. */
  send(order: BackgroundOrder): boolean;
  connected(): boolean;
  onClosed(listener: () => void): void;
}

export function createBackgroundShellLink(): BackgroundShellLink {
  let current: ReadableStreamDefaultController<Uint8Array> | null = null;
  const closed = new Set<() => void>();
  const encoder = new TextEncoder();

  const drop = (controller: ReadableStreamDefaultController<Uint8Array>): void => {
    if (current !== controller) return;
    current = null;
    for (const listener of closed) listener();
  };

  return {
    open() {
      if (current) return Response.json({ error: "another desktop app is already connected" }, { status: 409 });
      let mine: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          mine = controller;
          current = controller;
          // Something to send, so the head leaves now and not with the first order.
          controller.enqueue(encoder.encode("\n"));
        },
        cancel() { drop(mine); },
      });
      return new Response(body, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } });
    },
    send(order) {
      const controller = current;
      if (!controller) return false;
      try {
        controller.enqueue(encoder.encode(`${JSON.stringify(order)}\n`));
        return true;
      } catch {
        drop(controller);
        return false;
      }
    },
    connected: () => current !== null,
    onClosed(listener) { closed.add(listener); },
  };
}

/** The process-wide link: the daemon route opens it, the requester sends on it. */
export const backgroundShellLink = createBackgroundShellLink();

export interface BackgroundHostDeps {
  registry: Pick<NativeDelegateRegistry, "isDelegated" | "paneState">;
  link: Pick<BackgroundShellLink, "send" | "connected" | "onClosed">;
  /** Is the context's executor a page no window is showing? */
  isBackground: (contextId: string) => boolean;
  /** Where the tab is now, for the page to open on. */
  urlFor: (contextId: string) => string;
  /** The agent working on the card, whose turn keeps the page. */
  agentOf: (contextId: string) => { topicId: string; sessionKey: string } | null;
  waitMs?: number;
  pollMs?: number;
  /** After a page that did not come, that context is not waited for again for this long. */
  retryAfterMs?: number;
  now?: () => number;
}

export interface BackgroundPages {
  /** Null when there is nothing to wait for, so the call goes on in the same tick. */
  ensure(contextId: string): Promise<void> | null;
  /** The tab is gone: closed, or its card archived. */
  release(contextId: string): void;
  /** That agent's turn is over: none of its pages has to stay. */
  releaseSession(sessionKey: string): void;
}

export function createBackgroundPages(deps: BackgroundHostDeps): BackgroundPages {
  const waitMs = deps.waitMs ?? 8_000;
  const pollMs = deps.pollMs ?? 100;
  const retryAfterMs = deps.retryAfterMs ?? 60_000;
  const now = deps.now ?? Date.now;
  /** The contexts the app was told to stay awake for, with the session they work for. */
  const held = new Map<string, string | null>();
  const silentUntil = new Map<string, number>();
  const asking = new Map<string, Promise<void>>();

  // The app dropped its holds with the connection, and the next app has none.
  deps.link.onClosed(() => held.clear());

  function release(contextId: string): void {
    silentUntil.delete(contextId);
    if (held.delete(contextId)) deps.link.send({ op: "release", contextId });
  }

  async function ask(contextId: string): Promise<void> {
    const agent = deps.agentOf(contextId);
    held.set(contextId, agent?.sessionKey ?? null);
    deps.link.send({
      op: "host", contextId, url: deps.urlFor(contextId),
      ...(agent ? { agentTopicId: agent.topicId } : {}),
    });
    const deadline = now() + waitMs;
    while (now() < deadline) {
      // Let go meanwhile (the turn ended, the app quit): nothing to wait for.
      if (deps.registry.isDelegated(contextId) || !held.has(contextId)) return;
      await new Promise((r) => setTimeout(r, pollMs));
    }
    // Only this page: the others may be answering.
    release(contextId);
    silentUntil.set(contextId, now() + retryAfterMs);
    console.warn(`[browser] no background native pane for ${contextId}: using the headless page`);
  }

  return {
    ensure(contextId) {
      if (!deps.link.connected()) return null;
      if (deps.registry.isDelegated(contextId)) {
        // The page outlived the connection (a server restart): awake again.
        if (!held.has(contextId) && deps.isBackground(contextId)) {
          held.set(contextId, deps.agentOf(contextId)?.sessionKey ?? null);
          deps.link.send({ op: "hold", contextId });
        }
        return null;
      }
      // Card tabs only. A pane that just dropped is waited for by the recovery.
      if (!contextId.startsWith("task-") || deps.registry.paneState(contextId) === "dropped") return null;
      const until = silentUntil.get(contextId);
      if (until !== undefined) {
        if (now() < until) return null;
        silentUntil.delete(contextId);
      }
      let pending = asking.get(contextId);
      if (!pending) {
        pending = ask(contextId).finally(() => asking.delete(contextId));
        asking.set(contextId, pending);
      }
      return pending;
    },
    release,
    releaseSession(sessionKey) {
      for (const [contextId, session] of held) if (session === sessionKey) release(contextId);
    },
  };
}

/** The two `ws.data` fields that say who hosts a page in the background. */
export interface ExecutorSeat {
  backgroundHost?: BackgroundHostKind;
  clientId?: string | null;
}

/**
 * Does a live executor keep its place when `next` asks for it? A real pane always
 * does. A background page gives way to a pane and to its own reconnection, but
 * not to the background page of a second app.
 */
export function keepsExecutor(current: ExecutorSeat, next: ExecutorSeat | undefined): boolean {
  if (!current.backgroundHost) return true;
  return !!next?.backgroundHost && next.clientId !== current.clientId;
}

let pages: BackgroundPages | null = null;

/** Wired at boot; unset (tests, builds without it) the dispatcher does nothing. */
export function setBackgroundPages(next: BackgroundPages | null): void {
  pages = next;
}

export function ensureBackgroundPane(contextId: string): Promise<void> | null {
  return pages ? pages.ensure(contextId) : null;
}

export function releaseBackgroundPane(contextId: string): void {
  pages?.release(contextId);
}
