/**
 * THE OTHER END OF A MESSAGE BETWEEN SESSIONS, today (CHAT-AGENTMSG-04).
 *
 * A row offers a link only to something that is still there: a chat the app
 * already holds is read from it, any other is asked to the server, all the ids
 * of a frame in one request. `null` from the server means gone, and is said.
 */
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { useTerminalSessions, useTopics } from '../contexts/TopicsContext';
import { apiFetch } from '../lib/shell/net';
import { createKeyedListeners } from '../lib/keyedListeners';
import { openTaskInApp } from '../lib/openTaskLink';
import { openAutomation } from './automationTarget';
import { requestScrollToMessage } from './scrollToMessage';
import type { MessageParty } from '../../../shared/types';
import type { ReceivedRow, SessionPeer } from '../../../shared/session-message';

export interface PeerNow {
  /** `none` = nothing to open (a channel, an unknown sender); `unread` = not known yet. */
  state: 'here' | 'archived' | 'gone' | 'none' | 'unread';
  name?: string;
  projectPath?: string;
  topicId?: string;
}

/** How long an answer holds before a row that mounts asks again. */
const FRESH_MS = 60_000;

const known = new Map<string, { peer: SessionPeer | null; at: number }>();
const wanted = new Set<string>();
const listeners = createKeyedListeners<string>();
let timer: ReturnType<typeof setTimeout> | null = null;

/** How many ids one request names: a board draws hundreds of cards, and an address has a length. */
const PER_REQUEST = 100;
/** Grows when a chat is first answered for, or turns out to be gone: what `chatExists` says changed. */
let existence = 0;
const existenceListeners = new Set<() => void>();

async function ask(): Promise<void> {
  timer = null;
  const all = [...wanted];
  wanted.clear();
  for (let i = 0; i < all.length; i += PER_REQUEST) await askFor(all.slice(i, i + PER_REQUEST));
}

async function askFor(keys: readonly string[]): Promise<void> {
  const ids = (kind: string) => keys.filter((k) => k.startsWith(kind)).map((k) => encodeURIComponent(k.slice(2))).join(',');
  try {
    const res = await apiFetch(`/api/session-peers?topics=${ids('t:')}&agents=${ids('a:')}`);
    if (!res.ok) return;
    const body = await res.json() as { topics: Record<string, SessionPeer | null>; agents: Record<string, SessionPeer | null> };
    const at = Date.now();
    const before = existence;
    for (const k of keys) {
      const peer = (k.startsWith('t:') ? body.topics : body.agents)[k.slice(2)];
      if (peer === undefined) continue;
      const had = known.get(k);
      if (!had || !had.peer !== !peer) existence++;
      known.set(k, { peer, at });
      listeners.emit(k);
    }
    if (existence !== before) for (const fn of [...existenceListeners]) fn();
  } catch { /* offline: the row keeps its name and says nothing about the other end */ }
}

function want(key: string): void {
  const have = known.get(key);
  if (have && Date.now() - have.at < FRESH_MS) return;
  wanted.add(key);
  timer ??= setTimeout(() => { void ask(); }, 0);
}

const subscribeExistence = (fn: () => void) => { existenceListeners.add(fn); return () => { existenceListeners.delete(fn); }; };
const readExistence = () => existence;

/** Changes when an answer of `chatExists` can have changed. */
export function useChatExistence(): number {
  return useSyncExternalStore(subscribeExistence, readExistence, readExistence);
}

/**
 * Whether the server has this chat, open or closed; `undefined` until it says so.
 * It can be read while drawing: it only notes the id, and one request leaves for
 * all those of the frame.
 */
export function chatExists(topicId: string): boolean | undefined {
  want(`t:${topicId}`);
  const have = known.get(`t:${topicId}`);
  return have && !!have.peer;
}

/** @knipignore Tests only: what each peer is, without a server. */
export function __resetSessionPeersForTest(seed: Record<string, SessionPeer | null> = {}): void {
  known.clear();
  wanted.clear();
  for (const [k, peer] of Object.entries(seed)) known.set(k, { peer, at: Date.now() });
}

const peerOf = (p: SessionPeer): PeerNow => ({ state: p.archived ? 'archived' : 'here', name: p.name, projectPath: p.projectPath, topicId: p.topicId });

/** What the other end is now, from the app's own chats first. */
export function usePeerNow(party: MessageParty): PeerNow {
  const topics = useTopics();
  const terminals = useTerminalSessions();
  const peerId = party.topicId ?? (party.kind === 'chat' || party.kind === 'subagent' ? party.id ?? undefined : undefined);
  const held = peerId ? topics[peerId] : undefined;
  // A sub-agent with a chat has the chat's id; the ones without are known by their own.
  const key = held || !peerId ? null : party.kind === 'subagent' && !party.topicId ? `a:${peerId}` : `t:${peerId}`;
  useEffect(() => { if (key) want(key); }, [key]);
  const subscribe = useCallback((fn: () => void) => (key ? listeners.subscribe(key, fn) : () => {}), [key]);
  const read = useCallback(() => (key ? known.get(key) : undefined), [key]);
  const got = useSyncExternalStore(subscribe, read, read);

  if (held) return { state: held.archived ? 'archived' : 'here', name: held.name, projectPath: held.projectPath ?? undefined, topicId: held.id };
  if (key) {
    if (party.kind === 'subagent' && terminals.some((s) => s.id === peerId)) return { state: 'here', name: got?.peer?.name };
    if (!got) return { state: 'unread', topicId: party.topicId };
    if (!got.peer) return { state: 'gone' };
    // A sub-agent that ran in a terminal which is no longer there.
    return got.peer.topicId ? peerOf(got.peer) : { state: 'gone', name: got.peer.name };
  }
  return { state: (party.kind === 'card' || party.kind === 'automation') && party.id ? 'here' : 'none' };
}

/** What a sent message became in the other chat: the row to land on, or null when it cannot be told. */
export function pickReceived(rows: readonly ReceivedRow[], sent: { messageId?: string; at?: number }): string | null {
  const same = rows.filter((r) => r.sameText);
  // The text decides; the turn it left from, then the time, tell two equal ones apart.
  const turn = same.filter((r) => r.sourceMessageId && r.sourceMessageId === sent.messageId);
  const among = turn.length ? turn : same;
  if (among.length <= 1 || sent.at === undefined) return among[0]?.id ?? null;
  const gap = (r: ReceivedRow) => Math.abs(Date.parse(r.at) - sent.at!);
  return among.reduce((a, b) => (gap(b) < gap(a) ? b : a)).id;
}

async function receivedAs(from: string, to: string, sent: { text: string; messageId?: string; at?: number }): Promise<string | null> {
  try {
    const q = new URLSearchParams({ from, to, text: sent.text.trim().slice(0, 200) });
    const res = await apiFetch(`/api/session-peers/received?${q}`);
    return res.ok ? pickReceived((await res.json() as { rows: ReceivedRow[] }).rows, sent) : null;
  } catch { return null; }
}

/**
 * Open the other end on the exact message: the row it left from, or the row it
 * became there. Where that is not known (an old row) the chat opens at its own
 * place. An archived chat reopens, as it does from its row in the column.
 */
export async function openPeer(party: MessageParty, now: PeerNow, target: {
  messageId?: string | null;
  sent?: { from: string; text: string; messageId?: string; at?: number };
} = {}): Promise<void> {
  if (now.state === 'gone' || now.state === 'none') return;
  const topicId = now.topicId ?? party.topicId;
  if (topicId) {
    const messageId = target.messageId ?? (target.sent ? await receivedAs(target.sent.from, topicId, target.sent) : null);
    // After the click has reached the pane it happened in, which makes that one the focused pane:
    // in the same event it would win over the chat being opened.
    await new Promise((done) => setTimeout(done, 0));
    if (messageId) requestScrollToMessage(topicId, messageId);
    window.dispatchEvent(new CustomEvent('topics:open-topic', { detail: { topicId, mode: 'permanent', reveal: true } }));
    return;
  }
  if (!party.id) return;
  if (party.kind === 'card') openTaskInApp({ taskId: party.id });
  else if (party.kind === 'automation') openAutomation(party.id);
  else if (party.kind === 'subagent') window.dispatchEvent(new CustomEvent('topics:open-terminal-pane', { detail: { sessionId: party.id, name: party.name ?? '' } }));
}
