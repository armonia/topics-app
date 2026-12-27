/**
 * A native page for an agent's card tab, or chat, that nobody is showing.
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
 *
 * A real pane does not mean a screen in sight (it may be locked), so the hold
 * also covers a pane, for as long as a turn of its agent runs.
 */
import type { NativeDelegateRegistry } from "./browser-native-delegate";
import type { BackgroundHostKind } from "../shared/browser-ws-messages";

export type BackgroundOrder =
  /** `chatTopicId`: not a card's tab, a page to file in that chat's window. */
  | { op: "host"; contextId: string; url: string; agentTopicId?: string; chatTopicId?: string }
  /** The page is mounted, but the app no longer knows it has to stay awake. */
  | { op: "hold"; contextId: string }
  /** The agent's turn is over: the page closes unless closing it would lose
   *  something, and either way it no longer keeps the app awake. `expired`: it
   *  has waited long enough, typed text or not. */
  | { op: "rest"; contextId: string; expired?: true }
  /** `keepPage`: only the hold ends; a page the app still keeps follows the rule of `rest`. */
  | { op: "release"; contextId: string; keepPage?: true };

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
  registry: Pick<NativeDelegateRegistry, "isDelegated" | "paneState" | "unregister">;
  link: Pick<BackgroundShellLink, "send" | "connected" | "onClosed">;
  /** Is the context's executor a page no window is showing? */
  isBackground: (contextId: string) => boolean;
  /** Where the tab is now, for the page to open on. */
  urlFor: (contextId: string) => string;
  /** The agent working on the card, whose turn keeps the page. */
  agentOf: (contextId: string) => { topicId: string; sessionKey: string } | null;
  /** The chat a context that is no card's belongs to, and whose window takes its page. */
  chatOf: (contextId: string) => { windowTopicId: string; sessionKey: string } | null;
  /** Does a pane, native or web, already show the context? */
  hasPane: (contextId: string) => boolean;
  /** Is a turn of that session running right now? */
  isWorking: (sessionKey: string) => boolean;
  /** How long a page may wait for the next turn: the time a chat's page with typed text has (`LOGIN_HOLD_MAX_MS`). */
  restMaxMs?: number;
  waitMs?: number;
  pollMs?: number;
  /** After a page that did not come, that context is not waited for again for this long. */
  retryAfterMs?: number;
  now?: () => number;
}

export interface BackgroundPages {
  /** Null when there is nothing to wait for, so the call goes on in the same tick. */
  ensure(contextId: string): Promise<void> | null;
  /** Wakes the native page of a context and waits for it. True when there is, or
   *  may still be, one: whoever only wanted a page to work on navigates nothing. */
  reclaim(contextId: string): Promise<boolean>;
  /** The tab is gone: closed, or its card archived. */
  release(contextId: string): void;
  /** That agent's turn is over: its pages are no longer in use. */
  restSession(sessionKey: string): void;
}

export function createBackgroundPages(deps: BackgroundHostDeps): BackgroundPages {
  const waitMs = deps.waitMs ?? 8_000;
  const pollMs = deps.pollMs ?? 100;
  const retryAfterMs = deps.retryAfterMs ?? 60_000;
  const restMaxMs = deps.restMaxMs ?? 10 * 60_000;
  const now = deps.now ?? Date.now;
  /** The contexts the app was told to stay awake for: the session they work for,
   *  and whether a real pane has the page. */
  const held = new Map<string, { sessionKey: string | null; pane: boolean }>();
  const silentUntil = new Map<string, number>();
  const asking = new Map<string, Promise<void>>();
  /** Pages waiting for the next turn of their session. The clock is here and not
   *  only in the app: its page is asleep while nothing holds it. */
  const resting = new Map<string, { sessionKey: string; timer: ReturnType<typeof setTimeout> }>();

  function endRest(contextId: string): boolean {
    clearTimeout(resting.get(contextId)?.timer);
    return resting.delete(contextId);
  }

  // The app dropped its holds with the connection, and the next app has none.
  deps.link.onClosed(() => {
    held.clear();
    for (const contextId of [...resting.keys()]) endRest(contextId);
  });

  function release(contextId: string): void {
    silentUntil.delete(contextId);
    const waiting = endRest(contextId);
    if (held.delete(contextId) || waiting) deps.link.send({ op: "release", contextId });
  }

  /** The hold of a real pane ends; the pane and its page stay. */
  function unholdPane(contextId: string): void {
    held.delete(contextId);
    endRest(contextId);
    deps.link.send({ op: "release", contextId, keepPage: true });
  }

  function holdForPane(contextId: string, sessionKey: string): void {
    endRest(contextId);
    held.set(contextId, { sessionKey, pane: true });
    deps.link.send({ op: "hold", contextId });
  }

  function rest(contextId: string, sessionKey: string): void {
    // A pane closed meanwhile has no executor left to say it was one.
    const pane = deps.registry.isDelegated(contextId) ? !deps.isBackground(contextId) : !!held.get(contextId)?.pane;
    // `rest` would leave the shell awake: nothing in the app ends a pane's hold.
    if (pane) return unholdPane(contextId);
    held.delete(contextId);
    endRest(contextId);
    // Forgotten here at once: a turn that starts now asks for the page again,
    // instead of driving an executor that is standing down.
    if (deps.registry.isDelegated(contextId) && deps.isBackground(contextId)) deps.registry.unregister(contextId);
    const timer = setTimeout(() => {
      // Back at work on something else: the end of that turn starts a new wait.
      if (deps.isWorking(sessionKey)) return;
      resting.delete(contextId);
      deps.link.send({ op: "rest", contextId, expired: true });
    }, restMaxMs);
    timer.unref?.();
    resting.set(contextId, { sessionKey, timer });
    deps.link.send({ op: "rest", contextId });
  }

  const isCardTab = (contextId: string): boolean => contextId.startsWith("task-");
  const sessionOf = (contextId: string): string | null =>
    (isCardTab(contextId) ? deps.agentOf(contextId) : deps.chatOf(contextId))?.sessionKey ?? null;

  /** `chatTopicId`: the window of a chat's page; absent for a card's tab. */
  async function ask(contextId: string, chatTopicId?: string): Promise<void> {
    const agent = chatTopicId ? null : deps.agentOf(contextId);
    const sessionKey = sessionOf(contextId);
    const waited = endRest(contextId);
    held.set(contextId, { sessionKey, pane: false });
    deps.link.send({
      op: "host", contextId, url: deps.urlFor(contextId),
      ...(agent ? { agentTopicId: agent.topicId } : {}),
      ...(chatTopicId ? { chatTopicId } : {}),
    });
    const deadline = now() + waitMs;
    while (now() < deadline) {
      // Let go meanwhile (the turn ended, the app quit): nothing to wait for.
      if (!held.has(contextId)) return;
      if (deps.registry.isDelegated(contextId)) {
        if (!deps.isBackground(contextId)) {
          // With no turn running, nothing would ever end the hold.
          if (sessionKey && deps.isWorking(sessionKey)) holdForPane(contextId, sessionKey);
          else unholdPane(contextId);
        }
        return;
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
    // One that was waiting may hold a form: it waits again instead of closing.
    if (waited && sessionKey) rest(contextId, sessionKey);
    else release(contextId);
    // Only this page: the others may be answering.
    silentUntil.set(contextId, now() + retryAfterMs);
    console.warn(`[browser] no background native pane for ${contextId}: using the headless page`);
  }

  const pages: BackgroundPages = {
    ensure(contextId) {
      if (!deps.link.connected()) return null;
      if (deps.registry.isDelegated(contextId)) {
        if (!deps.isBackground(contextId)) {
          // Said on every call: the app ends its hold when a pane takes a background page.
          const sessionKey = sessionOf(contextId);
          if (sessionKey && deps.isWorking(sessionKey)) holdForPane(contextId, sessionKey);
        } else if (!held.has(contextId)) {
          // The page outlived the connection (a server restart): awake again.
          held.set(contextId, { sessionKey: sessionOf(contextId), pane: false });
          deps.link.send({ op: "hold", contextId });
        }
        return null;
      }
      // A pane that just dropped is waited for by the recovery: woken first, or
      // an app asleep never reconnects it.
      if (deps.registry.paneState(contextId) === "dropped") {
        const sessionKey = sessionOf(contextId);
        if (sessionKey && deps.isWorking(sessionKey)) holdForPane(contextId, sessionKey);
        return null;
      }
      const until = silentUntil.get(contextId);
      if (until !== undefined) {
        if (now() < until) return null;
        silentUntil.delete(contextId);
      }
      let pending = asking.get(contextId);
      if (!pending) {
        let chatTopicId: string | undefined;
        if (!isCardTab(contextId)) {
          // A card's tab is shown nowhere until mounted; a chat's page may be on a screen already.
          const chat = deps.chatOf(contextId);
          if (!chat || deps.hasPane(contextId)) return null;
          chatTopicId = chat.windowTopicId;
        }
        pending = ask(contextId, chatTopicId).finally(() => asking.delete(contextId));
        asking.set(contextId, pending);
      }
      return pending;
    },
    async reclaim(contextId) {
      await pages.ensure(contextId);
      // A page that did not answer in time is resting again, not gone.
      return deps.registry.isDelegated(contextId) || deps.registry.paneState(contextId) !== undefined
        || resting.has(contextId) || held.has(contextId);
    },
    release,
    restSession(sessionKey) {
      const theirs = [
        ...[...held].filter(([, hold]) => hold.sessionKey === sessionKey),
        ...[...resting].filter(([, wait]) => wait.sessionKey === sessionKey),
      ];
      for (const [contextId] of theirs) rest(contextId, sessionKey);
    },
  };
  return pages;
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

export function reclaimBackgroundPane(contextId: string): Promise<boolean> {
  return pages ? pages.reclaim(contextId) : Promise.resolve(false);
}

export function releaseBackgroundPane(contextId: string): void {
  pages?.release(contextId);
}
