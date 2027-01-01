/**
 * THE QUEUE DRAINS ON EVERY AUTHORITATIVE "TURN SETTLED" SIGNAL, not only on a
 * `stream:end` this client happens to see.
 *
 * The defect: `drainTurnQueue` was called from the WS `stream:end` case and from
 * the end of a local SSE send, and from nowhere else. Type a follow-up while an
 * agent works, then reload the app, relaunch Topics, or lose the socket for the
 * second in which the turn ends: the dashed "to send" bubble sat in the
 * transcript forever, the turn never started, and the only way out was to copy
 * the text, delete the bubble and retype it.
 *
 * Driven through the real hook (`useChat` on the hook harness) because the
 * defect is WIRING: the drain itself was correct, it was simply never asked.
 * The three signals below are the three ways a turn ends without a
 * `stream:end` reaching this window:
 *
 *   - hydrate: `loadHistory` comes back with `isStreaming: false` (reload,
 *     relaunch, pane remount after the turn ended);
 *   - orphan reconciler: the server no longer lists the session as streaming;
 *   - watchdog: three minutes of silence and the server says "not streaming".
 *
 * @covers CHAT-01
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as React from 'react';
import { mount } from '../test/reactHarness';
import { useChat } from './useChat';
import { __setQueueStorage, enqueueTurn, getQueue, holdQueue, isHeld, releaseHold } from '../state/chatQueue';
import { __resetServerTurns } from '../state/serverTurn';
import { handOverQueues } from './queueHandover';
import type { WSMessage } from '../types';

class MemStorage {
  private m = new Map<string, string>();
  get length() { return this.m.size; }
  key(i: number) { return [...this.m.keys()][i] ?? null; }
  getItem(k: string) { return this.m.get(k) ?? null; }
  setItem(k: string, v: string) { this.m.set(k, v); }
  removeItem(k: string) { this.m.delete(k); }
  clear() { this.m.clear(); }
}

const g = globalThis as unknown as Record<string, unknown>;
// Process-wide globals: put back what this file found once it is done, or the
// next file in the same `bun test` process meets a partial window.
const found = { window: g.window, requestAnimationFrame: g.requestAnimationFrame, cancelAnimationFrame: g.cancelAnimationFrame };
afterAll(() => {
  for (const [k, v] of Object.entries(found)) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
});
const w = (g.window as Record<string, unknown> | undefined) ?? {};
w.localStorage ??= new MemStorage();
w.addEventListener ??= () => {};
w.removeEventListener ??= () => {};
w.dispatchEvent ??= () => true;
g.window = w;

const frames = new Map<number, () => void>();
let frameSeq = 0;
g.requestAnimationFrame = (cb: () => void) => { frames.set(++frameSeq, cb); return frameSeq; };
g.cancelAnimationFrame = (id: number) => { frames.delete(id); };
function flushFrames(): void {
  const queued = [...frames.values()];
  frames.clear();
  for (const cb of queued) cb();
}

const realSetTimeout = globalThis.setTimeout;
/** Lets the fetch mock and the drain's own microtasks settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 4; i++) await new Promise<void>((r) => realSetTimeout(r, 0));
}

type Chat = ReturnType<typeof useChat>;

let seq = 0;
function drive(): { chat: Chat; sk: string; ws(frame: Record<string, unknown>): void; unmount(): void } {
  const sk = `topic:drain-${++seq}`;
  const box: { current: Chat | null } = { current: null };
  function Probe(): null {
    const live = useChat();
    React.useEffect(() => { box.current = live; });
    return null;
  }
  const harness = mount(React.createElement(Probe));
  const api = (): Chat => {
    if (!box.current) throw new Error('useChat did not mount');
    return box.current;
  };
  return {
    get chat() { return api(); },
    sk,
    ws(frame) {
      api().onWSMessage({ sessionKey: sk, ...frame } as unknown as WSMessage);
      flushFrames();
      harness.rerender();
    },
    unmount: () => harness.unmount(),
  };
}

// THE FAKE `fetch` IS PUT BACK, or the files after this one pay for it.
//
// `bun test` runs the WHOLE suite in ONE process: a stub planted on
// `globalThis` and never restored does not end with this file, it stays on
// every file that comes after. Measured on 03/09: 54 failures spread over
// `relay-proxy`, the native MCP fleet, `web_fetch` and the real server's
// WebSocket registries. All of them green on their own, all of them red in the
// suite, because they were asking this stub for the network. The restore is one
// line; without it, somebody else reads the failure as theirs.
const REAL_FETCH = globalThis.fetch;

/** Every body POSTed to /api/chat, in order: the proof that a queued turn went out. */
let sent: { sessionKey: string; content: string }[] = [];

function installFetch(): void {
  g.fetch = async (input: unknown, init?: { body?: string }) => {
    const url = typeof input === 'string' ? input : (input as { url: string }).url;
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.includes('/api/history/')) return json({ messages: [], isStreaming: false });
    if (url.includes('/api/topics/streaming')) return json({ sessions: [] });
    if (url.endsWith('/api/chat')) {
      const body = JSON.parse(init?.body ?? '{}') as { sessionKey: string; messages: { content: string }[] };
      sent.push({ sessionKey: body.sessionKey, content: body.messages.at(-1)?.content ?? '' });
      // An SSE body that ends at once: the turn is over as soon as it started.
      return new Response(new ReadableStream({ start(c) { c.close(); } }), { status: 200 });
    }
    return json({ ok: true });
  };
}

const LIVE = 'a1b2c3d4-0000-4000-8000-00000000d0a1';
const FOLLOW_UP = 'e poi guarda anche i test';

beforeEach(() => {
  sent = [];
  __setQueueStorage(null);
  // The server's word is module state: a snapshot of one test is not the next one's.
  __resetServerTurns();
  installFetch();
});

afterEach(() => {
  globalThis.fetch = REAL_FETCH;
});

describe('a queued turn is not stranded when the stream:end never reaches this window', () => {
  test('hydrate: history says nothing is running, so the queue goes out', async () => {
    const d = drive();
    // The follow-up survived a reload in storage; the turn it waited for is over.
    enqueueTurn(d.sk, FOLLOW_UP);
    expect(getQueue(d.sk)).toHaveLength(1);

    await d.chat.loadHistory(d.sk);
    await settle();

    // Before the fix: `sent` stayed empty and the bubble stayed dashed forever.
    expect(sent.map((s) => s.content)).toEqual([FOLLOW_UP]);
    expect(getQueue(d.sk)).toHaveLength(0);
    d.unmount();
  });

  test('hydrate: a session the server still runs keeps its queue', async () => {
    const d = drive();
    enqueueTurn(d.sk, FOLLOW_UP);
    g.fetch = async () => new Response(JSON.stringify({ messages: [], isStreaming: true }), { status: 200, headers: { 'content-type': 'application/json' } });

    await d.chat.loadHistory(d.sk);
    await settle();

    expect(sent).toHaveLength(0);
    expect(getQueue(d.sk)).toHaveLength(1);
    d.unmount();
  });

  test('orphan reconciler: the turn the server forgot is a finished turn', async () => {
    const d = drive();
    // Another window ran the turn; this one only watched it over the socket and
    // queued a follow-up meanwhile.
    d.ws({ type: 'stream:start', messageId: LIVE });
    enqueueTurn(d.sk, FOLLOW_UP);

    // Two consecutive polls without the session: the production condition.
    d.chat.reconcileServerStreams(new Set<string>());
    d.chat.reconcileServerStreams(new Set<string>());
    await settle();

    expect(sent.map((s) => s.content)).toEqual([FOLLOW_UP]);
    d.unmount();
  });

  test('watchdog: three minutes of silence confirmed by the server is a finished turn', async () => {
    const armed = new Map<number, { cb: () => void; ms: number }>();
    let timerSeq = 0;
    const savedSetTimeout = g.setTimeout;
    const savedClearTimeout = g.clearTimeout;
    g.setTimeout = (cb: () => void, ms?: number) => { armed.set(++timerSeq, { cb, ms: ms ?? 0 }); return timerSeq; };
    g.clearTimeout = (id: number) => { armed.delete(id); };
    try {
      const d = drive();
      d.ws({ type: 'stream:start', messageId: LIVE });
      enqueueTurn(d.sk, FOLLOW_UP);

      const watchdog = [...armed.values()].filter((t) => t.ms === 3 * 60 * 1000).pop();
      expect(watchdog, 'the stream must arm the watchdog').toBeDefined();
      watchdog!.cb();
      await settle();

      expect(sent.map((s) => s.content)).toEqual([FOLLOW_UP]);
      d.unmount();
    } finally {
      g.setTimeout = savedSetTimeout;
      g.clearTimeout = savedClearTimeout;
    }
  });
});

describe('the close of a turn says how it ended, and the queue obeys it', () => {
  // The server sends the ledger's close BEFORE the route's `stream:end`
  // (`endStream` broadcasts it as it runs): whatever holds the queue must
  // travel with the close itself.
  const open = (sk: string, asOf: number) => ({ type: 'turn:state', sessionKey: sk, boot: 'b', asOf, turnId: asOf, open: true });
  const closed = (sk: string, asOf: number, turnId: number, extra: Record<string, unknown> = {}) =>
    ({ type: 'turn:state', sessionKey: sk, boot: 'b', asOf, turnId, open: false, ...extra });

  test('a Stop pressed on another device: the close says so, and the queue here holds', async () => {
    const d = drive();
    d.ws(open(d.sk, 1));
    d.ws({ type: 'stream:start', messageId: LIVE });
    await d.chat.sendMessage(d.sk, FOLLOW_UP);
    await settle();
    expect(getQueue(d.sk)).toHaveLength(1);

    // Wire order of the abort route: the close, then the `stream:end`.
    d.ws(closed(d.sk, 2, 1, { stopped: true }));
    await settle();
    expect(sent).toHaveLength(0);
    d.ws({ type: 'stream:end', messageId: LIVE, reason: 'user_abort' });
    await settle();
    expect(sent).toHaveLength(0);
    expect(getQueue(d.sk)).toHaveLength(1);
    d.unmount();
  });

  test('a plan approval left on screen by the turn: the queue waits for the answer, and leaves after it', async () => {
    const d = drive();
    d.ws(open(d.sk, 1));
    await d.chat.sendMessage(d.sk, FOLLOW_UP);
    await settle();
    expect(getQueue(d.sk)).toHaveLength(1);

    // This window's transcript does not show the question (a turn started
    // elsewhere, a chat not loaded here): the server's word is enough.
    d.ws(closed(d.sk, 2, 1, { awaitsHuman: true }));
    await settle();
    expect(sent).toHaveLength(0);
    expect(getQueue(d.sk)).toHaveLength(1);

    // The answer is a new turn; its plain close lets the queue go.
    d.ws(open(d.sk, 3));
    d.ws(closed(d.sk, 4, 3));
    await settle();
    expect(sent.map((s) => s.content)).toEqual([FOLLOW_UP]);
    d.unmount();
  });

  test('Stop, then a message typed before the stopped turn has closed: it leaves at the close', async () => {
    // claude-code: the stopped child held the session open until it exited
    // (6-7 s under load). The message went to the queue behind this window's
    // own hold, the close skipped nothing, and the drain answered "held" for good.
    const d = drive();
    d.ws(open(d.sk, 1));
    d.ws({ type: 'stream:start', messageId: LIVE });
    await d.chat.stopSession(d.sk);
    await settle();
    await d.chat.sendMessage(d.sk, FOLLOW_UP);
    await settle();
    expect(getQueue(d.sk)).toHaveLength(1);
    expect(sent).toHaveLength(0);

    d.ws(closed(d.sk, 2, 1, { stopped: true }));
    await settle();
    expect(sent.map((s) => s.content)).toEqual([FOLLOW_UP]);
    expect(isHeld(d.sk)).toBe(false);
    d.unmount();
  });

  test('two windows of one profile, «send now» in the other: the same close does not hold the queue again', async () => {
    // This hook is window B. Window A stopped turn 1 and pressed «send now»
    // (hold raised for turn 1, then lifted); only their shared storage reaches B.
    const d = drive();
    d.ws(open(d.sk, 1));
    enqueueTurn(d.sk, 'Q', undefined, { boot: 'b', turnId: 1 });
    holdQueue(d.sk, { boot: 'b', turnId: 1 });
    releaseHold(d.sk);

    // B reads the close that says `stopped` after A has let the queue go.
    d.ws(closed(d.sk, 2, 1, { stopped: true }));
    await settle();
    expect(isHeld(d.sk)).toBe(false);
    expect(sent.map((s) => s.content)).toEqual(['Q']);

    // The next turn, and a message queued during it: it leaves at its close.
    d.ws(open(d.sk, 3));
    await d.chat.sendMessage(d.sk, 'R');
    await settle();
    expect(getQueue(d.sk)).toHaveLength(1);
    d.ws(closed(d.sk, 4, 3));
    await settle();
    expect(sent.map((s) => s.content)).toEqual(['Q', 'R']);
    d.unmount();
  });

  test('a Stop heard before a server restart: a message another window queues in the new boot leaves at its turn\'s end', async () => {
    // This window heard a Stop pressed elsewhere, nothing queued; the server
    // restarts; a window opened after it (its storage is all that is shared)
    // queues during a turn. It used to stay held here, the old Stop's boot not
    // being the boot the message waited in.
    const d = drive();
    d.ws({ type: 'turn:state', sessionKey: d.sk, boot: 'b1', asOf: 1, turnId: 1, open: true });
    d.ws({ type: 'turn:state', sessionKey: d.sk, boot: 'b1', asOf: 2, turnId: 1, open: false, stopped: true, lastStop: 1 });
    await settle();
    d.ws({ type: 'turn:snapshot', boot: 'b2', asOf: 0, open: [], awaiting: [], stopped: [] });
    d.ws({ type: 'turn:state', sessionKey: d.sk, boot: 'b2', asOf: 1, turnId: 1, open: true });
    enqueueTurn(d.sk, 'FROM-OTHER-WINDOW', undefined, { boot: 'b2', turnId: 1 });
    d.ws({ type: 'turn:state', sessionKey: d.sk, boot: 'b2', asOf: 2, turnId: 1, open: false });
    await settle();
    expect(sent.map((s) => s.content)).toEqual(['FROM-OTHER-WINDOW']);
    expect(isHeld(d.sk)).toBe(false);
    d.unmount();
  });

  test('a Stop heard before a server restart, and a Stop lifted in the new boot: this window\'s own queued messages leave at each turn\'s end', async () => {
    // The lift named in b2 (a Stop pressed on a turn already closed, then a
    // send) never covered the Stop of b1: every message queued here after it
    // stayed held at the end of its turn, for the life of the window.
    const d = drive();
    d.ws({ type: 'turn:state', sessionKey: d.sk, boot: 'b1', asOf: 1, turnId: 1, open: true });
    d.ws({ type: 'turn:state', sessionKey: d.sk, boot: 'b1', asOf: 2, turnId: 1, open: false, stopped: true, lastStop: 1 });
    await settle();
    d.ws({ type: 'turn:snapshot', boot: 'b2', asOf: 0, open: [], awaiting: [], stopped: [] });
    d.ws({ type: 'turn:state', sessionKey: d.sk, boot: 'b2', asOf: 1, turnId: 1, open: true });
    d.ws({ type: 'turn:state', sessionKey: d.sk, boot: 'b2', asOf: 2, turnId: 1, open: false });
    holdQueue(d.sk, { boot: 'b2', turnId: 1 });
    releaseHold(d.sk);
    for (const [openAt, closeAt, tag] of [[3, 4, 'OWN-X'], [5, 6, 'OWN-Y']] as const) {
      d.ws({ type: 'turn:state', sessionKey: d.sk, boot: 'b2', asOf: openAt, turnId: openAt, open: true });
      await d.chat.sendMessage(d.sk, tag);
      await settle();
      expect(getQueue(d.sk)).toHaveLength(1);
      d.ws({ type: 'turn:state', sessionKey: d.sk, boot: 'b2', asOf: closeAt, turnId: openAt, open: false });
      await settle();
      expect(sent.map((s) => s.content)).toContain(tag);
      expect(isHeld(d.sk)).toBe(false);
      expect(getQueue(d.sk)).toHaveLength(0);
    }
    d.unmount();
  });

  test('a Stop learned only from a history answer while another turn runs, then a restart: the message queued before it stays held', async () => {
    // The close that says `stopped` never reached this window (socket down);
    // the history read learns the Stop from `lastStop` while turn 4 runs, so
    // no drain runs on it. The Stop lived only in memory, the restart forgot
    // it, and the message written before the Stop left in the new boot.
    const d = drive();
    d.ws(open(d.sk, 1));
    enqueueTurn(d.sk, 'BEFORE-HIST', undefined, { boot: 'b', turnId: 1 });
    const history = { messages: [], isStreaming: true, turn: { boot: 'b', asOf: 4, turnId: 4, open: true, lastStop: 1 } };
    const fallback = g.fetch as (input: unknown, init?: unknown) => Promise<Response>;
    g.fetch = async (input: unknown, init?: unknown) => {
      const url = typeof input === 'string' ? input : (input as { url: string }).url;
      if (url.includes('/api/history/')) return new Response(JSON.stringify(history), { status: 200, headers: { 'content-type': 'application/json' } });
      return fallback(input, init);
    };
    await d.chat.loadHistory(d.sk);
    await settle();
    expect(isHeld(d.sk)).toBe(true);

    d.ws({ type: 'turn:snapshot', boot: 'b2', asOf: 0, open: [], awaiting: [], stopped: [] });
    await settle();
    expect(sent).toHaveLength(0);
    expect(isHeld(d.sk)).toBe(true);
    expect(getQueue(d.sk)).toHaveLength(1);
    d.unmount();
  });

  test('an abort heard after the restart, while the session\'s last word is of the old boot: it holds nothing queued in the new boot', async () => {
    // Another session's statement said the new boot first; this session's
    // `user_abort` names the only turn this window knows of, one of the old
    // server. Taken as a Stop, it held every message queued here after it.
    const d = drive();
    d.ws({ type: 'turn:state', sessionKey: d.sk, boot: 'b1', asOf: 1, turnId: 1, open: true });
    d.ws({ type: 'turn:state', sessionKey: `${d.sk}-other`, boot: 'b2', asOf: 1, turnId: 1, open: true });
    d.ws({ type: 'stream:start', messageId: LIVE });
    d.ws({ type: 'stream:end', messageId: LIVE, reason: 'user_abort' });
    await settle();
    d.ws({ type: 'turn:state', sessionKey: d.sk, boot: 'b2', asOf: 2, turnId: 2, open: true });
    enqueueTurn(d.sk, 'LATER', undefined, { boot: 'b2', turnId: 2 });
    d.ws({ type: 'turn:state', sessionKey: d.sk, boot: 'b2', asOf: 3, turnId: 2, open: false });
    await settle();
    expect(sent.map((s) => s.content)).toEqual(['LATER']);
    expect(isHeld(d.sk)).toBe(false);
    d.unmount();
  });

  test('a Stop on another device while this socket was down: the reconnect holds the queue', async () => {
    const d = drive();
    d.ws(open(d.sk, 1));
    await d.chat.sendMessage(d.sk, FOLLOW_UP);
    await settle();
    expect(getQueue(d.sk)).toHaveLength(1);

    // The socket drops; the desktop stops turn 1; the socket comes back. The
    // snapshot used to list only open turns: the session read as free.
    const entry = { sessionKey: d.sk, boot: 'b', asOf: 2, turnId: 1, open: false, stopped: true, lastStop: 1 };
    d.ws({ type: 'turn:snapshot', boot: 'b', asOf: 2, open: [], awaiting: [], stopped: [entry] });
    await settle();
    expect(sent).toHaveLength(0);
    expect(isHeld(d.sk)).toBe(true);
    expect(getQueue(d.sk)).toHaveLength(1);
    d.unmount();
  });

  test('away for the Stop and for a plain turn after it: the reconnect still holds, and the person\'s next message sends both', async () => {
    const d = drive();
    d.ws(open(d.sk, 1));
    await d.chat.sendMessage(d.sk, FOLLOW_UP);
    await settle();

    const entry = { sessionKey: d.sk, boot: 'b', asOf: 4, turnId: 3, open: false, lastStop: 1 };
    d.ws({ type: 'turn:snapshot', boot: 'b', asOf: 4, open: [], awaiting: [], stopped: [entry] });
    await settle();
    expect(sent).toHaveLength(0);
    expect(isHeld(d.sk)).toBe(true);

    await d.chat.sendMessage(d.sk, 'and this');
    await settle();
    expect(sent.map((s) => s.content)).toEqual([`${FOLLOW_UP}\n\nand this`]);
    d.unmount();
  });
});

/** @covers CHAT-QUEUE-12 */
describe('a handed-over message the server never confirmed leaves first', () => {
  /** «first», handed over as the phone went away without network: its request never arrived. */
  async function lostHandOver(sk: string): Promise<void> {
    enqueueTurn(sk, 'first');
    await handOverQueues({ handOver: async () => { throw new TypeError('Load failed'); } }, 'w1');
  }

  /** A server that never heard of it, behind a network that may be down. */
  function network(): { up: boolean } {
    const net = { up: true };
    const served = globalThis.fetch;
    g.fetch = async (input: unknown, init?: { body?: string }) => {
      if (!net.up) throw new TypeError('Load failed');
      const url = typeof input === 'string' ? input : (input as { url: string }).url;
      const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      if (url.includes('/api/chat/steer?')) return json(404, { error: 'unknown steer id', code: 'steer_unknown' });
      if (url.endsWith('/api/chat') && init?.body?.includes('"handedOver":true')) {
        const body = JSON.parse(init.body) as { sessionKey: string; messages: { content: string }[] };
        sent.push({ sessionKey: body.sessionKey, content: body.messages.at(-1)!.content });
        return json(202, { queued: true, steerId: 'idle-1' });
      }
      return served(input as string, init);
    };
    return net;
  }

  const snapshot = { type: 'turn:snapshot', boot: 'b', asOf: 1, open: [] };

  test('the network comes back with the turn over: the drain asks before it sends', async () => {
    const d = drive();
    await lostHandOver(d.sk);
    enqueueTurn(d.sk, 'second');
    network();

    d.ws(snapshot);
    await settle();

    expect(sent.map((s) => s.content)).toEqual(['first', 'second']);
    d.unmount();
  });

  test('a message sent with no turn running waits behind it', async () => {
    const d = drive();
    await lostHandOver(d.sk);
    network();
    d.ws(snapshot);

    await d.chat.sendMessage(d.sk, 'second');
    await settle();

    expect(sent.map((s) => s.content)).toEqual(['first', 'second']);
    d.unmount();
  });

  test('still no network: nothing leaves, and it is asked again until it can', async () => {
    const d = drive();
    await lostHandOver(d.sk);
    const net = network();
    d.ws(snapshot);
    net.up = false;

    await d.chat.sendMessage(d.sk, 'second');
    await settle();
    expect(sent).toEqual([]);

    net.up = true;
    await new Promise<void>((r) => realSetTimeout(r, 3_200));
    await settle();
    expect(sent.map((s) => s.content)).toEqual(['first', 'second']);
    d.unmount();
  }, 10_000);
});
