/**
 * THE STREAMING BENCH: how a burst reaches the client.
 *
 * The page builds the frames and hands them to the app's OWN socket, one per
 * task, as `message` events. From there on it is the product: `onmessage` in
 * `useWebSocket.ts`, its `JSON.parse`, the schema check, every handler.
 *
 * WHY NOT `WebSocketRoute.send`, which the rest of the suite uses. Each of those
 * sends is a Playwright step, and adding a step walks every step the running
 * test already has. The seeding left about 2000 of them on whichever test ran
 * first, which was the long transcript, so the bench read 2.4x for a client that
 * was flat; with the order swapped it read 0.45x (runs 51074556594, 51079212221).
 * The driver's own cost, about 1 ms a chunk, also hid real defects: 500 us of
 * injected work a chunk came out as 1.4x.
 *
 * Shipped to the page as source (`addInitScript`), so nothing in here may read
 * this file's module scope.
 */
import type { BenchMode } from "../../../scripts/bench/streaming-shape";

export interface BurstFeed {
  mode: BenchMode;
  sessionKey: string;
  topicId: string;
  toolCallId: string;
  /** One content delta. */
  token: string;
  /** Position of the first frame of this burst: bursts share a turn and count on. */
  first: number;
  count: number;
}

declare global {
  interface Window {
    /** Delivers a burst. Returns at once: the page's event loop sets the pace. A new burst drops what is left of the last. */
    __benchFeed?: (burst: BurstFeed) => void;
  }
}

export function installFeed(): void {
  let socket: WebSocket | null = null;
  let current = 0;

  // The app builds its socket itself: this only remembers the latest one.
  const Base = window.WebSocket;
  window.WebSocket = class extends Base {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      if (/\/ws(\?|$)/.test(String(url))) socket = this;
    }
  };

  window.__benchFeed = (burst) => {
    const target = socket;
    if (!target || target.readyState !== target.OPEN) throw new Error("bench feed: the app has no open socket to deliver to");
    const mine = ++current;
    const to = { sessionKey: burst.sessionKey, topicId: burst.topicId };

    // Built as they leave, not staged: ten thousand tool frames are 110 MB. The
    // JSON is assembled by hand around a body kept already escaped, so that
    // building a frame costs a copy and not a serialisation.
    const text = JSON.stringify({ type: "stream:content_chunk", ...to, content: burst.token });
    const toolHead = JSON.stringify({ type: "stream:tool_update", ...to, toolCallId: burst.toolCallId, partialResult: "" }).slice(0, -2);
    // A chatty tool ships its whole output again on every update, kept to the
    // window a person following a log sees. The marker is the LAST line: a
    // running shell row paints only its last eight (CHAT-TOOL-08).
    let body = "";
    let lines = 0;
    const frame = (index: number): string => {
      if (burst.mode === "text") return text;
      body += `  ${index} · resolved dependency and wrote the artefact\\n`;
      if (++lines > 200) body = body.slice(body.indexOf("\\n") + 2);
      return `${toolHead}${body}[k=${String(index).padStart(6, "0")}]"}`;
    };

    let sent = 0;
    const turn = new MessageChannel();
    turn.port1.onmessage = () => {
      if (mine === current && sent < burst.count) {
        target.dispatchEvent(new MessageEvent("message", { data: frame(burst.first + sent++) }));
        turn.port2.postMessage(0);
      } else turn.port1.close();
    };
    turn.port2.postMessage(0);
  };
}
